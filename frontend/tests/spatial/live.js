// 可用本机服务，也可由浏览器回归传入随机端口的隔离库。
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { listSpots, request } from '../../src/api.js'
import { measure, endpoints } from '../../src/spatial/measure.js'
import { describe } from '../../src/spatial/statistics.js'
import { within } from '../../src/spatial/nearby.js'
import { matches } from '../../src/catalog.js'

const original = globalThis.fetch
const origin = process.argv[2] || 'http://127.0.0.1:5173/'
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+\/$/)
globalThis.fetch = (url, init) => original(new URL(url, origin), init)
const cases = fixture.cases
const spots = (await listSpots()).filter(s => !s.is_custom)
assert.equal(spots.length,cases.find(c=>c.id==='S4-all').expected.count)
for (const {id,input,expected} of cases.filter(c=>c.id.startsWith('S1'))) {
  const center = spots.find(s=>s.id===input.center_id)
  const visible = spots.filter(s=>matches(s,{...input,region:'全部',bortle:9,text:''}))
  const data = await request('/spots/' + center.id + '/nearby?radius_km=' + input.radius_km)
  for (const [kind,features] of [['postgis',data.features],['offline_sphere',null]]) {
    const actual = within(visible,center,input.radius_km,features)
      .map(r=>({id:r.spot.id,distance_km:+r.km.toFixed(6)}))
    console.log(id,kind,JSON.stringify(actual))
    assert.deepEqual(actual,expected[kind])
  }
}
for (const {id,input,expected} of cases.filter(c=>c.id.startsWith('S3'))) {
  const p = input.vertices || input.points
  console.log(id,JSON.stringify(measure(p,!!input.vertices)))
  if (expected.ground) {
    const fwd = await endpoints(p), rev = await endpoints(p.toReversed())
    console.log('AB',fwd.start,fwd.end,fwd.delta,fwd.sight?.distance_m,fwd.sight?.azimuth,'BA',rev.delta)
    assert.equal(fwd.sight.distance_m,expected.postgis_sightline.distance_m)
    assert.equal(fwd.sight.azimuth,expected.postgis_sightline.azimuth_deg)
    assert.deepEqual([fwd.start,fwd.end],expected.ground.elevation_m)
    assert.equal(+fwd.delta.toFixed(1),expected.ground.delta_m)
    assert.equal(+rev.delta.toFixed(1),expected.ground.reverse_delta_m)
  }
}
for (const {id,input,expected} of cases.filter(c=>c.id.startsWith('S4'))) {
  const selected = input.ids ? input.ids.map(key=>spots.find(s=>s.id===key)) : spots
  const {records,media,region,themes,levels,elevation} = describe(selected)
  console.log(id,JSON.stringify({count:records.length,media,region,themes,levels,elevation}))
  assert.equal(records.length,expected.count)
  assert.deepEqual(media,expected.api_catalog)
  assert.deepEqual(region,expected.region)
  assert.deepEqual(themes,expected.themes)
  assert.deepEqual(levels,expected.bortle_B1_to_B9)
  if (elevation.mean!=null) elevation.mean = +elevation.mean.toFixed(2)
  assert.deepEqual(elevation,expected.elevation_m)
  if (expected.online_panorama_ids) assert.deepEqual(
    records.filter(r=>r.has_online_panorama).map(r=>r.id).sort((a,b)=>a-b),expected.online_panorama_ids)
}
