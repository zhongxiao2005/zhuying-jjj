import { terrainAt } from './horizon.js'
import { timelineEnd } from './planLink.js'
import { directionAt } from './solar.js'
import { minute } from './time.js'

const rad = Math.PI / 180
const tolerance = 2
const epsilon = 1e-9

function validPoint(point) {
  return Number.isFinite(point?.lng) && Math.abs(point.lng) <= 180
    && Number.isFinite(point?.lat) && Math.abs(point.lat) <= 90
}

// 从机位出发沿球面大圆的初始方位，正北为 0°，顺时针增加。
export function bearingTo(spot, target) {
  if (!validPoint(spot) || !validPoint(target) || Math.abs(spot.lat) === 90) return null
  const a = spot.lat * rad, b = target.lat * rad, d = (target.lng - spot.lng) * rad
  const east = Math.sin(d) * Math.cos(b)
  const north = Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(d)
  // 同点和对跖点都没有唯一的初始方位。
  if (Math.hypot(east, north) < 1e-14) return null
  return (Math.atan2(east, north) / rad + 360) % 360
}

// 优先采用后端的椭球初始方位。正北 0° 有效，同点不能靠传入角度虚构朝向。
function targetBearing(spot, target, bearing) {
  if (target?.approximate === true) return null
  const spherical = bearingTo(spot, target)
  if (spherical == null || !Number.isFinite(bearing)) return spherical
  return bearing >= 0 && bearing < 360 ? bearing : (bearing % 360 + 360) % 360
}

// 两条空间视线的夹角。半正矢公式在小角度下比 acos(点积) 稳定，跨正北也无需拆段。
export function angularSeparation(az, alt, bearing, targetElevation) {
  if (![az, alt, bearing, targetElevation].every(Number.isFinite) ||
      Math.abs(alt) > 90 || Math.abs(targetElevation) > 90) return null
  if (Math.abs(alt) === 90 || Math.abs(targetElevation) === 90) return Math.abs(alt - targetElevation)
  const half = ((az % 360 - bearing % 360) % 360) * rad / 2
  const weight = Math.cos(alt * rad) * Math.cos(targetElevation * rad)
  const h = Math.sin((alt - targetElevation) * rad / 2) ** 2 + weight * Math.sin(half) ** 2
  // 补角也直接计算，避免接近 180° 时 1-h 相消。
  const complement = Math.sin((alt + targetElevation) * rad / 2) ** 2 + weight * Math.cos(half) ** 2
  return 2 * Math.atan2(Math.sqrt(h), Math.sqrt(complement)) / rad
}

function validTrack(track, step) {
  if (track?.fields != null && (track.fields[0] !== 'azimuth' || track.fields[1] !== 'elevation' ||
      track.fields.length !== 2)) return null
  return track?.step_seconds === step && typeof track.start === 'string' && Date.parse(track.start) % minute === 0 &&
    Number.isFinite(track.scale) && track.scale > 0 && Array.isArray(track.points) &&
    track.points.length >= 2 && track.points.length % 2 === 0 ? track : null
}

// 只传递原始轨迹和地形，覆盖范围外不能让 directionAt 回退到逐小时插值。
function tracksOnly(forecast) {
  return { sunTrack: validTrack(forecast?.sunTrack, 60), moonTrack: validTrack(forecast?.moonTrack, 300),
    terrain: forecast?.terrain }
}

export function exactDirectionAt(body, ms, forecast) {
  return directionAt(body, ms, tracksOnly(forecast))
}

export function hasExactTrack(forecast, body, ms) {
  const exact = tracksOnly(forecast)
  if (ms !== undefined) return directionAt(body, ms, exact) != null
  const track = body === 'sun' ? exact.sunTrack : body === 'moon' ? exact.moonTrack : null
  if (!track) return false
  const first = Date.parse(track.start)
  for (let i = 0; i < track.points.length / 2; i++) {
    if (directionAt(body, first + i * track.step_seconds * 1000, exact)) return true
  }
  return false
}

