import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCloud } from '../src/cloudFrames.js'
import { strongerFrame, summarizeCloud, totalCloudMean } from '../src/cloudStats.js'
import { regionAt } from '../src/regionalLayers.js'

const hour = 3600_000
const now = Date.parse('2026-12-23T11:00:00+08:00')
const run = now - 9 * hour
// 格点按西北、东北、西南、东南排列。东南格点 (116.625, 39.5) 在北京市外。
const grid = { width:2, height:2, bounds:[116.375, 39.5, 116.625, 40] }
const forecast = (offset, low) => ({ ...grid, run, t:now + offset * hour, low })
const satellite = (offset, ir) => ({ ...grid, t:now + offset * hour, ir })
const exact = frame => ({ a:frame, b:frame, mix:0 })

test('CMA 预报原格网只统计北京的 114 个格点，市界外满云不影响市内晴空', () => {
  const frame = { width:73, height:74, bounds:[112,34.9375,121,44.0625], run, t:now }
  frame.total = Array.from({ length:frame.width * frame.height }, (_, i) =>
    regionAt(112 + i % frame.width * .125, 44.0625 - Math.floor(i / frame.width) * .125) ? 0 : 100)
  assert.deepEqual(summarizeCloud(exact(frame), 'total'), { min:0, max:0, mean:0, count:114, peak:null })
  assert.equal(totalCloudMean(exact(frame)).mean, 0)
})

test('立体云的插值总云均值与逐格统计一致，拒绝跨批次、坏格点和错位格网', () => {
  const a = { ...grid, run, t:now, total:[13,82,22,7] }
  const b = { ...a, t:now + 3*hour, total:[0,60,96,100] }
  for (let i=0; i<=180; i++) {
    const pair = { a,b,mix:i/180 }
    assert.ok(Math.abs(totalCloudMean(pair).mean - summarizeCloud(pair,'total').mean) < 1e-10)
  }
  assert.equal(totalCloudMean(exact(a)).mean,summarizeCloud(exact(a),'total').mean)
  for (const bad of [null, {...b,run:0}, {...b,bounds:[116,38,119,40]}, {...b,total:[0,1,null,0]}])
    assert.equal(totalCloudMean({ a,b:bad,mix:.5 }),null)
  assert.equal(totalCloudMean({a,b,mix:NaN}),null)
})

test('按格点中心裁去区外值，分别插值各云层再取峰值，总云独立统计', () => {
  const a = {
    ...grid, total:[99, 65, 16, 100], low:[80, 2, 0, 100],
    mid:[20, 60, 3, 100], high:[0, 0, 12, 100],
  }
  const b = { ...a, low:[0, 3, 0, 100], mid:[80, 0, 3, 100], high:[0, 0, 15, 100] }
  const pair = { a, b, mix:0.5 }
  assert.deepEqual(summarizeCloud(pair, 'low'), { min:0, max:40, mean:42.5/3, count:3, peak:[116.375,40] })
  assert.deepEqual(summarizeCloud(pair, 'mid'), { min:3, max:50, mean:83/3, count:3, peak:[116.375,40] })
  assert.deepEqual(summarizeCloud(pair, 'high'), { min:0, max:13.5, mean:4.5, count:3, peak:[116.375,39.5] })
  assert.deepEqual(summarizeCloud(pair, 'layers'), { min:13.5, max:50, mean:93.5/3, count:3, peak:[116.375,40] })
  assert.deepEqual(summarizeCloud(pair, 'total'), { min:16, max:99, mean:60, count:3, peak:[116.375,40] })
})

test('缓存按格网和帧区分，红外用原始强度，晴空可以是全零', () => {
  const frame = satellite(0, [0, 111, 255, 42])
  const stats = summarizeCloud(exact(frame), 'ir')
  assert.deepEqual(stats, { min:0, max:255, mean:122, count:3, peak:[116.375,39.5] })
  assert.equal(summarizeCloud(exact(frame), 'ir'), stats)
  const west = { ...frame, bounds:[116, 39.75, 116.5, 40] }
  assert.deepEqual(summarizeCloud(exact(west), 'ir'), { min:0, max:255, mean:102, count:4, peak:[116,39.75] })
  const clear = forecast(0, [0, 0, 0, 100])
  assert.deepEqual(summarizeCloud(exact(clear), 'low'), { min:0, max:0, mean:0, count:3, peak:null })
  assert.equal(summarizeCloud(exact({ ...clear, bounds:[110, 38, 111, 40] }), 'low'), null)
})

