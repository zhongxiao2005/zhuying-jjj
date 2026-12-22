import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { saveSpot } from '../src/api.js'
import { isFresh, parseForecast, useForecasts, useRanking, weatherAt } from '../src/forecast.js'
import { directionAt, sunlight } from '../src/solar.js'
import { bestWindow, clock, currentMinute, hour, minute, sunAt } from '../src/time.js'

const spot = { name: '测试机位', region: '北京', lng: 116.4, lat: 39.9, elevation: 20, bortle: 8, themes: ['蓝调'] }
const start = Date.parse('2026-12-21T23:00:00+08:00')
const rows = Array.from({ length: 61 }, (_, i) => ({
  time: new Date(start + i * hour).toISOString(), score: i, score_day: i, score_night: 10,
  moon_illumination: 0.42, cloud_cover: 12, sun_azimuth: i ? 2 : 358, sun_elevation: i,
}))
const forecast = parseForecast({
  source: 'cache', hourly: rows.slice(0, 48), outlook: rows.slice(48),
  days: [{ date: '2026-12-22', sun: {
    sunrise: '2026-12-22T07:30:05+08:00', sunset: '2026-12-22T16:58:59+08:00',
    golden_hour_morning: ['07:30', '08:02'], blue_hour_evening: ['17:21', '17:33'],
  } }],
})

test('预报保留本批分析的站位来源、高差和核对提示', () => {
  const station = {basis:'dem', elevation_m:1161.4, delta_m:-1141.6, needs_check:true}
  const result = parseForecast({source:'cache', hourly:rows, station, days:[]})
  assert.deepEqual(result.station,station)
})
test('48 小时时间轴末端仍有完整的 12 小时预报，不混入模拟值', () => {
  for (let i = 0; i <= 60; i++) {
    const weather = weatherAt(spot, start + i * hour + 59 * minute, forecast)
    assert.equal(weather.source, 'cache')
    assert.equal(weather.score, i)
    assert.equal(weather.moon, 42)
  }
  assert.equal(weatherAt(spot, start - hour, forecast).source, 'sample')
  assert.equal(weatherAt(spot, start).source, 'sample')
})

test('跨北京时间零点按次日取值，跨正北的太阳方位走短弧', () => {
  const sun = sunAt(spot, start + hour, forecast)
  assert.equal(clock(sun.sunrise), '07:30')
  assert.equal(clock(sun.morning), '07:46')
  assert.equal(clock(sun.evening), '17:27')
  assert.deepEqual(sunlight(spot, start + hour / 2, forecast), { sunAz: 0, sunAlt: 0.5 })
})

test('新增机位仅发送约定字段，服务拒绝时保留错误信息', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/spots')
    assert.equal(options.method, 'POST')
    const { bortle, ...fields } = spot
    assert.deepEqual(JSON.parse(options.body), { ...fields, bortle_level: bortle })
    return Response.json({ detail: '坐标超出京津冀地图范围' }, { status: 422 })
  })
  await assert.rejects(saveSpot({ ...spot, id: -1, file: '本地实拍', panorama: '本地全景' }), /坐标超出/)
})

function payload(source = 'cache') {
  return {
    source, hourly: rows.slice(0, 48), outlook: rows.slice(48), days: [],
    weather_meta: { fetched_at: new Date(start).toISOString(), expires_at: new Date(start + hour).toISOString() },
  }
}

test('预报有效期沿用服务端原始时刻，旧缓存不会被续期为新预报', () => {
  const data = payload()
  assert.equal(parseForecast(data, start + 59 * minute).refreshAt, start + hour)
  assert.equal(parseForecast(data, start + hour).source, 'stale')
  assert.equal(parseForecast(data, start + hour).refreshAt, start + hour + minute)
  delete data.weather_meta.expires_at
  assert.equal(parseForecast(data, start + 59 * minute).refreshAt, start + hour)
  data.is_fallback = true
  data.source = 'sample'
  data.weather_meta = {}
  assert.equal(parseForecast(data, start).refreshAt, start + minute)
})

