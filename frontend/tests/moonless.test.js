import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sortedSpots, tripKind, tripKinds, moonlessSlot } from '../src/catalog.js'
import { parseForecast } from '../src/forecast.js'
import { moonlessHint, moonlessWeather } from '../src/moonless.js'
import { bestWindow, minute } from '../src/time.js'

const start = Date.parse('2028-02-29T16:00:00+08:00')
const iso = offset => new Date(start + offset * minute).toISOString()
const candidate = (minutes, score = 75, at = 451) => ({
  start:iso(at), end:iso(at + minutes), midpoint:iso(at + minutes / 2),
  score, moonless_minutes:minutes, max_cloud_cover:0, max_wind_speed:0, missing_inputs:[],
})
const original = {start:iso(300), end:iso(360), score:98}
const night = slot => ({...original, moonless_windows:{30:null,60:slot,90:null}})
const item = (id, slot) => ({id, expires_at:iso(10), windows:{night:slot}})
const report = (...items) => ({start:iso(0), items})
const rank = (spots, data, duration, now = start) =>
  sortedSpots(spots, data, start, 'stars', now, start, '', duration)

test('无月时长仅作用于当晚星空，原推荐与地形可见重选保持独立', () => {
  assert.equal(tripKind('stars', false, 0), tripKinds.stars)
  assert.equal(tripKind('sunrise', false, 30), tripKinds.sunrise)
  assert.equal(tripKind('sunset', true, 90).visible, true)
  for (const duration of [30,60,90]) {
    const kind = tripKind('stars', true, duration)
    assert.equal(kind.moonless, duration)
    assert.equal(kind.theme, '星空')
    assert.equal(kind.key, 'night')
    assert.match(kind.label, new RegExp(duration + ' 分钟'))
    assert.equal(kind.visible, undefined)
  }
})

test('跨午夜窗口按整分钟起止及中点联动，云量、风速和评分为 0 仍可用', () => {
  const slot = candidate(60, 0)
  const entry = night(slot)
  const data = report(item(1, entry))
  const [row] = rank([{id:1}], data, 60)
  assert.equal(row.score, 0)
  assert.equal(row.slot, slot)
  assert.equal(row.period.label, '02月29日 23:31–03月01日 00:31')
  assert.equal(row.period.target, Date.parse('2028-03-01T00:01:00+08:00'))
  assert.equal(moonlessWeather(slot), '最高云量 0% · 最大风速 0 km/h')
  const detail = parseForecast({source:'cache', trip_windows:{night:entry}, days:[], hourly:[]}, start)
  assert.deepEqual(bestWindow(moonlessSlot(detail.trips.night, 60, start), start), row.period)
  assert.equal(rank([{id:1}], data, 0)[0].score, 98)
  assert.deepEqual(rank([{id:1}], data, 60, start + 10 * minute), [])
})

test('不完整时长、失效边界及异常风速和云量不回退普通窗口', () => {
  for (const patch of [
    {moonless_minutes:30}, {moonless_minutes:undefined}, {start:iso(451.5)}, {end:iso(510)},
    {midpoint:null}, {midpoint:iso(480)}, {score:null}, {score:101}, {score:-1},
    {max_cloud_cover:101}, {max_cloud_cover:null}, {max_wind_speed:-1}, {max_wind_speed:NaN},
    candidate(60, 80, -1), candidate(60, 80, 48 * 60 - 59),
  ]) {
    const entry = night({...candidate(60), ...patch})
    assert.equal(moonlessSlot(entry, 60, start), null)
    assert.deepEqual(rank([{id:1}], report(item(1, entry)), 60), [])
  }
  const entry = night(candidate(60))
  assert.equal(moonlessSlot(entry, 60, start + 452 * minute), null)
  assert.deepEqual(rank([{id:1}], report(item(1, entry)), 45), [])
})

test('旧接口缺字段与当晚无窗口分开提示，过期及示例预报不参与', () => {
  const old = item(1, original)
  const none = item(2, night(null))
  assert.match(moonlessHint(report(old),60), /未提供/)
  assert.match(moonlessHint(report(old, none),60), /部分机位/)
  assert.equal(moonlessHint(report(none),60), '')
  assert.equal(moonlessHint(null,60), '')
  assert.deepEqual(rank([{id:1},{id:2}], report(old, none), 60), [])
  const payload = {trip_windows:{night:night(candidate(60))}, days:[], hourly:[]}
  for (const source of ['sample','stale']) assert.equal(parseForecast({...payload,source},start).trips, null)
  assert.equal(parseForecast({...payload,source:'cache',weather_meta:{expires_at:iso(0)}},start).trips, null)
})

test('主排序按时段评分，同分才比较同月有效夜光，缺测与低样本不折算为零', () => {
  const spot = (id, radiance, nights = 8, period = '2025-10') =>
    ({id, nightlight:{radiance, nights, period, quality:nights < 3 ? 'low' : 'valid'}})
  const spots = [spot(1,0,2),spot(2,0,7,'2025-09'),spot(3,0.35),{id:4},spot(5,0),spot(6,70)]
  const data = report(...spots.map(s => item(s.id, night({
    ...candidate(60, s.id === 6 ? 81 : 80), missing_inputs:s.id === 5 ? ['wind_gusts'] : [],
  }))))
  const before = structuredClone(data)
  const rows = rank(spots, data, 60)
  assert.deepEqual(rows.map(r => r.spot.id), [6,5,3,1,2,4])
  assert.deepEqual(rows.map(r => r.nightlight.label), ['70.00','0.00','0.35','样本少','月份不同','缺测'])
  assert.equal(rows[1].gap, '阵风')
  assert.deepEqual(rank(spots, data, 0).map(r => r.spot.id), [1,2,3,4,5,6])
  assert.deepEqual(data, before)
})
