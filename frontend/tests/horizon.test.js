import assert from 'node:assert/strict'
import test from 'node:test'
import { moonTerrainAt, terrainAt, terrainEvents } from '../src/horizon.js'
import { hour, minute } from '../src/time.js'

const start = Date.parse('2026-12-22T00:00:00+08:00')
const angles = Array(720).fill(10)
angles[719] = 12
angles[1] = 8
const terrain = { angles, step_deg: 0.5, open_horizon_deg: -0.3 }
const moon = (az, alt) => ({terrain, moonTrack:{start:new Date(start).toISOString(), scale:1000,
  step_seconds:300, points:[az*1000, alt*1000]}})

test('月心不加太阳半径，跨北插值到相应山脊，月落与山脊遮挡分开判断', () => {
  assert.deepEqual(moonTerrainAt(start,moon(359.75,10.9)), {
    moon_azimuth:359.75, moon_elevation:10.9, horizon_deg:11, status:'blocked', visible:false, blocked:true,
  })
  assert.equal(moonTerrainAt(start,moon(0.25,9)).status, 'visible')
  assert.equal(moonTerrainAt(start,moon(0,0)).status, 'on_horizon')
  const night = moonTerrainAt(start,moon(0,-0.1))
  assert.equal(night.status, 'below_horizon')
  assert.equal(night.visible, false)
  assert.equal(night.blocked, false)
})

test('仅有精细月球轨迹时才判断遮挡，越界、缺测、坏数据不借用逐小时值', () => {
  const f = moon(0,20)
  f.hours = new Map([start,start+hour].map(t => [t,{moon_azimuth:0,moon_elevation:20}]))
  for (const terrain of [null, {angles:[1,2],step_deg:0.5}, {angles:[null,2],step_deg:180}]) {
    const current = moonTerrainAt(start,{...f,terrain})
    assert.equal(current.status, 'unknown')
    assert.equal(current.horizon_deg, null)
    assert.equal(current.visible, null)
    assert.equal(current.blocked, null)
  }
  assert.equal(moonTerrainAt(start+minute,f),null)
  for (const invalid of [{points:[0,null]}, {points:[0]}, {step_seconds:60},
    {scale:0}, {fields:['elevation','azimuth']}, {start:'-'}]) {
    assert.equal(moonTerrainAt(start,{...f,moonTrack:{...f.moonTrack,...invalid}}),null)
  }
  assert.equal(moonTerrainAt(start, {...f,moonTrack:null}), null)
  assert.equal(moonTerrainAt(start),null)
})

function forecast(azimuth, elevation, next = azimuth) {
  return {
    terrain,
    hours: new Map([
      [start, { sun_azimuth: azimuth, sun_elevation: elevation }],
      [start + hour, { sun_azimuth: next, sun_elevation: elevation }],
    ]),
  }
}

test('太阳方位与地形均在正北两侧环形插值', () => {
  const f = forecast(359.5, 9.8, 0.5)
  assert.equal(terrainAt(start + 15 * minute, f).horizon_deg, 11)
  assert.equal(terrainAt(start + 45 * minute, f).horizon_deg, 9)
  assert.deepEqual(terrainAt(start + 30 * minute, f), {
    sun_azimuth: 0, sun_elevation: 9.8, horizon_deg: 10, visible: true, blocked: false, status: 'visible',
  })
})

test('太阳上缘与山脊比较，地平线下不可见与地形遮挡分开表示', () => {
  assert.equal(terrainAt(start, forecast(90, 9.74)).visible, true)
  assert.equal(terrainAt(start, forecast(90, 9.72)).blocked, true)
  const night = terrainAt(start, forecast(90, -0.6))
  assert.equal(night.visible, false)
  assert.equal(night.blocked, false)
  assert.equal(night.status, 'below_horizon')
  assert.equal(terrainAt(start, forecast(90, -0.5)).status, 'blocked')
})

test('首露跳转使用该分钟的太阳轨迹，优先于低角度的整点插值', () => {
  const f = forecast(90, 9.7)
  const [first] = terrainEvents({ first_visible: '2026-12-22T00:00:25+08:00' }, start)
  assert.equal(terrainAt(first.target, f).blocked, true)
  f.sunTrack = {
    start: new Date(start).toISOString(), step_seconds: 60, scale: 1000,
    points: [90000, 9700, 90000, 9800],
  }
  assert.equal(terrainAt(start, f).blocked, true)
  assert.equal(terrainAt(first.target, f).visible, true)
  assert.equal(terrainAt(first.target, f).sun_elevation, 9.8)
})

test('缺测只影响相邻方向，缺预报和无效地形不提供推测结果', () => {
  const f = forecast(0, 20, 0.5)
  f.terrain = { ...terrain, angles: angles.slice() }
  f.terrain.angles[1] = null
  assert.equal(terrainAt(start, f).horizon_deg, 10)
  const missing = terrainAt(start + 15 * minute, f)
  assert.equal(missing.horizon_deg, null)
  assert.equal(missing.visible, null)
  assert.equal(missing.blocked, null)
  assert.equal(missing.status, 'unknown')
  assert.equal(terrainAt(start + hour, f), null)
  assert.equal(terrainAt(start), null)
  assert.equal(terrainAt(start, { ...f, terrain: null }), null)
  assert.equal(terrainAt(start, { ...f, terrain: { ...terrain, angles: [1, 2] } }), null)
  assert.equal(terrainAt(start, { ...f, terrain: { ...terrain, open_horizon_deg: null } }), null)
})

const day = {
  first_visible: '2026-12-22T08:21:34+08:00',
  last_visible: '2026-12-22T16:08:37+08:00',
  delay_minutes: 51, advance_minutes: 45,
}

test('首露向后、末见向前取整到分钟，整点不额外偏移', () => {
  const [first, last] = terrainEvents(day, start)
  assert.equal(first.target, start + 8 * hour + 22 * minute)
  assert.equal(last.target, start + 16 * hour + 8 * minute)
  assert.equal(first.shift, '推迟约 51 分钟')
  assert.equal(last.shift, '提前约 45 分钟')
  const exact = terrainEvents({ first_visible: '2026-12-22T00:00:00+08:00', last_visible: '2026-12-24T00:00:00+08:00' }, start)
  assert.equal(exact[0].target, start)
  assert.equal(exact[1].target, start + 48 * hour)
})

test('越界、缺测和过短时段禁用跳转，历史夏令时换算为北京时间', () => {
  assert.equal(terrainEvents(day, start + 10 * hour)[0].target, null)
  assert.equal(terrainEvents(day, start - 40 * hour)[1].target, null)
  const missing = terrainEvents({ ...day, first_visible: null }, start)
  assert.equal(missing[0].target, null)
  assert.ok(missing[1].target)
  const brief = terrainEvents({ ...day, last_visible: '2026-12-22T08:21:49+08:00' }, start)
  assert.deepEqual(brief.map(e => e.target), [null, null])
  const past = Date.parse('1986-07-01T00:00:00+08:00')
  assert.equal(terrainEvents({ first_visible: '1986-07-01T05:30:00+09:00' }, past)[0].target,
    past + 4 * hour + 30 * minute)
})