test('天气可选项缺测与真实零值有区别，日月方位跨正北不绕圈', () => {
  const data = payload()
  data.hourly[0] = { ...rows[0], precipitation_probability: 0, relative_humidity: 56, precipitation: 0,
    wind_gusts: null, wind_speed: 0, temperature: 0, moon_azimuth: 1, moon_elevation: 1, rating: '良好' }
  data.hourly[1] = { ...rows[1], moon_azimuth: 359, moon_elevation: -1 }
  const parsed = parseForecast(data, start)
  const weather = weatherAt(spot, start, parsed)
  assert.equal(weather.rainChance, 0)
  assert.equal(weather.humidity, 56)
  assert.equal(weather.gusts, null)
  assert.equal(weather.wind, 0)
  assert.equal(weather.temperature, 0)
  assert.equal(weather.rating, '良好')
  assert.deepEqual(directionAt('moon', start + hour / 2, parsed), { azimuth: 0, elevation: 0 })
  assert.equal(directionAt('moon', start + hour, parsed), null)
})

test('推荐窗口跨日时标明日期并跳到有效整分钟，过去窗口不展示', () => {
  const period = { start: '2026-12-21T23:20:35+08:00', end: '2026-12-22T00:20:00+08:00', score: 85 }
  const best = bestWindow(period, start + 55 * minute)
  assert.equal(best.left, start + 55 * minute)
  assert.equal(best.label, '12月21日 23:55–12月22日 00:20')
  assert.equal(clock(best.target), '00:07')
  assert.equal(bestWindow(period, start + 81 * minute), null)
  assert.equal(bestWindow(period, start).left, start + 21 * minute)
})

// 延迟返回旧响应，模拟切换机位或单次查询期间网络返回顺序颠倒。
function pendingForecast(t, id) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start + 34_000 })
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => {
    requests.push({ url, signal: options.signal, body: options.body && JSON.parse(options.body),
      respond: data => resolve(Response.json(data)), fail: () => resolve(new Response(null,{status:503})) })
  }))
  const ids = ref([id])
  const anchor = ref(currentMinute())
  const selected = ref(new Map([[id, { ...spot, id, is_custom: id >= 1000 }], [2, { ...spot, id: 2 }]]))
  const scope = effectScope()
  const result = scope.run(() => useForecasts(ids, anchor, selected))
  t.after(() => scope.stop())
  return { ...result, anchor, ids, requests }
}

test('时间轴锚点按分钟更新，切换机位取消悬挂请求，迟到回包不覆盖当前时段', async t => {
  const { requests, anchor, ids, forecasts } = pendingForecast(t, 1)
  assert.equal(anchor.value, start)
  anchor.value += 5 * minute
  await nextTick()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(new URL(requests[1].url, 'http://localhost').searchParams.get('at'), '2026-12-21T23:05:00+08:00')
  requests[1].respond(payload('open-meteo'))
  await new Promise(setImmediate)
  requests[0].respond(payload())
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).source, 'open-meteo')
  anchor.value += minute
  await nextTick()
  assert.equal(forecasts.get(1).source, 'open-meteo')
  assert.equal(requests.length, 2)
  ids.value = [2]
  await nextTick()
  assert.equal(forecasts.get(1).source, 'open-meteo')
  anchor.value += hour
  await nextTick()
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(new URL(requests[3].url, 'http://localhost').searchParams.get('at'), '2026-12-22T00:06:00+08:00')
})

test('临时点只按用户单次授权在线查询，换小时不会复用授权', async t => {
  const { requests, anchor, queryOnce, forecasts } = pendingForecast(t, -1)
  assert.equal(requests[0].url, '/api/spots/preview')
  assert.equal(requests[0].body.online, false)
  const query = queryOnce({ ...spot, id: -1, file: '私有照片' })
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].body.online, true)
  assert.equal('name' in requests[1].body || 'file' in requests[1].body, false)
  requests[1].respond(payload('open-meteo'))
  await query
  assert.equal(forecasts.get(-1).oneOff, true)
  anchor.value += minute
  await nextTick()
  assert.equal(requests.length, 2)
  anchor.value += hour
  await nextTick()
  assert.equal(requests[2].body.online, false)
})

