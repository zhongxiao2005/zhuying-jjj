import { sunTimes } from './demo.js'
import { day, hour } from './time.js'

const rad = Math.PI / 180

function sample(track, index) {
  const az = track.points[index * 2], alt = track.points[index * 2 + 1]
  // 原始空值必须在缩放前排除，null / 1000 会误判为正北或地平线。
  if (!Number.isFinite(az) || !Number.isFinite(alt)) return null
  const azimuth = (az / track.scale) % 360, elevation = alt / track.scale
  if (!Number.isFinite(azimuth) || Math.abs(elevation) > 90) return null
  return { azimuth: azimuth < 0 ? azimuth + 360 : azimuth, elevation }
}

function lunarDirection(a, b, f) {
  // 五分钟内沿两个单位方向的弦插值。高空过顶时方位可翻转近 180°，
  // 直接线性插值方位会凭空扫过半圈。这里统一在东、北、天坐标中计算。
  const left = (1 - f) * Math.cos(a.elevation * rad)
  const right = f * Math.cos(b.elevation * rad)
  const east = left * Math.sin(a.azimuth * rad) + right * Math.sin(b.azimuth * rad)
  const north = left * Math.cos(a.azimuth * rad) + right * Math.cos(b.azimuth * rad)
  const up = (1 - f) * Math.sin(a.elevation * rad) + f * Math.sin(b.elevation * rad)
  const horizontal = Math.hypot(east, north)
  if (horizontal < 1e-12) return null // 天顶或天底没有唯一的水平方位。
  return {
    azimuth: (Math.atan2(east, north) / rad + 360) % 360,
    elevation: Math.atan2(up, horizontal) / rad,
  }
}

// 卡片、地图、对齐和实拍共用位置计算。五分钟月球轨迹与分钟太阳轨迹各自独立。
export function directionAt(body, ms, forecast) {
  if (!Number.isFinite(ms) || (body !== 'sun' && body !== 'moon')) return null
  const lunar = body === 'moon'
  const track = lunar ? forecast?.moonTrack : forecast?.sunTrack
  if (track?.step_seconds === (lunar ? 300 : 60) && Number.isFinite(track.scale) && track.scale > 0) {
    const index = (ms - Date.parse(track.start)) / (track.step_seconds * 1000)
    if (index >= 0 && track.points?.length >= 2 * (Math.ceil(index) + 1)) {
      if (Number.isInteger(index)) {
        const point = sample(track, index)
        return lunar && Math.abs(point?.elevation) === 90 ? null : point
      }
      if (lunar) {
        const i = Math.floor(index)
        const a = sample(track, i), b = sample(track, i + 1)
        return a && b ? lunarDirection(a, b, index - i) : null
      }
    }
  }
  // 旧接口或轨迹覆盖外，保留原有整点数据和跨正北短弧算法。
  if (typeof forecast?.hours?.get !== 'function') return null
  const t = Math.floor(ms / hour) * hour
  const a = forecast.hours.get(t), b = forecast.hours.get(t + hour)
  const az = body + '_azimuth', alt = body + '_elevation'
  if (![a?.[az], b?.[az], a?.[alt], b?.[alt]].every(Number.isFinite)) return null
  const f = (ms - t) / hour
  const arc = (b[az] - a[az] + 540) % 360 - 180
  return {
    azimuth: (a[az] + f * arc + 360) % 360,
    elevation: a[alt] + f * (b[alt] - a[alt]),
  }
}

export function sunlight(spot, ms, forecast) {
  const sun = directionAt('sun', ms, forecast)
  if (sun) return { sunAz: sun.azimuth, sunAlt: sun.elevation }
  // 临时选点和离线模式用北京时间的太阳正午估算方向。
  const { sunrise, sunset } = sunTimes(spot, ms)
  const date = new Date(ms + 8 * hour)
  const n = Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / day) + 1
  const dec = 23.44 * rad * Math.sin((n - 81) * 2 * Math.PI / 365)
  const phi = spot.lat * rad
  const angle = (ms - (sunrise + sunset) / 2) / hour * 15 * rad
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(angle))
  const az = Math.atan2(Math.sin(angle), Math.cos(angle) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi))
  return { sunAz: (az / rad + 180) % 360, sunAlt: alt / rad }
}
