import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { measure, endpoints } from '../../src/spatial/measure.js'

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