test('同一编号编辑后取消旧预报并重新查询，删除后不再加载', async t => {
  const { requests, ids, invalidate, forecasts } = pendingForecast(t, 1)
  invalidate(1)
  assert.equal(requests[0].signal.aborted, true)
  await nextTick()
  assert.equal(requests.length, 2)
  invalidate(1)
  ids.value = []
  await nextTick()
  assert.equal(requests.length, 2)
  assert.equal(forecasts.has(1), false)
})

test('跨整点断线保留能覆盖整段滑轨的有效预报，但丢弃老窗口和已超出范围的天气', async t => {
  const { requests, anchor, forecasts } = pendingForecast(t, 1)
  const best = {start:new Date(start).toISOString(), end:new Date(start+2*hour).toISOString(), score:90}
  requests[0].respond({ ...payload(), best_window:best, trip_windows:{sunrise:best} })
  await new Promise(setImmediate)
  assert.deepEqual(forecasts.get(1).trips.sunrise,best)
  anchor.value += hour
  await nextTick()
  assert.equal(forecasts.get(1).trips,null)
  requests[1].fail()
  await new Promise(setImmediate)
  const current = forecasts.get(1)
  assert.equal(current.best, null)
  assert.equal(current.trips, null)
  assert.equal(current.source, 'cache')
  assert.match(current.notice,/连接失败/)
  assert.equal(weatherAt(spot,anchor.value,current).score,1)
  anchor.value += 48 * hour
  await nextTick()
  requests[2].fail()
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).source,'offline')
})

test('只有有效期内的非降级预报可推荐，刚过期的返回值不保留推荐', () => {
  const data = { ...payload(), best_window: { score: 90 }, trip_windows: { sunrise: { score: 90 } } }
  const forecast = parseForecast(data, start)
  assert.ok(isFresh(forecast, start + hour - 1))
  assert.ok(!isFresh(forecast, start + hour))
  assert.ok(!isFresh({ ...forecast, fallback:true }, start))
  assert.ok(isFresh({ source:'open-meteo' }))
  for (const source of ['offline','loading','sample','stale',undefined]) assert.ok(!isFresh({ source }))
  for (const source of ['cache','stale']) {
    const old = parseForecast({ ...data, source }, start + hour)
    assert.equal(old.source,'stale')
    assert.equal(old.best,null)
    assert.equal(old.trips,null)
    assert.equal(old.hours.size,61)
  }
})

test('榜单复核复用同一分钟的有效预报，跨分钟重取窗口，失败后可再查', async t => {
  const {requests, anchor, forecasts, forceRefresh} = pendingForecast(t,1)
  const slot = {start:new Date(start+8*hour).toISOString(),end:new Date(start+9*hour).toISOString()}
  const data = {...payload(),trip_windows:{sunrise:slot}}
  requests[0].respond(data)
  await new Promise(setImmediate)
  await forceRefresh(1)
  anchor.value += minute
  await nextTick()
  assert.equal(requests.length,1)
  const refreshing = forceRefresh(1)
  forceRefresh(1)
  assert.equal(requests.length,2)
  assert.equal(new URL(requests[1].url,'http://localhost').searchParams.get('at'),'2026-12-21T23:01:00+08:00')
  assert.equal(forecasts.get(1).trips,null)
  requests[1].fail()
  await refreshing
  assert.equal(forecasts.get(1).trips,null)
  const retry = forceRefresh(1)
  requests[2].respond(data)
  await retry
  assert.deepEqual(forecasts.get(1).trips.sunrise,slot)
  await forceRefresh(1)
  assert.equal(requests.length,3)
})

test('榜单可复核原本不能重试的示例，中途改起点会替换复核请求', async t => {
  const {requests, anchor, forecasts, forceRefresh} = pendingForecast(t,1)
  requests[0].respond({...payload('sample'),weather_meta:{retryable:false}})
  await new Promise(setImmediate)
  const query = forceRefresh(1)
  assert.equal(requests.length,2)
  requests[1].respond(payload())
  await query
  assert.ok(isFresh(forecasts.get(1)))
  anchor.value += minute
  await nextTick()
  const old = forceRefresh(1)
  anchor.value += minute
  await nextTick()
  assert.ok(requests[2].signal.aborted)
  assert.equal(requests.length,4)
  requests[3].respond(payload('open-meteo'))
  await new Promise(setImmediate)
  requests[2].respond(payload())
  await old
  assert.equal(forecasts.get(1).source,'open-meteo')
  assert.equal(forecasts.get(1).anchor,anchor.value)
  assert.ok(!forecasts.get(1).reloading)
})

