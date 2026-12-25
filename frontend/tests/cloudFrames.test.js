import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCloud, sampleCloud, sampleInfrared, availableVolume, volumeSelection } from '../src/cloudFrames.js'

const hour = 3600_000
const now = Date.parse('2026-12-23T18:00:00+08:00')
const run = now - 4 * hour
const previous = run - 12 * hour

test('单个立体剖面缺失时平滑经过整点，读数只取真帧，补齐后立即恢复', () => {
  const frames = [0,3,6].map(h => ({t:now+h*hour,run,width:2,height:2,bounds:[112,35,121,44]}))
  const [a,gap,b] = frames
  const read = frame => frame === gap ? null : frame
  for (const delta of [-60000,0,60000]) {
    const ms = gap.t + delta
    const pair = resolveCloud('forecast',frames,ms,now)
    const shown = availableVolume(pair,read,frames,ms,now)
    assert.equal(shown.gap,gap.t)
    assert.equal(shown.profile,delta <= 0 ? a : b)
    assert.equal(shown.mix,(ms-now)/(6*hour))
    assert.equal(availableVolume(pair,f=>f,frames,ms,now).profile,gap)
  }
  for (const other of [{...b,run:previous},{...b,width:3},{...b,t:b.t+3*hour}]) {
    const invalid = [a,gap,other]
    const pair = resolveCloud('forecast',invalid,gap.t,now)
    assert.equal(availableVolume(pair,read,invalid,gap.t,now),null)
  }
})

test('相邻立体云以时间权重连续混合，读数来自最近的原始剖面，中点取较早一帧', () => {
  const a = {t:now, run, width:2, height:2, bounds:[112,35,121,44]}
  const b = {...a,t:now + 3*hour}
  const from = {t:a.t, clear:true}, to = {t:b.t}
  const read = f => f === a ? from : to
  for (const mix of [.49,.5,.51]) {
    const selected = volumeSelection({a,b,mix},read)
    assert.deepEqual(selected,{a,b,mix,from,to,profile:mix <= .5 ? from : to})
  }
  assert.equal(volumeSelection({a,b:a,mix:0},read).profile,from)
  assert.equal(volumeSelection({a,b,mix:1},read).profile,to)
  assert.equal(volumeSelection({a,b,mix:0},f => f === b ? to : null),null)
})

test('剖面未齐时只显示可用端点，跨批、跨缺帧和格网不一致时不混合', () => {
  const a = {t:now, run, width:2, height:2, bounds:[112,35,121,44]}
  const b = {...a,t:now + 3*hour}
  const pair = {a,b,mix:.25}
  assert.deepEqual(volumeSelection(pair, f => f === b ? b : null),{a:b,b,mix:0,profile:b})
  assert.equal(volumeSelection(pair, () => null),null)
  for (const other of [{...b,run:previous},{...b,t:b.t+3*hour}]) {
    assert.equal(volumeSelection({...pair,b:other}, f => f),null)
  }
  for (const other of [{...b,width:3},{...b,bounds:[110,35,121,44]}]) {
    assert.equal(volumeSelection({...pair,b:other}, f => f).mix,0)
  }
})

test('起报更新等待新剖面时保留同一时刻的有效旧预报，过期或不完整不替代', () => {
  const a = {t:now, run, width:2, height:2, bounds:[112,35,121,44]}
  const b = {...a,t:now + 3*hour}
  const old = [a,b].map(f => ({...f,run:previous}))
  const ms = now + hour
  const pair = resolveCloud('forecast',[a,b,...old],ms,now)
  const ready = new Set(old)
  const show = (frames=old) => availableVolume(pair, f => ready.has(f) ? f : null, frames,ms,now)
  assert.equal(show().from,old[0])
  assert.equal(show([old[0]]),null)
  const expired = old.map(f => ({...f,run:now-25*hour}))
  expired.forEach(f => ready.add(f))
  assert.equal(show(expired),null)
  ready.add(a)
  assert.equal(show().to,old[1])
  ready.add(b)
  assert.equal(show().from,a)
})

test('卫星按所选时刻向前查找，不能用未来观测或显示在预报时段', () => {
  const last = { t:now - hour }
  const first = { t:now - 4 * hour }
  const frames = [last, { t:now + hour }, first, { t:now, run }]
  const at = ms => resolveCloud('satellite', frames, ms, now)
  assert.deepEqual(at(now), { a:last, b:last, mix:0 })
  assert.equal(at(last.t).a, last)
  assert.equal(at(last.t - 1).a, first)
  assert.equal(at(first.t - 1), null)
  assert.equal(at(now + 1), null)
})

