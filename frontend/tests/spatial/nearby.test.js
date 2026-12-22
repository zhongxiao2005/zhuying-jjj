import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { spots } from '../../src/demo.js'
import { matches } from '../../src/catalog.js'
import { circle, lookup, validRadius, within } from '../../src/spatial/nearby.js'

for (const {id,input,expected} of fixture.cases.filter(c=>c.id.startsWith('S1'))) {
  test(id, () => {
    const center = spots.find(s=>s.id===input.center_id)
    const visible = spots.filter(s=>matches(s,{...input,region:'全部',bortle:9,text:''}))
    const rows = within(visible,center,input.radius_km)
    assert.deepEqual(rows.map(r=>({id:r.spot.id,distance_km:+r.km.toFixed(6)})),expected.offline_sphere)
  })
}
test('半径范围与闭环', () => {
  for (const n of ['',0,-1,1501,Infinity,NaN,'abc',null,true]) assert.equal(validRadius(n),false)
  assert.ok(validRadius(1500))
  const ring = circle(spots[0],20)
  assert.equal(ring.length,73)
  assert.deepEqual(ring[0],ring.at(-1))
})
test('交集、去重、原始距离边界、同距按 ID', () => {
  const input = [spots[1],spots[0],spots[0],spots[2],spots[3]]
  const data = [0,20,20,20.00001,0,1].map((distance_km,id)=>({properties:{id,distance_km}}))
  const rows = within(input,spots[3],20,data)
  assert.deepEqual(rows.map(r=>r.spot.id),[1,2])
  assert.equal(rows[0].spot,spots[0])
  assert.equal(within(spots,{lng:115.5,lat:39.98},0.1)[0].spot.id,1)
})
test('请求失败降级，取消单独处理', async () => {
  const c = new AbortController()
  const fail = async () => {throw Error('offline')}
  assert.equal(await lookup(spots[0],20,c.signal,fail),null)
  c.abort()
  await assert.rejects(lookup(spots[0],20,c.signal,fail))
})