test('刷新悬挂时仍准时降级并保留逐小时和天文数据，迟到的旧预报不能恢复推荐', async t => {
  const {requests, anchor, forecasts, forceRefresh} = pendingForecast(t,1)
  const data = {...payload(), days:[{date:'2026-12-21',sun:{}}], trip_windows:{sunrise:{score:98}}}
  data.weather_meta.expires_at = new Date(Date.now()+350).toISOString()
  requests[0].respond(data)
  await new Promise(setImmediate)
  anchor.value += minute
  await nextTick()
  const refreshing = forceRefresh(1)
  t.mock.timers.tick(349)
  assert.ok(isFresh(forecasts.get(1)))
  t.mock.timers.tick(1)
  const stale = forecasts.get(1)
  assert.equal(stale.source,'stale')
  assert.equal(stale.fallback,true)
  assert.equal(stale.trips,null)
  assert.equal(stale.hours.size,61)
  assert.ok(stale.days.has('2026-12-21'))
  assert.equal(weatherAt(spot,anchor.value,stale).source,'stale')
  assert.equal(requests.length,2)
  requests[1].respond(data)
  await refreshing
  assert.equal(forecasts.get(1).source,'stale')
  assert.equal(forecasts.get(1).trips,null)
})

test('自建点单次授权到期保留过期记录，不因榜单或重试自动续查', async t => {
  const {requests, queryOnce, forecasts, forceRefresh} = pendingForecast(t,1001)
  const query = queryOnce({id:1001})
  requests[1].respond(payload('open-meteo'))
  await query
  assert.equal(requests[1].body.online,true)
  t.mock.timers.tick(hour)
  assert.equal(forecasts.get(1001).source,'stale')
  await forceRefresh(1001)
  t.mock.timers.tick(2*minute)
  assert.equal(requests.length,2)
})

function visibilityControl(t) {
  const document = new EventTarget()
  globalThis.document = document
  t.after(() => { delete globalThis.document })
  return hidden => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
}

test('详情在后台仍标记到期，回前台才重新加载', async t => {
  const hide = visibilityControl(t)
  const {requests, forecasts} = pendingForecast(t,1)
  requests[0].respond(payload())
  await new Promise(setImmediate)
  hide(true)
  t.mock.timers.tick(hour)
  assert.equal(forecasts.get(1).source,'stale')
  assert.equal(requests.length,1)
  hide(false)
  assert.equal(requests.length,2)
  assert.equal(forecasts.get(1).source,'stale')
  requests[1].fail()
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).source,'stale')
})

test('榜单到期立即撤下，重试退避期间不显示旧分，过期回包也不能上榜', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start})
  const expires_at = new Date(start+500).toISOString()
  const fetch = t.mock.method(globalThis,'fetch',async () => Response.json({items:[
    {id:1,expires_at}, {id:2,expires_at:new Date(start-1).toISOString()}, {id:3},
  ]}))
  const scope = effectScope()
  t.after(() => scope.stop())
  const {report,rankStatus} = scope.run(() => useRanking(ref(true),ref(start),ref(false)))
  await new Promise(setImmediate)
  t.mock.timers.tick(499)
  assert.deepEqual(report.value.items.map(row=>row.id),[1])
  t.mock.timers.tick(1)
  assert.equal(report.value,null)
  assert.match(rankStatus.value,/过期/)
  t.mock.timers.tick(4499)
  await nextTick()
  assert.equal(fetch.mock.callCount(),1)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.equal(fetch.mock.callCount(),2)
  assert.deepEqual(report.value.items,[])
  assert.match(rankStatus.value,/暂无完整有效预报/)
})

