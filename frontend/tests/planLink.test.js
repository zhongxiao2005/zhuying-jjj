import assert from 'node:assert/strict'
import test from 'node:test'
import { datePlan, day, hour, minute, parseBeijingMinute, windows } from '../src/time.js'
import { planURL, readPlan, timelineEnd, writePlan } from '../src/planLink.js'

const base = 'http://127.0.0.1:5173/'
const instant = Date.parse('2028-02-29T22:34:19+08:00')

test('北京时间日期选择保留分钟，以零点起算当天和次日', () => {
  const result = datePlan('2028-02-29', instant)
  assert.equal(result.ms, instant - 19_000)
  assert.equal(result.start, Date.parse('2028-02-28T16:00:00Z'))
  assert.equal(result.start + 48 * hour, Date.parse('2028-03-02T00:00:00+08:00'))
  assert.equal(windows({ lng: 116.4, lat: 39.9 }, result.start).night, result.start + 2 * hour)
  assert.equal(datePlan('2027-02-29', instant), null)
  assert.equal(timelineEnd(result.start), result.start + 2 * day)
  assert.equal(parseBeijingMinute('1901-01-01T00:00'), Date.parse('1900-12-31T16:00:00Z'))
})

test('分享链接只保留合法机位、精确到分钟的北京时间和地图模式', () => {
  const plan = { id: 28, ms: instant, is3D: false }
  const link = planURL(plan, base + '?lng=115&lat=40#user-photo')
  assert.equal(link, base + '?spot=28&at=2028-02-29T22:34&mode=2d')
  assert.deepEqual(readPlan(link), { ...plan, start: instant - 19_000, ms: instant - 19_000 })
  assert.equal(planURL({ id: -1, ms: null }, link), base + '?mode=3d')
  assert.deepEqual(readPlan(base), { id: null, ms: null, start: null, is3D: true })
  const epoch = parseBeijingMinute('1970-01-01T08:00')
  assert.equal(readPlan(planURL({ ms: epoch }, base)).ms, 0)
})

test('非法日期、重复参数和越界机位均回到安全默认值', () => {
  const none = { id: null, ms: null, start: null, is3D: true }
  for (const query of [
    'at=1900-12-31T23:59&spot=-4&mode=1',
    'at=2100-01-01T00:00&spot=2147483648',
    'at=2027-02-29T06:00&spot=3.1',
    'at=2028-02-28T24:00&spot=0',
    'at=2028-02-28T23:60&spot=1e1',
    'at=2028-02-28T23:00&at=0&spot=1&spot=2&mode=2d&mode=3d',
    'at=%3Cscript%3E&spot=%3Cfoo%3E',
    'start=2028-02-29T22:34',
    'start=2028-02-29T22:34&at=invalid',
  ]) assert.deepEqual(readPlan(base + '?' + query), none)
})

test('跨日计划保留原起点，刷新到 48 小时末端仍使用同一段预报', () => {
  const start = parseBeijingMinute('2028-02-28T22:34')
  for (const offset of [0, minute, 24 * hour, 48 * hour]) {
    const plan = { id: 28, start, ms: start + offset, is3D: false }
    const link = planURL(plan, base + '?start=1901-01-01T00:00&lng=111#private')
    assert.equal(new URL(link).searchParams.get('start'), offset ? '2028-02-28T22:34' : null)
    assert.deepEqual(readPlan(link), plan)
    assert.equal(planURL(readPlan(link), base), link)
    assert.equal(timelineEnd(readPlan(link).start), start + 48 * hour)
  }
  assert.equal(planURL({ start, ms: start + 59000 }, base), base + '?at=2028-02-28T22:34&mode=3d')
  assert.equal(readPlan(planURL({ start: 0, ms: hour }, base)).start, 0)
})

test('非法、重复、晚于选时或超过 48 小时的起点只回退到选中时刻', () => {
  const ms = parseBeijingMinute('2028-03-01T22:34')
  for (const start of ['2028-02-28T22:33', '2028-03-01T22:35', '2028-02-30T22:34', '2028-03-01T24:00',
    '1900-12-31T23:59', '2100-01-01T00:00', '2028-02-29T22:34&start=2028-02-29T22:34', '']) {
    assert.deepEqual(readPlan(base + '?at=2028-03-01T22:34&start=' + start), { id: null, ms, start: ms, is3D: true })
  }
  for (const start of [ms - 48 * hour - minute, ms + minute, NaN, '2028-02-29T22:34']) {
    assert.equal(planURL({ start, ms }, base), base + '?at=2028-03-01T22:34&mode=3d')
  }
  assert.equal(planURL({ start: ms, ms: null }, base), base + '?mode=3d')
})

test('日期上下限可恢复，最后两天的滑轨不超过北京时间 2099 年末', () => {
  const last = parseBeijingMinute('2099-12-31T23:59')
  for (const date of ['1901-01-01', '2099-12-29', '2099-12-30', '2099-12-31']) {
    const { start, ms } = datePlan(date, instant)
    const end = timelineEnd(start)
    assert.equal(end, date >= '2099-12-30' ? last : start + 2 * day)
    for (const at of [start, ms, end]) {
      const plan = { id: null, start, ms: at, is3D: true }
      assert.deepEqual(readPlan(planURL(plan, base)), plan)
    }
  }
  assert.equal(timelineEnd(last), last)
  assert.equal(planURL({ start: last, ms: last + minute }, base), base + '?mode=3d')
  const early = parseBeijingMinute('1901-01-01T00:00')
  assert.equal(planURL({ start: early - minute, ms: early }, base), base + '?at=1901-01-01T00:00&mode=3d')
})

test('拖动期间限制写入频率，复制可立即取得最终分钟，保留历史状态', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: instant })
  const location = { href: base }
  const state = { marker: 'page' }
  const history = { state, replaceState: t.mock.fn((data, title, url) => {
    assert.equal(data, state)
    location.href = url
  }) }
  Object.assign(globalThis, { history, location })
  t.after(() => {
    delete globalThis.location
    delete globalThis.history
  })
  const plan = { id: 1, start: instant, ms: instant, is3D: true }
  writePlan(plan)
  let final
  for (let i = 1; i <= 25; i++) final = writePlan({ ...plan, ms: instant + i * minute })
  assert.equal(history.replaceState.mock.callCount(), 1)
  assert.equal(readPlan(final).ms, instant + 25 * minute - 19_000)
  assert.equal(readPlan(final).start, instant - 19_000)
  t.mock.timers.tick(500)
  assert.equal(history.replaceState.mock.callCount(), 2)
  assert.equal(location.href, final)
  writePlan({ ...plan, ms: instant + 25 * minute })
  t.mock.timers.tick(500)
  assert.equal(history.replaceState.mock.callCount(), 2)
})
