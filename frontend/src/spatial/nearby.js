import { endpoint } from '../directions.js'
import { request } from '../api.js'

export const R = 6371000
export const rad = Math.PI / 180
export const xy = ({ lng, lat }) => [lng, lat]
export const unique = spots => [...new Map(spots.map(s => [s.id, s])).values()]

export function distance([x, y], [u, v]) {
  const h = Math.sin((v-y)*rad/2)**2 +
    Math.cos(y*rad) * Math.cos(v*rad) * Math.sin((u-x)*rad/2)**2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function circle(center, km) {
  const ring = Array.from({length:72}, (_, i) => endpoint(center, i*5, km))
  return [...ring, ring[0]]
}

export function validRadius(value) {
  return ['string','number'].includes(typeof value) && Number(value) > 0 && Number(value) <= 1500
}

export function within(spots, center, km, features) {
  const distances = features && new Map(features.map(({properties:p}) => [p.id, p.distance_km]))
  return unique(spots).filter(s => s.id !== center.id)
    .map(spot => ({ spot, km: distances ? distances.get(spot.id) : distance(xy(center), xy(spot))/1000 }))
    .filter(row => Number.isFinite(row.km) && row.km >= 0 && row.km <= km)
    .sort((a, b) => a.km - b.km || a.spot.id - b.spot.id)
}

export async function lookup(center, km, signal, fetchApi = request) {
  if (center.id == null || center.temporary) return null
  try {
    const data = await fetchApi('/spots/' + center.id + '/nearby?radius_km=' + km, {signal})
    if (Array.isArray(data.features) && data.features.every(f =>
      f?.properties?.id != null && Number.isFinite(f.properties.distance_km))) return data.features
  } catch (error) {
    if (signal.aborted) throw error
  }
  return null
}