test('收起筛选和切到后台取消榜单请求，普通分数复用整点，出行榜按分钟重新取报', async t => {
  const hide = visibilityControl(t)
  const requests = []
  t.mock.method(globalThis,'fetch',(url,{signal})=>new Promise(resolve=>{
    requests.push({signal, at:Date.parse(new URL(url,'http://localhost').searchParams.get('at')),resolve})
  }))
  const open = ref(false), anchor = ref(start), trip = ref(false)
  const scope = effectScope()
  t.after(() => scope.stop())
  const {report} = scope.run(() => useRanking(open,anchor,trip))
  assert.equal(requests.length,0)
  open.value = true
  await nextTick()
  assert.equal(requests[0].at,start)
  anchor.value += minute
  await nextTick()
  assert.equal(requests.length,1)
  trip.value = true
  await nextTick()
  assert.ok(requests[0].signal.aborted)
  assert.equal(requests[1].at,anchor.value)
  open.value = false
  await nextTick()
  assert.ok(requests[1].signal.aborted)
  requests[1].resolve(Response.json({items:[{id:1,expires_at:new Date(Date.now()+hour).toISOString()}]}))
  await new Promise(setImmediate)
  assert.equal(report.value,null)
  anchor.value += hour
  await nextTick()
  assert.equal(requests.length,2)
  open.value = true
  await nextTick()
  hide(true)
  await nextTick()
  assert.ok(requests[2].signal.aborted)
  anchor.value += minute
  await nextTick()
  assert.equal(requests.length,3)
  hide(false)
  await nextTick()
  assert.equal(requests[3].at,anchor.value)
  anchor.value += minute
  await nextTick()
  assert.equal(requests[4].at,anchor.value)
  scope.stop()
  assert.ok(requests[4].signal.aborted)
})

test('再次手动查询失败不会覆盖有效预报，离开私有机位后释放记录', async t => {
  const {requests, forecasts, ids, queryOnce} = pendingForecast(t,-1)
  const one = queryOnce({ id:-1 })
  requests[1].respond(payload('open-meteo'))
  await one
  const two = queryOnce({ id:-1 })
  requests[2].fail()
  await two
  assert.equal(forecasts.get(-1).source,'open-meteo')
  assert.equal(forecasts.get(-1).reloading,false)
  ids.value = [2]
  await nextTick()
  assert.ok(!forecasts.has(-1))
})

test('推荐时段结束后重新计算，固定示例不会每分钟轮询', async t => {
  const { requests, anchor, forecasts } = pendingForecast(t,1)
  requests[0].respond({ ...payload(), best_window: { end:new Date(start + 7*minute).toISOString() } })
  await new Promise(setImmediate)
  anchor.value += 6*minute
  await nextTick()
  assert.equal(requests.length,1)
  anchor.value += minute
  await nextTick()
  assert.equal(requests.length,2)
  requests[1].respond(payload('cache'))
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).source,'cache')
  assert.equal(parseForecast({...payload('sample'), weather_meta:{retryable:false}}).refreshAt,Infinity)
})

test('历史夏令时裸时分窗口与日出落统一显示为北京时间东八区', () => {
  const data = payload()
  data.days = [{ date:'1988-06-01', sun:{
    sunrise:'1988-06-01T05:44:00+09:00', sunset:'1988-06-01T20:30:00+09:00',
    golden_hour_morning:['05:44','06:24'], blue_hour_evening:['20:50','21:00'],
  } }]
  const parsed = parseForecast(data)
  const sun = sunAt(spot, Date.parse('1988-06-01T00:00:00+08:00'), parsed)
  assert.equal(clock(sun.sunrise), '04:44')
  assert.equal(clock(sun.morning), '05:04')
  assert.equal(clock(sun.evening), '19:55')
})

test('单次授权防连点，查询失败仍保留私有机位的天文和地形，不自动重试', async t => {
  const {requests,forecasts,queryOnce,forceRefresh} = pendingForecast(t,-1)
  const terrain = {dem_elevation:55}
  requests[0].respond({...payload('sample'),terrain,weather_meta:{retryable:false}})
  await new Promise(setImmediate)
  const current = forecasts.get(-1)
  const query = queryOnce({id:-1})
  await queryOnce({id:-1})
  assert.equal(requests.length,2)
  assert.equal(forecasts.get(-1).reloading,true)
  assert.deepEqual(forecasts.get(-1).terrain,terrain)
  requests[1].fail()
  await query
  assert.equal(forecasts.get(-1).hours,current.hours)
  assert.equal(forecasts.get(-1).source,'sample')
  assert.equal(forecasts.get(-1).reloading,false)
  assert.match(forecasts.get(-1).notice,/失败/)
  t.mock.timers.tick(2 * hour)
  await forceRefresh(-1)
  assert.equal(requests.length,2)
})