function relative(body, bearing, ms, forecast, onlyAligned = false, cone) {
  const direction = directionAt(body, ms, forecast)
  if (!direction) return null
  const { azimuth, elevation } = direction
  if (!Number.isFinite(azimuth) || !Number.isFinite(elevation) || Math.abs(elevation) > 90) return null
  // 朝目标看，负角在左，正角在右。跨过正北时取较短的一侧。
  const delta = (azimuth - bearing + 540) % 360 - 180
  const error = Math.abs(delta)
  const aboveHorizon = elevation > 0
  if (onlyAligned && !aboveHorizon) return null
  const separation = cone ? angularSeparation(azimuth, elevation, bearing, cone.elevation) : null
  const aligned = aboveHorizon && (separation ?? error) <= (cone?.tolerance ?? tolerance) + epsilon
  if (onlyAligned && !aligned) return null
  const side = error < epsilon ? '同向' : error > 90 + epsilon ? '背向' : delta < 0 ? '左侧' : '右侧'
  const terrainStatus = body === 'sun' ? terrainAt(ms, forecast)?.status ?? 'unknown' : null
  const point = { body, ms, azimuth, elevation, delta, side, aboveHorizon, aligned, terrainStatus }
  if (cone) point.separation = separation
  return point
}

// 只比较水平方位，不判断目标通视、与目标重合或受光。缺少天文数据时不拿示例位置补算。
export function alignmentAt(spot, target, ms, forecast, bearing) {
  bearing = targetBearing(spot, target, bearing)
  if (bearing == null || !Number.isSafeInteger(ms)) return null
  return {
    bearing,
    sun: relative('sun', bearing, ms, forecast),
    moon: relative('moon', bearing, ms, forecast),
  }
}

// 首末时刻均为可选择的整分钟。太阳遮挡状态改变就分段，保留相邻的未遮挡机会。
function scanWindows(spot, target, start, forecast, bearing, cone) {
  bearing = targetBearing(spot, target, bearing)
  if (bearing == null || !Number.isSafeInteger(start) || !forecast) return []
  const first = Math.ceil(start / minute) * minute
  const end = timelineEnd(start)
  const windows = []
  for (const body of ['sun', 'moon']) {
    const track = body === 'sun' ? forecast.sunTrack : forecast.moonTrack
    if (!forecast.hours?.size && !track?.points?.length) continue
    const from = cone ? Date.parse(track.start) : first
    const until = cone ? from + (track.points.length / 2 - 1) * track.step_seconds * 1000 : end
    let active = null
    for (let ms = Math.max(from, first); ms <= Math.min(until, end); ms += minute) {
      const point = relative(body, bearing, ms, forecast, true, cone)
      if (!point) {
        active = null
      } else if (!active || point.terrainStatus !== active.terrainStatus) {
        active = { ...point, start: ms, end: ms }
        windows.push(active)
      } else {
        active.end = ms
        // 同样接近时优先较早的分钟。
        const distance = point.separation ?? Math.abs(point.delta)
        if (distance + epsilon < (active.separation ?? Math.abs(active.delta))) Object.assign(active, point)
      }
    }
  }
  return windows.sort((a, b) => a.ms - b.ms)
}

export function alignmentWindows(spot, target, start, forecast, bearing) {
  return scanWindows(spot, target, start, forecast, bearing)
}

// 可以朝山下取景，日月中心仍需位于水平线以上。这里只计算几何接近程度。
export function targetWindows(spot, target, start, forecast, bearing, targetElevation, tolerance = 1) {
  if (!Number.isFinite(targetElevation) || Math.abs(targetElevation) > 90 ||
      !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 180) return []
  return scanWindows(spot, target, start, tracksOnly(forecast), bearing, {elevation:targetElevation, tolerance})
}
