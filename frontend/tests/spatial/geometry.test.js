import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { spots } from '../../src/demo.js'
import { rectangle, polygon, inside, parseVertices } from '../../src/spatial/geometry.js'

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
test('无效坐标、共线、折返和非相邻触边',()=>{
  assert.deepEqual(parseVertices('1,2;3，4'),[[1,2],[3,4]])
  for (const v of ['','1,','abc,2','200,15','1,2,3']) assert.throws(()=>parseVertices(v))
  for (const v of ['1,1;1,1;2,1','0,0;1,1;2,2','1,1;3,1;2,1;2,2','0,0;2,0;2,2;1,0;0,2'])
    assert.throws(()=>polygon(parseVertices(v)))
})
