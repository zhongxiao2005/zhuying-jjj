import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { measure, endpoints } from '../../src/spatial/measure.js'
import { polygon } from '../../src/spatial/geometry.js'

const near = (a,b,epsilon=0.1) => assert.ok(Math.abs(a-b)<epsilon, a+' vs '+b)
const ab = fixture.cases.find(c=>c.id==='S3-segment').input.points
for (const {id,input,expected} of fixture.cases.filter(c=>c.id.startsWith('S3'))) {
  test(id, () => {
    const s = expected.sphere
    if (input.vertices) {
      for (const p of [input.vertices,input.vertices.toReversed()]) {
        const result = measure(p,true)
        near(result.total,s.perimeter_m)
        near(result.area,s.area_m2,1)
        assert.equal(result.legs.length,4)
      }
    } else {
      const {total,legs,area} = measure(input.points,false)
      near(total,s.distance_m)
      assert.equal(area,null)
      const az = s.azimuth_deg_by_segment || [s.azimuth_deg]
      az.forEach((v,i)=>v==null ? assert.equal(legs[i].bearing,null) : near(legs[i].bearing,v))
      near(measure([...input.points,input.points.at(-1)],false).total,total)
    }
  })
}
test('同一条斜边增加共线顶点不改变测面结果，两个三角形可以拼回原矩形', () => {
  const a=[116,39], b=[116.02,39], c=[116.02,39.02], d=[116,39.02]
  const area = points => measure(polygon(points),true).area
  const upper = area([a,c,d])
  near(area([a,[116.01,39.01],c,d]),upper,0.001)
  near(area([d,c,[116.01,39.01],a]),upper,0.001)
  near(upper+area([a,b,c]),area([a,b,c,d]),0.001)
})
test('近共线三角形保留真实的小面积，不产生几十平方米的虚假面积', () => {
  const points=[[116,39],[116.01,39.0100000001],[116.02,39.02]]
  // 经纬平面三角形的面积乘当地球面面积系数，纬度变化不超过 0.01°。
  const expected = .02*1e-10/2*(6371000*Math.PI/180)**2*Math.cos(39.01*Math.PI/180)
  for (const p of [points,points.toReversed()]) near(measure(polygon(p),true).area,expected,0.00001)
})
test('高程缺测、请求失败与 0 米', async () => {
  for (const value of [null,NaN,'',undefined,Infinity]) {
    const result = await endpoints(ab,undefined,async (path,{body})=>{
      if (path==='/sightline') throw Error('422')
      return {elevation_m:body.lng===116 ? 0 : value}
    })
    assert.equal(result.start,0)
    assert.equal(result.delta,null)
    assert.equal(result.sight,null)
  }
  const result = await endpoints(ab,undefined,async path=>{
    if (path==='/ground') throw Error('offline')
    return {distance_m:866.3,azimuth:89.9969}
  })
  assert.equal(result.delta,null)
  assert.equal(result.sight.distance_m,866.3)
})
test('测距复用取景剖面地面高程，单侧缺测时两端整体回退，取消后不再发请求', async () => {
  const seen = []
  const profile = {
    start_elevation_m:1161.4,end_elevation_m:1109.781,
    samples:[{resolution_m:7.313},{resolution_m:14.629}],
  }
  const api = async (path,{body}) => {
    seen.push(path)
    if (path==='/sightline') return {distance_m:2037.6,profile}
    return {elevation_m:body.lng===115.5 ? 1180.4 : 1120.9,resolution_m:117}
  }
  const path = [[115.5,39.98],[115.52,39.97]]
  const detailed = await endpoints(path,undefined,api)
  assert.deepEqual(seen,['/sightline'])
  assert.ok(detailed.fromProfile)
  near(detailed.delta,-51.6)
  assert.deepEqual(detailed.resolution,[7.313,14.629])
  profile.end_elevation_m = null
  const fallback = await endpoints(path,undefined,api)
  assert.equal(fallback.fromProfile,false)
  near(fallback.delta,-59.5)
  assert.deepEqual(fallback.resolution,[117,117])
  const c = new AbortController()
  let calls = 0
  await endpoints(path,c.signal,async ()=>{ calls++; c.abort(); throw Error('cancelled') })
  assert.equal(calls,1)
})
