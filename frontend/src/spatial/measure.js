import { bearingTo } from '../alignment.js'
import { request } from '../api.js'
import { R, rad, distance } from './nearby.js'

const point = ([lng,lat]) => ({lng,lat})

export function measure(points, closed) {
  const path = closed ? [...points,points[0]] : points
  let total = 0, sum = 0
  const legs = path.slice(1).map((b,i) => {
    const a = path[i]
    const length = distance(a,b)
    total += length
    if (closed) {
      // 与圈选共用经纬度直边。对边上 sin(纬度) 取积分均值，
      // 避免端点均值近似使同一条斜边分段前后的面积不同。
      const half = (b[1]-a[1])*rad/2
      const mean = Math.sin((a[1]+b[1])*rad/2) * (half ? Math.sin(half)/half : 1)
      sum += (b[0]-a[0])*rad * mean
    }
    return {length,bearing:bearingTo(point(a),point(b))}
  })
  return {legs,total,area:closed ? R*R * Math.abs(sum) : null}
}

// 首末点优先与取景剖面共用同一对地面高程，不含观察者或目标离地高度。
// 剖面缺测时两端一起回退，避免把单侧基础栅格和另一侧精细剖面拼成高差。
export async function endpoints(points, signal, api=request) {
  const origin = point(points[0]), target = point(points.at(-1))
  const post = (path, body) => api(path,{body,signal})
  let sight = null
  if (distance(points[0],points.at(-1)) >= 1) {
    try {
      const result = await post('/sightline',{origin,target})
      if (Number.isFinite(result?.distance_m)) sight = result
    } catch { /* 缺少椭球结果时仍可单独查询地面高程。 */ }
  }
  const profile = sight?.profile
  const fromProfile = Number.isFinite(profile?.start_elevation_m) && Number.isFinite(profile?.end_elevation_m)
  let a, b
  if (fromProfile) {
    a = {elevation_m:profile.start_elevation_m, resolution_m:profile.samples?.[0]?.resolution_m}
    b = {elevation_m:profile.end_elevation_m, resolution_m:profile.samples?.at(-1)?.resolution_m}
  } else if (!signal?.aborted) {
    const pair = await Promise.allSettled([post('/ground',origin),post('/ground',target)])
    a = pair[0].value
    b = pair[1].value
  }
  const elevation = r => Number.isFinite(r?.elevation_m) ? +r.elevation_m.toFixed(1) : null
  const start = elevation(a), end = elevation(b)
  return {start,end,delta:start==null || end==null ? null : end-start,sight,
    fromProfile,resolution:[a?.resolution_m,b?.resolution_m]}
}
