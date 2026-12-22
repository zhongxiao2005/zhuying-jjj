import { directionAt } from './solar.js'
import { hour, minute } from './time.js'

// 与 Astral SUN_APPARENT_RADIUS 一致。太阳上缘先于中心露出山脊。
const solarRadius = 16 / 60
const rounded = n => Number(n.toFixed(3))

function horizonAt(angles, bearing) {
  const position = bearing * angles.length / 360
  const index = Math.floor(position)
  const left = angles[index % angles.length]
  const right = angles[(index + 1) % angles.length]
  if (!Number.isFinite(left)) return null
  if (index === position) return left
  // 正北两侧环形插值，缺测方向不能当成 0°。
  if (!Number.isFinite(right)) return null
  return left + (right - left) * (position - index)
}

// 长焦、目标对齐与月心遮挡只用格式正确的精细轨迹。逐小时回退只用于方位概览。
export function validTrack(track, step) {
  if (track?.fields != null && (track.fields[0] !== 'azimuth' || track.fields[1] !== 'elevation' ||
      track.fields.length !== 2)) return null
  return track?.step_seconds === step && typeof track.start === 'string' && Date.parse(track.start) % minute === 0 &&
    Number.isFinite(track.scale) && track.scale > 0 && Array.isArray(track.points) &&
    track.points.length >= 2 && track.points.length % 2 === 0 ? track : null
}

// 与长期查询一致，月升落以 0° 为界。月心高于地平线后才按同方位山脊判断遮挡。
export function moonTerrainAt(ms, forecast) {
  const moonTrack = validTrack(forecast?.moonTrack, 300)
  if (!moonTrack) return null
  const moon = directionAt('moon', ms, { moonTrack })
  if (!moon) return null
  const { angles, step_deg } = forecast.terrain ?? {}
  const angle = Array.isArray(angles) && angles.length >= 2 &&
    (step_deg == null || step_deg * angles.length === 360) ? horizonAt(angles, moon.azimuth) : null
  const status = moon.elevation < 0 ? 'below_horizon'
    : moon.elevation === 0 ? 'on_horizon'
      : angle == null ? 'unknown' : moon.elevation < angle ? 'blocked' : 'visible'
  return {
    moon_azimuth: rounded(moon.azimuth) % 360, moon_elevation: rounded(moon.elevation),
    horizon_deg: angle == null ? null : rounded(angle),
    visible: status === 'unknown' ? null : status === 'visible',
    blocked: status === 'unknown' ? null : status === 'blocked',
    status,
  }
}

export function terrainAt(ms, forecast) {
  const profile = forecast?.terrain
  const angles = profile?.angles
  if (!Number.isFinite(ms) || !Array.isArray(angles) || angles.length < 2 ||
    !Number.isFinite(profile.open_horizon_deg)) return null
  if (profile.step_deg != null && profile.step_deg * angles.length !== 360) return null
  const sun = directionAt('sun', ms, forecast)
  if (!sun || !Number.isFinite(sun.azimuth) || !Number.isFinite(sun.elevation)) return null
  const angle = horizonAt(angles, sun.azimuth)
  const upper = sun.elevation + solarRadius
  const status = upper < profile.open_horizon_deg ? 'below_horizon'
    : angle == null ? 'unknown'
      : upper < angle ? 'blocked' : 'visible'
  return {
    sun_azimuth: rounded(sun.azimuth), sun_elevation: rounded(sun.elevation),
    horizon_deg: angle == null ? null : rounded(angle),
    visible: status === 'unknown' ? null : status === 'visible',
    blocked: status === 'unknown' ? null : status === 'blocked',
    status,
  }
}

// 太阳刚露出时向后取整，最后可见时向前取整。越界禁用，避免滑轨静默截到另一时刻。
export function terrainEvents(day, start) {
  const time = iso => typeof iso === 'string' ? Date.parse(iso) : NaN
  const first = Math.ceil(time(day?.first_visible) / minute) * minute
  const last = Math.floor(time(day?.last_visible) / minute) * minute
  const event = (label, ms, shift, change) => {
    const reason = !Number.isFinite(ms) ? '暂无估计'
      : first > last ? '无可用整分钟'
        : !(ms >= start && ms <= start + 48 * hour) ? '超出时间轴' : ''
    return {
      label, ms, target: reason ? null : ms, reason,
      shift: Number.isFinite(shift) ? (shift ? change + '约 ' + shift + ' 分钟' : '无明显时差') : '',
    }
  }
  return [
    event('首露', first, day?.delay_minutes, '推迟'),
    event('末见', last, day?.advance_minutes, '提前'),
  ]
}
