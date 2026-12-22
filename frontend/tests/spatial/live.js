// 只读核验独立 V38 服务，显式运行，避免无数据库时误报。
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { listSpots, request } from '../../src/api.js'
import { within } from '../../src/spatial/nearby.js'
import { matches } from '../../src/catalog.js'

const original = globalThis.fetch
globalThis.fetch = (url, init) => original('http://127.0.0.1:5173' + url, init)
const cases = fixture.cases
const spots = (await listSpots()).filter(s => !s.is_custom)
assert.equal(spots.length,29)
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
