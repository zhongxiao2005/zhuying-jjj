import assert from 'node:assert/strict'
import test from 'node:test'
import { terrainWall } from '../src/terrainWall.js'

const cell = 1 / (256 * 2 ** 7)
function square(x, size) {
  const y = 0.375
  return [{x,y}, {x:x+size,y}, {x:x+size,y:y-size}, {x,y:y-size}, {x,y}]
}

test('地形切面细分长边，主陆、海岛各自闭合，绕向一致', () => {
  const wall = terrainWall([square(0.8125,2*cell), square(0.875,cell)])
  const v = wall.update({ getDrawnElevationForLngLat: () => 0 }).subarray(wall.clip.length)
  assert.equal(v.length, (8+4)*24)
  for (const [start,end] of [[0,8],[8,12]]) {
    let area = 0
    for (let i = start; i < end; i++) {
      const a = i*24, b = a+4, next = (i+1 === end ? start : i+1)*24
      assert.equal(Math.hypot(v[b]-v[a], v[b+1]-v[a+1]), cell)
      assert.equal(v[b], v[next])
      assert.equal(v[b+1], v[next+1])
      area += v[a]*v[b+1] - v[a+1]*v[b]
    }
    // 纬度向北，墨卡托 y 向南。
    assert.ok(area < 0)
  }
})

test('切面复用地表已显示的高程，缺块时不冒出上一帧的围墙', () => {
  const wall = terrainWall([square(0.8125,cell)])
  const heights = [-4,120,450,1100]
  let calls = 0
  const v = wall.update({ getDrawnElevationForLngLat: () => heights[calls++] })
  assert.equal(calls, 4)
  for (let i = 0; i < 4; i++) {
    const a = wall.clip.length + i*24
    assert.equal(v[a+2], heights[i])
    assert.equal(v[a+6], heights[(i+1)%4])
    assert.equal(v[a+18], heights[(i+1)%4])
    assert.ok(v[a+3] > 0 && v[a+11] < 0)
  }
  assert.equal(wall.update({ getDrawnElevationForLngLat: () => undefined }), v)
  for (let i = wall.clip.length+2; i < v.length; i += 4) assert.equal(v[i], 0)
})
