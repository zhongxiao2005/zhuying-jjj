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
    sum += (b[0]-a[0])*rad * (Math.sin(a[1]*rad)+Math.sin(b[1]*rad))
    return {length,bearing:bearingTo(point(a),point(b))}
  })
  return {legs,total,area:closed ? R*R/2 * Math.abs(sum) : null}
}

// 折线的椭球对照和高差均针对首末点。独立处理三个请求的缺失与失败。
export async function endpoints(points, signal, api=request) {
  const origin = point(points[0]), target = point(points.at(-1))
  const post = (path, body) => api(path,{body,signal})
  const [a,b,line] = await Promise.allSettled([
    post('/ground',origin),post('/ground',target),
    distance(points[0],points.at(-1))>=1 ? post('/sightline',{origin,target}) : null,
  ])
  const elevation = r => Number.isFinite(r.value?.elevation_m) ? r.value.elevation_m : null
  const start = elevation(a), end = elevation(b)
  const sight = Number.isFinite(line.value?.distance_m) ? line.value : null
  return {start,end,delta:start==null || end==null ? null : end-start,sight}
}
