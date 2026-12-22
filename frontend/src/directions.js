import { beijing } from './time.js'
import { directionAt } from './solar.js'

const rad = Math.PI / 180

// 按真北顺时针的地理方位求球面终点。只表示投影方向，线长随缩放调整。
export function endpoint(spot, azimuth, km) {
  const phi = spot.lat * rad, theta = azimuth * rad, d = km / 6371
  const lat = Math.asin(Math.sin(phi) * Math.cos(d) + Math.cos(phi) * Math.sin(d) * Math.cos(theta))
  const lng = spot.lng * rad + Math.atan2(Math.sin(theta) * Math.sin(d) * Math.cos(phi),
    Math.cos(d) - Math.sin(phi) * Math.sin(lat))
  return [lng / rad, lat / rad]
}

export function skyRays(spot, ms, forecast, zoom) {
  if (!spot || !forecast?.hours) return []
  const day = forecast.days.get(beijing(ms).slice(0,10))
  const sun = directionAt('sun', ms, forecast)
  const moon = directionAt('moon', ms, forecast)
  if (!day?.sun || !sun || !moon) return []
  const length = 165 * 40075 * Math.cos(spot.lat * rad) / (512 * 2 ** zoom)
  return [
    ['日出', day.sun.sunrise_azimuth, '#ffd54d', false],
    ['日落', day.sun.sunset_azimuth, '#ff8063', false],
    ['太阳', sun.azimuth, '#ffffff', sun.elevation < 0],
    ['月亮', moon.azimuth, '#58dcff', moon.elevation < 0],
  ].filter(([, az]) => Number.isFinite(az)).map(([label, az, color, below]) => ({
    type: 'Feature', properties: { label, az, color, below },
    geometry: { type: 'LineString', coordinates: [[spot.lng, spot.lat], endpoint(spot, az, length)] },
  }))
}
