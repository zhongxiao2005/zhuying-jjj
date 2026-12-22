import assert from 'node:assert/strict'
import test from 'node:test'
import { alignmentAt, alignmentWindows, bearingTo } from '../src/alignment.js'
import { hour, minute } from '../src/time.js'

const spot = { lng: 116, lat: 40 }
const north = { lng: 116, lat: 41 }
const south = { lng: 116, lat: 39 }
const start = Date.parse('2026-12-31T23:00:00+08:00')
const terrain = { angles: Array(720).fill(10), step_deg: 0.5, open_horizon_deg: -0.3 }
const solar = (points, from = start) => ({
  start: new Date(from).toISOString(), step_seconds: 60, scale: 1000,
  points: points.flat().map(value => Math.round(value * 1000)),
})
const hourly = (rows, from = start) => new Map(rows.map(([sun, alt, moon, height], i) => [
  from + i * hour, { sun_azimuth: sun, sun_elevation: alt, moon_azimuth: moon, moon_elevation: height },
]))

test('初始方位正北为零，顺时针增加，换日线附近取短弧', () => {
  assert.equal(bearingTo(spot, north), 0)
  assert.equal(bearingTo(spot, south), 180)
  assert.equal(bearingTo({ lng: 179, lat: 0 }, { lng: -179, lat: 0 }), 90)
  assert.equal(bearingTo({ lng: -179, lat: 0 }, { lng: 179, lat: 0 }), 270)
  // 同纬度向东的初始大圆方位略偏北。
  assert.ok(Math.abs(bearingTo(spot, { lng: 117, lat: 40 }) - 89.6786) < 0.0001)
})

test('同点、对跖点、无效坐标和无效时间不产生对齐建议', () => {
  for (const target of [null, {}, spot, { ...spot }, { lat: -40, lng: -64 },
    { lat: 91, lng: 116 }, { lat: 41, lng: 200 }, { lat: NaN, lng: 116 }]) {
    assert.equal(bearingTo(spot, target), null)
    assert.equal(alignmentAt(spot, target, start, {}, 0), null)
    assert.deepEqual(alignmentWindows(spot, target, start, {}, 0), [])
  }
  for (const t of [null, Infinity, NaN, Number.MAX_VALUE]) {
    assert.equal(alignmentAt(spot, north, t, {}), null)
    assert.deepEqual(alignmentWindows(spot, north, t, {}), [])
  }
})

test('无天文数据仍有目标方位，绝不以示例轨迹补齐', () => {
  for (const f of [undefined, {}, { hours: [] }, { hours: new Map() }, { hours: hourly([[0, 30, 0, 40]]) }]) {
    assert.deepEqual(alignmentAt(spot, north, start, f), { bearing: 0, sun: null, moon: null })
    assert.deepEqual(alignmentWindows(spot, north, start, f), [])
  }
})

test('轨迹中的空值不会当作正北，缺测的太阳不影响月球', () => {
  const f = { sunTrack: solar([[0, 15]]), hours: hourly([[0, 15, 1, 8], [0, 15, 1, 8]]) }
  f.sunTrack.points[0] = null
  const value = alignmentAt(spot, north, start, f)
  assert.equal(value.sun, null)
  assert.equal(value.moon.aligned, true)
  assert.deepEqual(alignmentWindows(spot, north, start, { sunTrack: f.sunTrack }), [])
})

test('跨正北按左负右正计算，背后和同向有独立提示', () => {
  const f = { hours: hourly([[359, 15, 1, 14], [1, 15, 359, 14]]) }
  const current = alignmentAt(spot, north, start, f)
  assert.deepEqual([current.sun.delta, current.sun.side], [-1, '左侧'])
  assert.deepEqual([current.moon.delta, current.moon.side], [1, '右侧'])
  const middle = alignmentAt(spot, north, start + 30 * minute, f)
  assert.equal(middle.sun.side, '同向')
  assert.equal(middle.moon.side, '同向')
  assert.equal(middle.sun.terrainStatus, 'unknown')
  assert.equal(middle.moon.terrainStatus, null)
  const reverse = alignmentAt(spot, south, start + 30 * minute, f)
  assert.equal(reverse.sun.side, '背向')
  assert.equal(reverse.moon.aligned, false)
})

