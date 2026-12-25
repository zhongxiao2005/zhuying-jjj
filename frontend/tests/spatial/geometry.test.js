import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GeoJSONVT } from '@maplibre/geojson-vt'
import fixture from './cases.json' with {type:'json'}
import { spots } from '../../src/demo.js'
import { rectangle, polygon, inside, parseVertices, displayEdges } from '../../src/spatial/geometry.js'
import { collection, feature } from '../../src/spatial/layers.js'

for (const {id,input,expected} of fixture.cases.filter(c=>c.id.startsWith('S2'))) {
  test(id, () => {
    const box = input.bbox
    const p = box ? rectangle([box.slice(0,2),box.slice(2)]) : input.vertices
    if (expected.valid===false) return assert.throws(()=>polygon(p),/自交/)
    for (const points of [p,p.toReversed()]) {
      const area = polygon([...points,points.at(-1),points[0]])
      const actual = inside([...spots,...spots],area).map(s=>s.id)
      assert.deepEqual(actual,expected.ids)
    }
  })
}
test('顶点、边界、近邻区外',()=>{
  const points = [[0,0],[2,0],[2,2],[0,2]]
  const items = [...points,[1,0],[2,1],[0,1],[2.00000001,1]].map(([lng,lat],id)=>({lng,lat,id}))
  assert.deepEqual(inside(items,points),items.slice(0,-1))
})
test('国贸落在斜边上，正反向都命中，区分斜边两侧的近邻点',()=>{
  const points = parseVertices('116.452,39.899;116.472,39.919;116.452,39.919')
  const station = spots.find(s=>s.id===7)
  const nearby = [station, {id:101,lng:station.lng,lat:station.lat+1e-10},
    {id:102,lng:station.lng,lat:station.lat-1e-10}]
  for (const ring of [points,points.toReversed()]) {
    assert.deepEqual(inside(spots,polygon(ring)).map(s=>s.id),[7])
    assert.deepEqual(inside(nearby,polygon(ring)).map(s=>s.id),[7,101])
  }
})
test('跨市三角形经墨卡托投影并切片后，国贸标记仍落在斜边上，含闭合边和反向',()=>{
  const [a,b,c] = parseVertices('115.462,38.409;117.462,41.409;115.462,41.409')
  const station = spots.find(s=>s.id===7)
  const pt = [station.lng,station.lat]
  for (const ring of [[a,b,c],[a,c,b],[b,c,a]]) {
    const selected = inside(spots,ring)
    assert.equal(selected.length,10)
    assert.ok(selected.includes(station))
    const display = displayEdges(ring,true)
    assert.deepEqual(display[0],display.at(-1))
    assert.equal(ring.length,3)
    const tiles = new GeoJSONVT(collection([feature('Polygon',[display]),feature('Point',pt)]),{tolerance:0})
    const tile = tiles.getTile(12,3373,1552)
    const point = tile.features.find(f=>f.type===1).geometry[0]
    const boundary = tile.features.find(f=>f.type===3).geometry[0]
    assert.ok(boundary.some(v=>v[0]===point[0] && v[1]===point[1]))
  }
  const preview = displayEdges([a,b],false)
  assert.deepEqual(preview.at(-1),b)
  assert.deepEqual(preview[(preview.length-1)/2],pt)
  const box = rectangle([a,b])
  assert.deepEqual(displayEdges(box,true),[...box,a])
})
test('拒绝十进制经纬度共线与闭合处折返，保留合法的同向分段',()=>{
  const [a,b,c] = parseVertices('116,39;116.01,39.01;116.02,39.02')
  const d = [116,39.02]
  for (const path of [[a,b,c],[c,b,a],[b,c,a,b]]) {
    assert.throws(()=>polygon(path),/共线/)
  }
  assert.throws(()=>polygon([c,b,d,a,c]),/折返|自交/)
  assert.deepEqual(polygon([a,b,c,d,a]),[a,b,c,d])
  assert.equal(polygon([a,[116.01,39.0100000001],c]).length,3)
})
test('无效坐标、共线、折返和非相邻触边',()=>{
  assert.deepEqual(parseVertices('1,2;3，4'),[[1,2],[3,4]])
  assert.deepEqual(parseVertices('116 , 39;116.01  39.01'),[[116,39],[116.01,39.01]])
  for (const v of ['','1,','abc,2','200,15','1,2,3','116,,39','116， ，39']) assert.throws(()=>parseVertices(v))
  for (const v of ['1,1;1,1;2,1','0,0;1,1;2,2','1,1;3,1;2,1;2,2','0,0;2,0;2,2;1,0;0,2'])
    assert.throws(()=>polygon(parseVertices(v)))
})