test('北京市东侧弯曲边界逐行剔除区外格点', () => {
  const frame = {
    width:9, height:3, bounds:[116.5, 39.875, 117, 40],
    ir:Array.from({ length:27 }, (_, i) => i),
  }
  // 三行的区内格点索引依次为 0–4，9–13，18–23。
  const result = summarizeCloud(exact(frame), 'ir')
  assert.deepEqual(result, { min:0, max:23, mean:188/16, count:16, peak:[116.8125,39.875] })
})

test('并列高值指向真实格点，不能在两处高值之间标出虚构峰值', () => {
  const a = forecast(0, [50, 0, 50, 100])
  assert.deepEqual(summarizeCloud(exact(a), 'low').peak, [116.375,40])
})

test('无效帧、跨批次、格网错位和缺测不生成统计值', () => {
  const a = forecast(0, [0, 1, 2, 3])
  for (const b of [
    null, { ...a, run:run - hour }, { ...a, bounds:[116, 39.75, 116.5, 40] },
    { ...a, low:[1, 2, 3] }, { ...a, low:[1, null, 0, 0] }, { ...a, low:[101, 2, 3, 4] },
  ]) assert.equal(summarizeCloud({ a, b, mix:0.3 }, 'low'), null)
  for (const layer of ['ir', 'layers', 'foo']) assert.equal(summarizeCloud(exact(a), layer), null)
  assert.equal(summarizeCloud(null, 'low'), null)
  assert.equal(summarizeCloud({ ...exact(a), mix:NaN }, 'low'), null)
  assert.equal(summarizeCloud(exact(satellite(0, [256, 0, 0, 0])), 'ir'), null)
})

test('预报跳到同批次、晚于所选时刻、48 小时内区域均值最高的时次，并列取早', () => {
  const frame = (offset, value) => forecast(offset, [value, value, value, 100])
  const current = frame(6, 10)
  const near = frame(9, 15)
  const last = frame(48, 35)
  const at = frames => strongerFrame(frames, exact(current), 'low', current.t, now)
  const ignored = [
    null, frame(3, 100), frame(51, 100), { ...frame(12, 100), run:run - 12 * hour },
    frame(9, 14), forecast(15, [100, 0]), satellite(-2, [180, 150, 140, 150]),
  ]
  assert.equal(at(ignored), null)
  assert.equal(at([near]), near)
  assert.equal(at([...ignored, last, forecast(18, [100, 0, 0, 100])]), last)
  const first = frame(24, 35)
  assert.equal(at([last, first]), first)
  assert.equal(at([last, { ...last, run:run + hour }]), null)
})

test('以当前插值均值判断是否提升至少 5 个百分点，不能拿起始帧作比较', () => {
  const frames = [forecast(0, [0, 0, 0, 0]), forecast(3, [15, 15, 15, 0])]
  const at = ms => strongerFrame(frames, resolveCloud('forecast', frames, ms, now), 'low', ms, now)
  assert.equal(at(now + 2 * hour), frames[1])
  assert.equal(at(now + 2.5 * hour), null)
})

test('仅弱红外图推荐近 24 小时高强度观测，峰值、均值增量和时限均需达标', () => {
  const current = satellite(-1, [109, 50, 36, 255]) // 区域均值 65
  const at = (frames, selected = current) => strongerFrame(frames, exact(selected), 'ir', selected.t, now)
  const threshold = satellite(-8, [145, 95, 0, 0])
  const best = satellite(-5, [180, 130, 50, 0])
  const ignored = [
    satellite(-24, [255, 255, 255, 255]), satellite(1, [255, 255, 255, 255]),
    satellite(-2, [144, 144, 144, 255]), satellite(-3, [200, 30, 9, 0]),
    { ...best, run }, current,
  ]
  assert.equal(at(ignored), null)
  assert.equal(at([threshold, ...ignored]), threshold)
  assert.equal(at([...ignored, best, threshold]), best)
  assert.equal(at([best], satellite(-1, [110, 30, 10, 0])), null)
  assert.equal(at([best], satellite(1, [20, 30, 10, 0])), null)
  assert.equal(at([best], satellite(-24, [20, 30, 10, 0])), null)
})
