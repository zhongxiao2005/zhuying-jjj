import assert from 'node:assert/strict'
import test from 'node:test'
import { placeMarkers } from '../src/markerLayout.js'

test('全貌避让保留选中点，近景拉开距离后各标记回到原位置', () => {
  const source = [{x:10,y:5,pano:true}, {x:15,y:8}, {x:10,y:5,selected:true}]
  const result = placeMarkers(source)
  assert.deepEqual(result[2], {x:10,y:5,dx:0,dy:0})
  result.forEach(({x,y,dx,dy},i) => {
    assert.deepEqual([x-dx,y-dy], [source[i].x,source[i].y])
    for (const other of result.slice(i+1)) assert.ok(Math.hypot(x-other.x,y-other.y) >= 27)
  })
  const apart = placeMarkers([{x:10,y:5}, {x:37,y:5,pano:true}])
  assert.ok(apart.every(p => !p.dx && !p.dy))
})

test('密集区普通机位优先，全景标记避让稳定且不修改输入坐标', () => {
  const dots = Array.from({length:29}, (_,i) => Object.freeze({x:180,y:228,pano:i!==28}))
  const result = placeMarkers(dots)
  assert.deepEqual(result[28],{x:180,y:228,dx:0,dy:0})
  assert.deepEqual(placeMarkers(dots),result)
  for (const p of result) for (const q of result) {
    if (p!==q) assert.ok(Math.hypot(p.x-q.x,p.y-q.y)>=27)
  }
})