test('卫星只保留近 24 小时，连续缺测超过三小时后不沿用旧图', () => {
  const old = { t:now - 24 * hour }
  const fresh = { t:now - 23 * hour }
  const at = ms => resolveCloud('satellite', [old, fresh], ms, now)
  assert.equal(at(old.t), null)
  assert.equal(at(fresh.t + 3 * hour).a, fresh)
  assert.equal(at(fresh.t + 3 * hour + 1), null)
})

test('预报优先最新完整批次，单帧精确命中，跨批次、缺帧或间隔异常均不拼接', () => {
  const a = { t:now - hour, run }
  const b = { t:now + 2 * hour, run }
  const c = { ...a, run:previous }
  const d = { ...b, run:previous }
  const pick = (frames, ms = now) => resolveCloud('forecast', frames, ms, now)
  assert.deepEqual(pick([d, a, b, c]), { a, b, mix:1 / 3 })
  assert.deepEqual(pick([b, c, d]), { a:c, b:d, mix:1 / 3 })
  assert.deepEqual(pick([d, b], b.t), { a:b, b, mix:0 })
  assert.equal(pick([a, d]), null)
  assert.equal(pick([a, { ...b, t:b.t + 3 * hour }]), null)
  assert.equal(pick([a, { ...b, t:b.t - hour }]), null)
  assert.equal(pick([b]), null)
  assert.equal(pick([a, b], now - 1), null)
})

test('预报限制未来 48 小时并拒绝未来起报、超期起报与无效输入', () => {
  const t = now + 48 * hour
  const at = (run, ms = t) => resolveCloud('forecast', [{ run, t:ms }], ms, now)
  assert.equal(at(now - 24 * hour).a.t, t)
  assert.equal(at(now - 24 * hour - 1), null)
  assert.equal(at(now + 1), null)
  assert.equal(at(now, t + 1), null)
  assert.equal(at(undefined), null)
  assert.equal(resolveCloud('forecast', null, now, now), null)
  assert.equal(resolveCloud('satellite', [{ t:now }], NaN, now), null)
  assert.equal(resolveCloud('unknown', [{ t:now }], now, now), null)
})

const grid = {
  bounds:[112, 35, 120, 43], width:3, height:2, total:[40, 45, 50, 55, 60, 65],
  low:[3, 4, 5, 6, 7, 8], mid:[12, 13, 14, 15, 16, 17], high:[24, 25, 26, 27, 28, 29],
}

test('格点从西北到东南，坐标选择最近中心，独立插值各云层再取整', () => {
  const one = { a:grid, b:grid, mix:0 }
  assert.deepEqual(sampleCloud(one, 112, 43), { total:40, low:3, mid:12, high:24 })
  assert.deepEqual(sampleCloud(one, 120, 35), { total:65, low:8, mid:17, high:29 })
  assert.deepEqual(sampleCloud(one, 117, 38), { total:60, low:7, mid:16, high:28 })
  const b = { ...grid, total:[100, 100, 100, 100, 100, 100], high:[1, 1, 1, 1, 1, 1] }
  assert.deepEqual(sampleCloud({ a:grid, b, mix:0.5 }, 117, 38),
    { total:80, low:7, mid:16, high:15 })
})

test('格点范围外、卫星影像和数据缺失不产生虚假读数', () => {
  const at = (frame, lng = 112, lat = 43) => sampleCloud({ a:frame, b:frame, mix:0 }, lng, lat)
  assert.equal(sampleCloud(null, 112, 43), null)
  assert.equal(at(grid, 111), null)
  assert.equal(at(grid, 112, 43.1), null)
  assert.equal(at(grid, NaN), null)
  assert.equal(at({ ...grid, ir:[1, 2, 3, 4, 5, 6] }), null)
  assert.equal(at({ ...grid, mid:null }), null)
  assert.equal(at({ ...grid, low:[110,0,0,0,0,0] }), null)
  assert.equal(at({ ...grid, width:0 }), null)
})

test('指针读卫星原始强度，零值、超范围值、预报和区外位置可区分', () => {
  const a = { ...grid, ir:[0,12,20,40,255,300] }
  assert.equal(sampleInfrared({a}, 112, 43), 0)
  assert.equal(sampleInfrared({a}, 116, 35), 255)
  assert.equal(sampleInfrared({a}, 120, 35), null)
  assert.equal(sampleInfrared({a}, 111, 43), null)
  assert.equal(sampleInfrared({a:grid}, 112, 43), null)
  assert.equal(sampleInfrared(null, 112, 43), null)
})
