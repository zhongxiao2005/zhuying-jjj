import assert from 'node:assert/strict'
import test from 'node:test'
import { applyTerrainScale, detailOpacity, detailZoom, regionalLight, reliefScale, satelliteRequests } from '../src/terrainScale.js'

test('全域到 5 km 级别保持同一地形倍率，建筑可见时与地表同为自然米制', () => {
  for (let i = 300; i <= 1800; ++i) {
    const z = i / 100
    assert.equal(reliefScale(z, false), 1)
    if (z <= 10.5) assert.equal(reliefScale(z), 7)
    if (z >= 12) assert.equal(reliefScale(z), 1)
    const change = reliefScale(z) - reliefScale(z + 0.01)
    assert.ok(change >= 0 && change < 0.09)
  }
})

test('高清影像与近景晕渲逐渐取代区域底图和辅助光照', () => {
  assert.deepEqual(detailOpacity.slice(3,5), [detailZoom, 0])
  assert.ok(detailZoom >= 10.5)
  for (let i = 5; i < detailOpacity.length; i += 2) {
    assert.ok(detailOpacity[i] > detailOpacity[i-2])
    assert.ok(detailOpacity[i+1] > detailOpacity[i-1])
  }
  assert.equal(detailOpacity.at(-1), 1)
  assert.equal(regionalLight(8.5), 1)
  assert.equal(regionalLight(10.25), 0.5)
  assert.equal(regionalLight(12), 0)
})

test('连续缩放同时更新网格、拾取和覆盖高程，重复设置不重建地形', () => {
  let resets = 0, paints = 0
  const options = {source:'dem', exaggeration:7}
  const terrain = {options, exaggeration:7, coverage:{exaggeration:7}, resetElevationCache() { resets++ }}
  const map = {terrain, getTerrain:() => options, triggerRepaint() { paints++ }}
  for (const moving of [true, false]) assert.equal(applyTerrainScale(map, 'dem', 2.5, moving), true)
  assert.equal(options.exaggeration, 2.5)
  assert.equal(terrain.exaggeration, 2.5)
  assert.equal(terrain.coverage.exaggeration, 2.5)
  assert.equal(resets, 1)
  assert.equal(paints, 1)
})

test('引擎版本不匹配或数据源变更时只在缩放停止后设置地形', () => {
  const calls = []
  const options = {source:'dem', exaggeration:7}
  const map = {getTerrain:() => options, setTerrain(value) { calls.push(value) }}
  for (const source of ['dem', 'overview-dem']) {
    assert.equal(applyTerrainScale(map, source, 1, true), false)
    assert.equal(applyTerrainScale(map, source, 1), true)
  }
  assert.deepEqual(calls, [{source:'dem', exaggeration:1}, {source:'overview-dem', exaggeration:1}])
})

test('连续缩放仅延后新高清请求，结束时放行且不阻塞本地影像或高程', async () => {
  const gate = satelliteRequests()
  const url = 'jjj://arcgis/13/10/20'
  assert.deepEqual(gate.transform(url), {url})
  gate.pause()
  let started = false
  const pending = gate.transform(url).then(params => { started = true; return params })
  gate.pause()
  for (const local of ['jjj://local/8/0/0', 'jjj-dem://8/0/0']) {
    assert.deepEqual(gate.transform(local), {url:local})
  }
  await Promise.resolve()
  assert.equal(started, false)
  gate.resume()
  assert.deepEqual(await pending, {url})
  assert.deepEqual(gate.transform(url), {url})
})
