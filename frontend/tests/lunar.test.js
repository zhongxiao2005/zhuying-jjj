import assert from 'node:assert/strict'
import test from 'node:test'
import { alignmentAt, alignmentWindows } from '../src/alignment.js'
import { directionAt } from '../src/solar.js'
import { hour, minute } from '../src/time.js'

const first = '2026-12-31T23:00:00+08:00'
const start = Date.parse(first)
const spot = { lat: 39.9, lng: 116.4 }
const north = { ...spot, lat: 40.9 }
const track = (points, step = 300) => ({
  start: first, step_seconds: step, fields: ['azimuth', 'elevation'], scale: 1000, points,
})
const hours = new Map([
  [start, { moon_azimuth: 178, moon_elevation: -12, sun_azimuth: 0, sun_elevation: 16 }],
  [start + hour, { moon_azimuth: 182, moon_elevation: -8, sun_azimuth: 0, sun_elevation: 16 }],
])

test('五分钟月球样本优先，太阳仍逐分钟精确读取，末个采样点可独立使用', () => {
  const f = {
    hours, moonTrack: track([359875, 2500, 125, 3200]),
    sunTrack: track([120001, -9101, 121033, -9123], 60),
  }
  assert.deepEqual(directionAt('moon', start, f), { azimuth: 359.875, elevation: 2.5 })
  assert.deepEqual(directionAt('moon', start + 5 * minute, f), { azimuth: 0.125, elevation: 3.2 })
  assert.deepEqual(directionAt('sun', start + minute, f), { azimuth: 121.033, elevation: -9.123 })
  assert.equal(alignmentAt(spot, north, start, f).moon.side, '左侧')
  assert.equal(alignmentAt(spot, north, start + 5 * minute, f).moon.side, '右侧')
})

test('仅有月球轨迹也可查对齐，跨北不经过南，最佳时刻与详情同一分钟', () => {
  const f = { moonTrack: track([357000, 10000, 0, 10000, 3000, 10000]) }
  const [window] = alignmentWindows(spot, north, start, f)
  assert.equal(window.body, 'moon')
  assert.equal(window.start, start + 2 * minute)
  assert.equal(window.end, start + 8 * minute)
  assert.equal(window.ms, start + 5 * minute)
  assert.equal(window.terrainStatus, 'unknown')
  assert.equal(alignmentAt(spot, north, window.ms, f).moon.terrainStatus, 'unknown')
  assert.equal(alignmentAt(spot, north, window.ms, f).moon.delta, 0)
  const wrap = { moonTrack: track([359500, 10000, 500, 10000]) }
  assert.equal(directionAt('moon', start + 2.5 * minute, wrap).azimuth, 0)
  assert.deepEqual(alignmentWindows(spot, north, start, wrap, 180), [])
})

test('北京高空过中天，五分钟插值得到的逐分钟位置与 Astral UTC 结果吻合', () => {
  // 北京 39.9°N、116.4°E。端点为千分之一度轨迹，中间四分钟由 Astral 3.2 独立计算。
  const moonTrack = { ...track([177243, 77691, 182207, 77694]), start: '2026-12-23T23:45:00+08:00' }
  const expected = [[178.234879, 77.697950], [179.227750, 77.701801],
    [180.220962, 77.702478], [181.214039, 77.699978]]
  for (const [i, [az, alt]] of expected.entries()) {
    const value = directionAt('moon', Date.parse(moonTrack.start) + (i + 1) * minute, { moonTrack })
    assert.ok(Math.abs(value.azimuth - az) < 0.003)
    assert.ok(Math.abs(value.elevation - alt) < 0.003)
  }
})

test('接近天顶的方位翻转不会扫过半圈，恰在天顶时没有水平对齐', () => {
  const f = { moonTrack: track([90000, 89500, 270000, 89500]) }
  const before = directionAt('moon', start + 2 * minute, f)
  const after = directionAt('moon', start + 3 * minute, f)
  assert.ok(before.elevation > 89.89 && after.elevation > 89.89)
  assert.ok(Math.abs(before.azimuth - 90) < 1e-8)
  assert.ok(Math.abs(after.azimuth - 270) < 1e-8)
  assert.equal(directionAt('moon', start + 2.5 * minute, f), null)
  assert.deepEqual(alignmentWindows(spot, north, start, f), [])
  const exact = { moonTrack: track([90000, 89000, 0, 90000, 270000, 89000]) }
  assert.equal(alignmentAt(spot, north, start + 5 * minute, exact).moon, null)
  assert.deepEqual(alignmentWindows(spot, north, start, exact), [])
})

test('明确缺测的轨迹点不变成零值，缺测两侧不跨点插值', () => {
  const f = { hours, sunTrack: track([null, 4200], 60), moonTrack: track([0, 500, null, 1500, 0, 1200]) }
  assert.equal(directionAt('sun', start, f), null)
  assert.equal(directionAt('moon', start, f).azimuth, 0)
  for (let i = 1; i < 10; i++) assert.equal(directionAt('moon', start + i * minute, f), null)
  assert.equal(directionAt('moon', start + 10 * minute, f).elevation, 1.2)
  for (const alt of [null, NaN, undefined, Infinity, 90100]) {
    assert.equal(directionAt('moon', start, { moonTrack: track([0, alt]) }), null)
  }
})

test('老接口、轨迹缺失、错误步长及覆盖范围外沿用逐小时口径', () => {
  for (const moonTrack of [undefined, track([]), track([0, 3000, 0, 3000], 60),
    track([0, 3000, 0, 3000]), { ...track([0, 3000]), scale: 0 }]) {
    assert.deepEqual(directionAt('moon', start + hour / 2, { hours, moonTrack }), { azimuth: 180, elevation: -10 })
  }
  assert.equal(directionAt('moon', start, { hours: [] }), null)
  assert.equal(directionAt('moon', start - minute, { hours, moonTrack: track([0, 3000]) }), null)
})

test('跨年 48 小时的末分钟仍可插值，轨迹起点不要求与时间轴起点相同', () => {
  const from = start + 59 * minute
  const f = { moonTrack: track(Array(49 * 12 + 1).fill([0, 25000]).flat()) }
  const [window] = alignmentWindows(spot, north, from, f)
  assert.equal(window.start, from)
  assert.equal(window.end, from + 48 * hour)
  assert.equal(window.ms, from)
})