test('过期后气象服务降级保留上次实值，手动重试恢复，不拿样例替换缓存', async t => {
  const {requests,forecasts,forceRefresh} = pendingForecast(t,1)
  const first = payload()
  first.weather_meta.expires_at = new Date(start+35_000).toISOString()
  requests[0].respond(first)
  await new Promise(setImmediate)
  const cache = forecasts.get(1)
  t.mock.timers.tick(1000)
  assert.equal(requests.length,2)
  requests[1].respond({...payload('sample'),weather_meta:{}})
  await new Promise(setImmediate)
  const stale = forecasts.get(1)
  assert.equal(stale.hours,cache.hours)
  assert.equal(stale.source,'stale')
  assert.equal(stale.best,null)
  assert.equal(stale.reloading,false)
  const requery = forceRefresh(1)
  assert.equal(requests.length,3)
  requests[2].respond(payload('open-meteo'))
  await requery
  assert.ok(isFresh(forecasts.get(1)))
  assert.equal(forecasts.get(1).notice,undefined)
})

test('未来窗口进入预报范围时重查，超长日期不触发毫秒级定时器溢出', async t => {
  const {requests,forecasts} = pendingForecast(t,1)
  const date = start + 40*24*hour
  requests[0].respond({...payload('sample'),weather_meta:{retryable:false,retry_at:new Date(date).toISOString()}})
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).refreshAt,date)
  t.mock.timers.tick(date-Date.now()-1)
  assert.equal(requests.length,1)
  t.mock.timers.tick(1)
  assert.equal(requests.length,2)
  requests[1].respond({...payload('sample'),weather_meta:{retryable:false}})
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1).refreshAt,Infinity)
})

test('私有在线查询时本机也断开，重试只走本地天文预览', async t => {
  const {requests,forecasts,queryOnce} = pendingForecast(t,1001)
  const query = queryOnce({id:1001})
  assert.equal(requests[1].body.online,true)
  requests[1].fail()
  await query
  assert.equal(forecasts.get(1001).source,'offline')
  t.mock.timers.tick(minute)
  assert.equal(requests.length,3)
  assert.equal(requests[2].url,'/api/spots/preview')
  assert.equal(requests[2].body.online,false)
  requests[2].fail()
  await new Promise(setImmediate)
  t.mock.timers.tick(minute)
  assert.equal(requests[3].body.online,false)
  requests[3].respond({...payload('sample'),weather_meta:{retryable:false},terrain:{dem_elevation:112}})
  await new Promise(setImmediate)
  assert.equal(forecasts.get(1001).terrain.dem_elevation,112)
  t.mock.timers.tick(2*minute)
  assert.equal(requests.length,4)
})

test('编辑后转到后台不发起新请求，回到前台才读取', async t => {
  const hide = visibilityControl(t)
  const {requests,invalidate} = pendingForecast(t,1001)
  invalidate(1001)
  hide(true)
  await nextTick()
  assert.equal(requests.length,1)
  assert.ok(requests[0].signal.aborted)
  hide(false)
  assert.equal(requests.length,2)
})

test('榜单在预报开始覆盖时自动重试，不在等待日期内空转', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start})
  const retry_at = new Date(start+hour).toISOString()
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(
    Date.now() < start+hour ? {items:[],retry_at}
      : {items:[{id:1,expires_at:new Date(start+2*hour).toISOString()}]}))
  const scope = effectScope()
  t.after(()=>scope.stop())
  const {rankStatus,report} = scope.run(()=>useRanking(ref(true),ref(start+3*24*hour),ref(true)))
  await new Promise(setImmediate)
  assert.match(rankStatus.value,/2026-12-22/)
  t.mock.timers.tick(hour-1)
  assert.equal(fetch.mock.callCount(),1)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.equal(fetch.mock.callCount(),2)
  assert.equal(report.value.items[0].id,1)
})
