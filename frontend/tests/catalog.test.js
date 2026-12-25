import { test } from 'node:test'
import assert from 'node:assert/strict'
import { byNightlight, forecastForTheme, matches, sortedSpots, tripKind, tripKinds, visibleWindowHint } from '../src/catalog.js'
import { hour, minute } from '../src/time.js'
import { hasPanorama, moveLocalPanorama, panoramaFor, setLocalPanorama } from '../src/preview/panoramas.js'
import { reactive } from 'vue'

const spots = [
  {id: 1, name:'箭扣长城', themes:['日出', '长城'], region:'北京', target:'鹰飞倒仰', bortle:4},
  {id: 2, name:'金山岭长城', themes:['长城','星空'], region:'河北', bortle:3},
  {id: 3, name:'天坛', themes:['城市'], region:'北京', bortle:9},
]
test('海拔复核筛选仅隐藏有明确标记的机位，默认保留全部', () => {
  const filters = { text:'', region:'全部', bortle:9, themes:[] }
  const list = [{...spots[0],station:{needs_check:true}}, {...spots[1],station:{needs_check:false}}, spots[2]]
  assert.deepEqual(list.filter(s => matches(s,filters)), list)
  assert.deepEqual(list.filter(s => matches(s,{...filters,hideUncertain:true})), list.slice(1))
})
test('卫星夜光独立于天气与 Bortle，零值保留，低样本、异月和无数据不入榜', () => {
  const observed = (id,radiance,nights,quality='valid',period='2025-10') =>
    ({id,nightlight:{period,radiance,nights,quality}})
  const input = [observed(1,0.358,4),observed(2,0,6),observed(3,0.361,11),
    observed(4,0.01,2,'low'),{id:5},observed(6,null,4),observed(7,0,8,'valid','2025-09')]
  const sorted = byNightlight(input)
  assert.deepEqual(sorted.map(s=>s.spot.id),[2,3,1,4,5,6,7])
  assert.deepEqual(sorted.map(s=>s.label),['0.00','0.36','0.36','样本少','缺测','缺测','月份不同'])
  assert.equal(sorted.filter(s=>s.light!=null).length,3)
})
test('按多个关键词与题材取交集，并保留地区和暗夜条件', () => {
  const f = {region:'全部', text:'  北京   鹰飞  ', themes:['长城','日出'], bortle:4}
  assert.deepEqual(spots.filter(s => matches(s,f)), [spots[0]])
  assert.ok(!matches(spots[0],{...f, region:'河北'}))
  assert.ok(!matches(spots[0],{...f, bortle:3}))
  assert.ok(!matches(spots[1],{...f, text:''}))
})
test('排名按整点与题材读取，保留 0 分，失效或缺失的预报不排名', () => {
  const start = Date.parse('2026-12-22T00:00:00+08:00')
  const report = {start:new Date(start).toISOString(), items:[
    {id:1, day:[0,90], night:[48,57], expires_at:new Date(start+hour).toISOString()},
    {id:2, day:[10,30], night:[80,92], expires_at:new Date(start+hour).toISOString()},
    {id:3, day:[99,85], expires_at:new Date(start).toISOString()},
  ]}
  const rank = (ms,mode) => sortedSpots(spots, report, ms, mode, start).map(r=>r.score)
  assert.deepEqual(rank(start,'auto'), [80,0,null])
  assert.deepEqual(rank(start+hour,'auto'), [92,90,null])
  assert.deepEqual(rank(start+hour,'day'), [90,30,null])
  assert.deepEqual(rank(start+hour*2,'day'), [null,null,null])
})
test('日景和星空榜分别沿用相应窗口，缺少同类窗口时不借用另一种评分，自动题材不变', () => {
  const slot = (start, end, score) => ({
    start:new Date(start * hour).toISOString(), end:new Date(end * hour).toISOString(), score,
  })
  const night = slot(21,24,97), rise = slot(6,7,85), set = slot(17,18,85)
  const source = {best:night, options:{星空:night,日落:set,日出:rise}}
  assert.equal(forecastForTheme(source,'日景').theme,'日出')
  assert.equal(forecastForTheme(source,'日景').best,rise)
  assert.equal(forecastForTheme(source,'日落').best,set)
  assert.equal(forecastForTheme(source,'星空').best,night)
  assert.equal(forecastForTheme(source,''),source)
  assert.equal(source.best,night)
  assert.equal(forecastForTheme({options:{日落:set,日出:slot(6,6.5,85)}},'日景').best,set)
  const dayOnly = {best:rise, options:{日出:rise}}
  assert.equal(forecastForTheme(dayOnly,'星空').theme,'星空')
  assert.equal(forecastForTheme(dayOnly,'星空').best,null)
  assert.equal(forecastForTheme({...dayOnly,trips:{night}},'星空').best,night)
  assert.equal(forecastForTheme({best:night,options:{星空:night}},'日景').best,null)
  assert.equal(forecastForTheme(null,'日景'),null)
})
test('临时点保存和编辑保留本地全景，删除不留下空记录，不复制内置照片', () => {
  const temp = reactive({id:-1}), saved = reactive({id:1000}), edited = reactive({...saved})
  setLocalPanorama(temp,{url:'blob:test'})
  moveLocalPanorama(temp, saved)
  moveLocalPanorama(saved, edited)
  assert.equal(panoramaFor(edited).url,'blob:test')
  assert.ok(!hasPanorama(temp) && !hasPanorama(saved))
  setLocalPanorama(edited,null)
  moveLocalPanorama({id:27}, edited)
  assert.ok(!hasPanorama(edited))
})