test('可选椭球方位覆盖默认球面结果，0° 也生效', () => {
  const f = { sunTrack: solar([[359, 14], [0, 12], [1, 10]]) }
  assert.deepEqual(alignmentWindows(spot, south, start, f), [])
  assert.equal(alignmentAt(spot, south, start, f, 0).bearing, 0)
  assert.equal(alignmentAt(spot, north, start, f, 358.25).sun.delta, 0.75)
  assert.equal(alignmentAt(spot, south, start, f, null).bearing, 180)
  assert.equal(alignmentAt(spot, south, start, f, NaN).bearing, 180)
  assert.equal(alignmentWindows(spot, south, start, f, 0)[0].ms, start + minute)
})

test('优先按分钟轨迹，±2° 边界计入，地形遮日与未遮日各有最佳时刻', () => {
  const f = {
    hours: hourly([[180, 12, 0, -5], [180, 12, 0, -5]]), terrain,
    sunTrack: solar([[357.999, 10], [358, 9], [359, 9.72], [0, 9.73], [1, 9.74], [2, 11], [2.001, 12]]),
  }
  const windows = alignmentWindows(spot, north, start, f)
  assert.deepEqual(windows.map(w => [w.body, w.terrainStatus, w.delta,
    (w.start - start) / minute, (w.end - start) / minute, (w.ms - start) / minute]), [
    ['sun', 'blocked', 0, 1, 3, 3],
    ['sun', 'visible', 1, 4, 5, 4],
  ])
  for (const { start: left, end: right, ...point } of windows) {
    assert.ok(left <= point.ms && point.ms <= right)
    assert.deepEqual(point, alignmentAt(spot, north, point.ms, f).sun)
  }
})

test('太阳中心落到地平线及以下不提供窗口，月球跨北走短弧且不推断地形遮挡', () => {
  const f = { terrain, hours: hourly([[359, 0, 356, 5], [1, -12, 4, 7]]) }
  const current = alignmentAt(spot, north, start, f)
  assert.equal(current.sun.aboveHorizon, false)
  assert.equal(current.sun.aligned, false)
  const windows = alignmentWindows(spot, north, start, f)
  assert.equal(windows.length, 1)
  const [moon] = windows
  assert.equal(moon.body, 'moon')
  assert.equal(moon.terrainStatus, null)
  assert.equal(moon.elevation, 6)
  assert.equal(moon.ms, start + 30 * minute)
  assert.equal(moon.start, start + 15 * minute)
  assert.equal(moon.end, start + 45 * minute)
})

test('低于地平线或方位缺测会分开窗口，角差相同时选较早的分钟', () => {
  const f = { sunTrack: solar([[0, 2], [0, 0], [359, 3], [1, 4], [NaN, 4], [1, 4]]) }
  assert.deepEqual(alignmentWindows(spot, north, start, f).map(w => (w.ms - start) / minute), [0, 2, 5])
})

test('48 小时末端可选，首分钟向上取整，2099 年的时间轴不会越界', () => {
  const from = start + 59 * minute
  const f = { sunTrack: solar(Array(49 * 60).fill([0, 12])) }
  const [window] = alignmentWindows(spot, north, from, f)
  assert.equal(window.start, from)
  assert.equal(window.end, from + 48 * hour)
  assert.equal(alignmentWindows(spot, north, from + 1, f)[0].start, from + minute)
  const last = Date.parse('2099-12-31T23:59:00+08:00')
  const final = { sunTrack: solar([[2, 5], [1, 5], [0, 5]], last - minute) }
  const [clipped] = alignmentWindows(spot, north, last - minute, final)
  assert.equal(clipped.ms, last)
  assert.equal(clipped.end, last)
  assert.deepEqual(alignmentWindows(spot, north, last + minute, final), [])
})

test('48 小时太阳分钟轨迹与 61 小时月球数据按时间排序，无需逐秒搜索', t => {
  const f = {
    terrain,
    sunTrack: solar(Array.from({ length: 49 * 60 }, (_, i) => [(180 + i / 4) % 360, 25])),
    hours: hourly(Array.from({ length: 61 }, (_, i) => [0, -10, (90 + 15 * i) % 360, 5])),
  }
  const elapsed = []
  for (let i = 0; i < 5; i++) {
    const before = performance.now()
    const windows = alignmentWindows(spot, north, start, f)
    elapsed.push(performance.now() - before)
    assert.deepEqual(windows.map(w => [w.body, (w.ms - start) / hour]),
      [['sun', 12], ['moon', 18], ['sun', 36], ['moon', 42]])
  }
  const median = elapsed.sort((a, b) => a - b)[2]
  t.diagnostic('完整 48 小时扫描中位耗时 ' + median.toFixed(2) + ' ms')
  assert.ok(median < 200)
})
