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
  const spherical = bearingTo(spot, target)
  if (spherical == null || !Number.isFinite(bearing)) return spherical
  return bearing >= 0 && bearing < 360 ? bearing : (bearing % 360 + 360) % 360
}

function relative(body, bearing, ms, forecast, onlyAligned = false) {
  const direction = directionAt(body, ms, forecast)
  if (!direction) return null
  const { azimuth, elevation } = direction
  if (!Number.isFinite(azimuth) || !Number.isFinite(elevation) || Math.abs(elevation) > 90) return null
  // 朝目标看，负角在左，正角在右。跨过正北时取较短的一侧。
  const delta = (azimuth - bearing + 540) % 360 - 180
  const error = Math.abs(delta)
  const aboveHorizon = elevation > 0
  const aligned = aboveHorizon && error <= tolerance + epsilon
  if (onlyAligned && !aligned) return null
  const side = error < epsilon ? '同向' : error > 90 + epsilon ? '背向' : delta < 0 ? '左侧' : '右侧'
  const terrainStatus = body === 'sun' ? terrainAt(ms, forecast)?.status ?? 'unknown' : null
  return { body, ms, azimuth, elevation, delta, side, aboveHorizon, aligned, terrainStatus }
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
export function alignmentWindows(spot, target, start, forecast, bearing) {
  bearing = targetBearing(spot, target, bearing)
  if (bearing == null || !Number.isSafeInteger(start) || !forecast) return []
  const first = Math.ceil(start / minute) * minute
  const end = timelineEnd(start)
  const windows = []
  for (const body of ['sun', 'moon']) {
    const track = body === 'sun' ? forecast.sunTrack : forecast.moonTrack
    if (!forecast.hours?.size && !track?.points?.length) continue
    let active = null
    for (let ms = first; ms <= end; ms += minute) {
      const point = relative(body, bearing, ms, forecast, true)
      if (!point) {
        active = null
      } else if (!active || point.terrainStatus !== active.terrainStatus) {
        active = { ...point, start: ms, end: ms }
        windows.push(active)
      } else {
        active.end = ms
        // 同样接近时优先较早的分钟。
        if (Math.abs(point.delta) + epsilon < Math.abs(active.delta)) Object.assign(active, point)
      }
    }
  }
  return windows.sort((a, b) => a.ms - b.ms)
}
