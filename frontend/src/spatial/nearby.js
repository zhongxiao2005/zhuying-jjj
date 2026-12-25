import { ref, shallowRef, watch } from 'vue'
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

// 在线机位按 PostGIS geography 检索，缓冲圈也按 WGS84 椭球正算。
// 与 backend/app/profiles.py 的 Vincenty 正算一致，仅绘制 1500 km 以内的短弧。
const F = 1 / 298.257223563
const B = 6378137 * (1-F)
function ellipsoidEndpoint(center, azimuth, km) {
  const u1 = Math.atan((1-F) * Math.tan(center.lat*rad))
  const s1 = Math.sin(u1), c1 = Math.cos(u1)
  const sa = Math.sin(azimuth*rad), ca = Math.cos(azimuth*rad)
  const sinAlpha = c1 * sa, cos2Alpha = 1 - sinAlpha**2
  const sigma1 = Math.atan2(s1, c1*ca)
  const u = cos2Alpha * (1/(1-F)**2 - 1)
  const aa = 1 + u/16384*(4096 + u*(-768 + u*(320-175*u)))
  const bb = u/1024*(256 + u*(-128 + u*(74-47*u)))
  const c = F/16*cos2Alpha*(4 + F*(4-3*cos2Alpha))
  const base = km*1000/(B*aa)
  let arc = base
  for (let i=0; i<5; i++) {
    const m = Math.cos(2*sigma1 + arc)
    const sn = Math.sin(arc), cs = Math.cos(arc)
    arc = base + bb*sn*(m + bb/4*(cs*(2*m*m-1) - bb/6*m*(4*sn*sn-3)*(4*m*m-3)))
  }
  const sn = Math.sin(arc), cs = Math.cos(arc), m = Math.cos(2*sigma1 + arc)
  const lat = Math.atan2(s1*cs+c1*sn*ca, (1-F)*Math.hypot(sinAlpha, s1*sn-c1*cs*ca))
  const lon = Math.atan2(sn*sa, c1*cs-s1*sn*ca)
    - (1-c)*F*sinAlpha*(arc + c*sn*(m+c*cs*(2*m*m-1)))
  return [center.lng + lon/rad, lat/rad]
}

export function circle(center, km, ellipsoid = false) {
  const project = ellipsoid ? ellipsoidEndpoint : endpoint
  const ring = Array.from({length:720}, (_, i) => project(center, i/2, km))
  return [...ring, ring[0]]
}

export function validRadius(value) {
  return ['string','number'].includes(typeof value) && Number(value) > 0 && Number(value) <= 1500
}

export function within(spots, center, km, features) {
  const distances = features && new Map(features.map(({properties:p}) => [p.id, p.distance_km]))
  // 球面终点正算后再反算有纳米级舍入误差。接口给出的椭球距离不使用此容差。
  const limit = distances ? km : Number(km) + 8 * Number.EPSILON * R / 1000
  return unique(spots).filter(s => s.id !== center.id)
    .map(spot => ({ spot, km: distances ? distances.get(spot.id) : distance(xy(center), xy(spot))/1000 }))
    .filter(row => Number.isFinite(row.km) && row.km >= 0 && row.km <= limit)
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

// 完整目录决定椭球查询的有效期。只改变筛选时，在 within 中求交，不丢弃查询中心。
export function useNearbyDistances(active, props, fetchApi = request) {
  const pending = ref(false)
  const features = shallowRef(null)
  // 目录可能整批替换，也可能原地新增机位或更新同一 ID 的坐标。
  const revision = () => props.catalogRevision?.map(s => [s.id, s.lng, s.lat, s.revision])
  watch([active, () => props.offline, revision], async ([a, offline], _, cleanup) => {
    features.value = null
    pending.value = false
    if (a?.type !== 'near' || a.center.id == null || a.center.temporary) return
    if (props.catalogRevision) {
      const center = props.catalogRevision.find(s => s.id === a.center.id)
      if (center !== a.center) {
        // 编辑后让新中心重新触发查询，已删除的中心不能再使用旧坐标。
        active.value = center ? { ...a, center } : null
        return
      }
    }
    if (offline) return
    const controller = new AbortController()
    const { signal } = controller
    cleanup(() => controller.abort())
    pending.value = true
    try {
      const data = await lookup(a.center, a.km, signal, fetchApi)
      if (!signal.aborted) features.value = data
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      if (!signal.aborted) pending.value = false
    }
  }, { immediate: true })
  return { pending, features }
}