test('按次日日出和当晚星空各自的分钟窗口排序，只跳可用时段', () => {
  const from = Date.parse('2026-12-22T13:05:00+08:00')
  const date = offset => new Date(from + offset * hour).toISOString()
  const window = score => ({start:date(18),end:date(18.5),score})
  const report = {start:date(-5/60), items:[
    {id:1, expires_at:date(1), windows:{sunrise:window(91),night:window(30)}},
    {id:2, expires_at:date(1), windows:{sunrise:window(68),night:window(82)}},
    {id:3, expires_at:date(0), windows:{sunrise:window(100)}},
  ]}
  const rank = mode => sortedSpots(spots,report,from+hour,mode,from,from)
  assert.deepEqual(rank('sunrise').map(r=>r.score), [91,68,null])
  assert.equal(rank('sunrise')[0].period.target,from+18.25*hour)
  assert.deepEqual(rank('stars').map(r=>r.score),[82,30,null])
  assert.deepEqual(rank('sunset').map(r=>r.score),[null,null,null])
})

const anchor = Date.parse('2028-02-29T15:00:00+08:00')
const time = offset => new Date(anchor + offset * minute).toISOString()
const visible = (score, start = 60, duration = 5) => ({
  start: time(start), end: time(start + duration), score, terrain_status: 'visible',
  visible_minutes: Math.ceil(duration), midpoint: time(start + Math.floor(duration / 2)),
})
const tripRow = (id, slot, key = 'sunset') => ({id, expires_at: time(10), windows:{[key]:slot}})
const reportFor = items => ({start:time(0),items})
const ranked = (report, filter, mode = 'sunset', now = anchor) =>
  sortedSpots(spots, report, anchor + 48 * hour, mode, now, anchor, filter)

test('日出日落重选带地形标志，普通榜单和星空主题不被修改', () => {
  for (const mode of ['sunrise', 'sunset']) {
    const normal = tripKinds[mode]
    assert.deepEqual(tripKind(mode, true), { ...normal, visible:true, label:normal.label + ' · 地形可见' })
    assert.equal(tripKind(mode), normal)
    assert.ok(!Object.hasOwn(normal,'visible'))
  }
  assert.equal(tripKind('stars', true), tripKinds.stars)
  assert.equal(tripKind('day', true), undefined)
})

test('重选可取原窗口之外的可见时段，中点被挡的机位也能入榜，切回后不污染原榜', () => {
  const report = reportFor([
    tripRow(1,{ ...visible(98), visible_window:null }),
    tripRow(2,{ ...visible(93), visible_window:visible(0,70) }),
    tripRow(3,{ ...visible(83), terrain_status:'blocked', visible_window:visible(78,87) }),
  ])
  const before = structuredClone(report)
  const ids = filter => ranked(report,filter).map(row=>row.spot.id)
  assert.deepEqual(ids('midpoint'), [1,2])
  assert.deepEqual(ids('visible'), [3,2])
  const [first,second] = ranked(report,'visible')
  assert.equal(first.period.target, anchor + 89 * minute)
  assert.equal(first.slot,report.items[2].windows.sunset.visible_window)
  assert.equal(first.period.score,78)
  assert.equal(second.score,0)
  assert.deepEqual(first.trip,tripKind('sunset',true))
  assert.deepEqual(ids(''), [1,2,3])
  assert.deepEqual(report,before)
  assert.deepEqual(ranked(report,'visible','sunset',anchor + 10 * minute), [])
})

test('闰日次晨可见区间按排他终点计数，单个整分钟也可以跳转', () => {
  const start = 16 * 60 + 38
  const report = reportFor([
    tripRow(1,{ ...visible(87,start),visible_window:visible(71,start,0.5) },'sunrise'),
    tripRow(2,{ ...visible(80,start),visible_window:visible(64,start,2.5) },'sunrise'),
    tripRow(3,visible(99,start),'night'),
  ])
  const [first,second] = ranked(report,'visible','sunrise')
  assert.equal(first.period.target,Date.parse('2028-03-01T07:38:00+08:00'))
  assert.equal(first.slot.visible_minutes,1)
  assert.equal(second.slot.visible_minutes,3)
  assert.equal(second.period.target,first.period.target + minute)
  assert.equal(ranked(report,'visible','stars')[0].score,99)
  assert.equal(ranked(report,'midpoint','stars')[0].score,99)
})

test('旧版榜单缺字段有提示，明确为 null 或没有日落时段时不误报版本问题', () => {
  const old = tripRow(1,visible(88))
  const none = tripRow(2,{ ...visible(78),visible_window:null })
  assert.match(visibleWindowHint(reportFor([old]),'sunset'),/版本未提供/)
  assert.match(visibleWindowHint(reportFor([old,none]),'sunset'),/部分机位/)
  assert.equal(visibleWindowHint(reportFor([none]),'sunset'),'')
  assert.equal(visibleWindowHint(reportFor([old]),'sunrise'),'')
  assert.equal(visibleWindowHint(null,'sunset'),'')
  assert.deepEqual(ranked(reportFor([old,none]),'visible'),[])
})

test('缺测、越界、遮挡或时长无效时，重选不能退回普通窗口', () => {
  for (const patch of [
    {terrain_status:'unknown'}, {terrain_status:'blocked'}, {score:null}, {score:NaN},
    {score:101}, {visible_minutes:0}, {visible_minutes:4}, {visible_minutes:6}, {visible_minutes:1.5},
    {midpoint:null}, {midpoint:time(60.5)}, {midpoint:time(61)}, {midpoint:time(65)}, {midpoint:time(59)},
    {start:'invalid'}, {end:time(60)}, visible(94,-8), visible(80,48*60),
  ]) {
    const report = reportFor([tripRow(1,{ ...visible(99),visible_window:{ ...visible(80),...patch } })])
    assert.deepEqual(ranked(report,'visible'),[])
    assert.equal(ranked(report,'midpoint')[0].score,99)
  }
})
