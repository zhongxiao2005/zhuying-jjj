import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { endpoint, skyRays } from '../src/directions.js'
import { addNightlights, initRegionalLayers, refreshZones, regionAt, setLayer, sightReason, syncDaily, syncRegionalLayers, syncSector, targetProblem } from '../src/regionalLayers.js'
import { distances, photoLocation } from '../src/preview/photos.js'
import daily from '../src/preview/daily.json' with { type: 'json' }

const manifest = JSON.parse(readFileSync(new URL('../../data/nightlights/viirs-202512.json', import.meta.url), 'utf8'))
const url = '/nightlights/viirs-202512.png'
const info = { ...manifest, available: true, overlay: { ...manifest.overlay, available: true, url } }

function testMap() {
  const layers = [{ id: 'image' }]
  const sources = new Map()
  return {
    layers, sources, once() {},
    getLayer: id => layers.find(layer => layer.id === id),
    getSource: id => sources.get(id),
    addSource(id, options) {
      sources.set(id, { ...options, setData(data) { this.data = data }, updateImage({ image }) { this.image = image } })
    },
    addLayer(layer, before) {
      const index = before ? layers.indexOf(this.getLayer(before)) : layers.length
      assert.ok(index >= 0)
      layers.splice(index, 0, layer)
    },
    setLayoutProperty(id, property, value) {
      const layer = this.getLayer(id)
      layer.layout ??= {}
      layer.layout[property] = value
    },
  }
}

function stubRaster(t, decode) {
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/spots/nightlights') return Response.json(info)
    if (path === daily.url) return new Response('webp')
    assert.equal(path, url)
    return new Response('png')
  })
  const original = globalThis.createImageBitmap
  globalThis.createImageBitmap = decode
  t.after(() => {
    if (original) globalThis.createImageBitmap = original
    else delete globalThis.createImageBitmap
  })
}

test('坐标输入、点选与计划恢复使用相同的区内和距离限制', () => {
  const origin = {lng:115.5,lat:39.98}
  for (const point of [null, {}, {lng:'115.52',lat:39.97}, {lng:110,lat:39.97}])
    assert.match(targetProblem(origin,point),/北京/)
  assert.match(targetProblem(origin,origin),/更远/)
  assert.match(targetProblem(origin,{lng:115.500001,lat:39.98}),/更远/)
  assert.equal(targetProblem(origin,{lng:115.52,lat:39.97}),'')
})

test('镜头水平扇形按米数跨正北、闭环并位于裁剪层下，收起即清除', () => {
  const map = testMap()
  initRegionalLayers(map)
  const order = map.layers.map(l => l.id)
  for (const id of ['view-edge','view-sector']) assert.ok(order.indexOf(id) >= 0 && order.indexOf(id) < order.indexOf('region-mask'))
  const spot = {lng:116, lat:40}
  syncSector(map,spot,{bearing:0,fov:40,distance:1000})
  const source = map.getSource('view-sector')
  const [ring] = source.data.geometry.coordinates
  assert.deepEqual(ring[0],ring.at(-1))
  assert.ok(ring[1][0] > 116 && ring.at(-2)[0] < 116)
  assert.deepEqual(ring[(ring.length-1)/2],endpoint(spot,0,1))
  syncSector(map,spot,null)
  assert.deepEqual(source.data.features,[])
})

test('年度底图与单日真彩色互斥，单日图位于晕渲下方，切回二维隐藏，再开无需重复解码', async t => {
  const layers = {localOnly:true, daily:false, buildings:true, zones:true}
  setLayer(layers,'daily',true)
  assert.deepEqual(layers,{localOnly:false,daily:true,buildings:true,zones:true})
  setLayer(layers,'localOnly',true)
  assert.deepEqual(layers,{localOnly:true,daily:false,buildings:true,zones:true})
  const map = testMap(), signal = new AbortController().signal
  initRegionalLayers(map)
  map.addLayer({id:'relief'}, 'zones')
  let decodes = 0
  stubRaster(t, async blob => {
    assert.equal(await blob.text(), 'webp')
    decodes++
    return {width:daily.width,height:daily.height}
  })
  await syncDaily(map,false,signal)
  assert.equal(decodes,0)
  await syncDaily(map,true,signal)
  assert.deepEqual(map.getSource('daily').coordinates,daily.coordinates)
  const order = map.layers.map(l => l.id)
  assert.ok(order.indexOf('daily') > order.indexOf('image') && order.indexOf('daily') < order.indexOf('relief'))
  await syncDaily(map,false,signal)
  assert.equal(map.getLayer('daily').layout.visibility,'none')
  await syncDaily(map,true,signal)
  assert.equal(map.getLayer('daily').layout.visibility,'visible')
  assert.equal(decodes,1)
})

test('单日图解码期间取消或尺寸错误均释放位图，不注册来源、不覆盖兜底图层', async t => {
  const map = testMap(), controller = new AbortController()
  let closed = 0
  stubRaster(t, async () => {
    controller.abort()
    return {width:1,height:1,close(){ closed++ }}
  })
  await syncDaily(map,true,controller.signal)
  await assert.rejects(syncDaily(map,true,new AbortController().signal),/尺寸/)
  assert.equal(closed,2)
  assert.equal(map.sources.size,0)
  assert.deepEqual(map.layers,[{id:'image'}])
})

test('重连后同步分区和统计，忽略无效观测和已取消的旧响应，离线保留示意区', async t => {
  const map = testMap(), signal = new AbortController().signal
  initRegionalLayers(map)
  const source = map.getSource('zones'), original = source.data
  const pending = Promise.withResolvers()
  const remote = t.mock.method(globalThis,'fetch',async () => Response.json({}, {status:503}))
  await assert.rejects(refreshZones(map,signal), {status:503})
  assert.equal(source.data,original)
  const old = new AbortController()
  remote.mock.mockImplementation(async () => pending.promise)
  const first = refreshZones(map,old.signal)
  old.abort()
  const {period, units, zones} = JSON.parse(readFileSync(new URL('../../data/nightlights/viirs-202512-zones.json',import.meta.url)))
  assert.equal(original.features.length,3)
  assert.deepEqual(zones.map(z=>z.id),[1,4,7])
  for (const {lng,lat} of zones) assert.equal(regionAt(lng,lat),'北京')
  const features = zones.map(({id,name,median,cells,usable},i) => ({
    ...original.features[i], properties:{id,name,observation:{period,units,median,cells,usable}},
  }))
  features.push({properties:{name:'缺资料'}}, {properties:{observation:{period,units,median:1,cells:0,usable:0}}})
  remote.mock.mockImplementation(async path => {
    assert.equal(path,'/api/zones')
    return Response.json({features})
  })
  const rows = await refreshZones(map,signal)
  assert.equal(rows.length,zones.length)
  assert.equal(rows[0].observation.median,zones[0].median)
  pending.resolve(Response.json(original))
  assert.deepEqual(await first,[])
  assert.deepEqual(source.data.features,features)
})

test('夜光图层按元数据四角定位，位于不透明区域遮罩和视线下，和示意区互斥', async t => {
  const image = {}
  stubRaster(t, async () => image)
  const map = testMap()
  initRegionalLayers(map)
  const layers = { zones: true, borders: false }
  setLayer(layers, 'nightlights', true)
  assert.equal(layers.zones, false)
  assert.deepEqual(await addNightlights(map, new AbortController().signal), info)
  assert.equal(map.getSource('nightlights').image, image)
  const [w, s, e, n] = manifest.bounds_wsen
  assert.deepEqual(map.getSource('nightlights').coordinates, [[w, n], [e, n], [e, s], [w, s]])
  const order = map.layers.map(layer => layer.id)
  assert.ok(order.indexOf('nightlights') > order.indexOf('zones'))
  assert.ok(order.indexOf('nightlights') < order.indexOf('sight'))
  assert.ok(order.indexOf('nightlights') < order.indexOf('region-mask'))
  assert.equal(map.getLayer('region-mask').paint['fill-opacity'], 1)
  assert.ok(map.getSource('region-mask').data.geometry.coordinates.length > 1)
  syncRegionalLayers(map, layers)
  assert.equal(map.getLayer('nightlights').layout.visibility, 'visible')
  assert.equal(map.getLayer('zones').layout.visibility, 'none')
  setLayer(layers, 'zones', true)
  assert.equal(layers.nightlights, false)
  syncRegionalLayers(map, layers)
  assert.equal(map.getLayer('nightlights').layout.visibility, 'none')
  assert.equal(map.getLayer('zones').layout.visibility, 'visible')
  assert.equal(map.getLayer('borders').layout.visibility, 'none')
})

test('旧后端、缺失图层和损坏的贴图不会注册半成品数据源', async t => {
  const map = testMap()
  const signal = new AbortController().signal
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 404 }))
  await assert.rejects(addNightlights(map, signal), { status: 404 })
  fetchMock.mock.mockImplementation(async () => Response.json({ available: false }))
  await assert.rejects(addNightlights(map, signal), /不可用/)
  fetchMock.mock.restore()
  stubRaster(t, async () => { throw new Error('损坏的贴图') })
  await assert.rejects(addNightlights(map, signal), /损坏/)
  assert.equal(map.sources.size, 0)
  assert.deepEqual(map.layers, [{ id: 'image' }])
})

test('解码期间关闭夜光图层会释放图片，避免延迟响应把图层重新打开', async t => {
  const controller = new AbortController()
  const map = testMap()
  let closed = false
  stubRaster(t, async () => {
    controller.abort()
    return { close() { closed = true } }
  })
  assert.equal(await addNightlights(map, controller.signal), null)
  assert.ok(closed)
  assert.equal(map.sources.size, 0)
  assert.deepEqual(map.layers, [{ id: 'image' }])
})

test('机位与目标坐标变化时目标视线同步更新，清空目标后隐藏', () => {
  const map = testMap()
  initRegionalLayers(map)
  const spot = { lng: 116, lat: 40, target_peak: { lng: 116.1, lat: 40.1 } }
  const update = () => syncRegionalLayers(map, { sight: true }, spot)
  update()
  assert.deepEqual(map.getSource('sight').data.geometry.coordinates, [[116, 40], [116.1, 40.1]])
  spot.lat = 39.9
  spot.target_peak.lng = 116.2
  update()
  assert.deepEqual(map.getSource('sight').data.geometry.coordinates, [[116, 39.9], [116.2, 40.1]])
  spot.target_peak = null
  update()
  assert.equal(map.getLayer('sight').layout.visibility, 'none')
})

test('30 个内置机位全部位于市内，旧接口未标记的统一偏移目标也不画线', () => {
  const spots = JSON.parse(readFileSync(new URL('../../data/spots.json', import.meta.url), 'utf8'))
  const peaks = JSON.parse(readFileSync(new URL('../../data/peaks.json', import.meta.url), 'utf8'))
  assert.equal(spots.length,30)
  assert.equal(peaks.length,9)
  for (const spot of spots) {
    assert.equal(regionAt(spot.lng,spot.lat),'北京',spot.name)
    assert.equal(spot.region,'北京')
    if (spot.target_peak_id == null) continue
    const target = peaks.find(p=>p.id===spot.target_peak_id)
    assert.ok(target)
    assert.ok(Math.abs(target.lng - spot.lng - 0.04) < 1e-8)
    assert.ok(Math.abs(target.lat - spot.lat - 0.025) < 1e-8)
    assert.equal(target.elevation, spot.elevation)
    for (const approximate of [true, undefined]) {
      const reason = sightReason({ ...spot, target_peak:{ ...target, approximate } })
      assert.match(reason, /演示坐标/)
      assert.ok(reason.includes(target.name))
    }
  }
})

test('未核实机位仅展示地标参考或待核实提示，不用来源附带的经纬度绘制目标线', () => {
  const map = testMap()
  initRegionalLayers(map)
  const target = {name:'示例山',lng:null,lat:null,approximate:true,status:'待核实'}
  const spot = {lng:116,lat:40,target_peak:target}
  assert.match(sightReason(spot),/位置待核实/)
  target.reference = {lng:116.2,lat:40.2}
  assert.match(sightReason(spot),/地标参考点/)
  syncRegionalLayers(map,{sight:true},spot)
  assert.equal(map.getLayer('sight').layout.visibility,'none')
  assert.deepEqual(map.getSource('aim').data.features,[])
})

test('目标切换为示意时清除旧线，日月方向和机位不变，可靠坐标可以恢复方向线', () => {
  const map = testMap()
  initRegionalLayers(map)
  const sky = { type: 'FeatureCollection', features: [{ properties: { label: '太阳' } }] }
  map.getSource('sky-directions').setData(sky)
  const spot = { lng: 116, lat: 40, target_peak: { name: '地标', lng: 116.2, lat: 39.9, approximate: false } }
  const update = () => syncRegionalLayers(map, { sight: true, directions: true }, spot)
  update()
  assert.equal(map.getLayer('sight').layout.visibility, 'visible')
  spot.target_peak.approximate = true
  update()
  assert.equal(map.getLayer('sight').layout.visibility, 'none')
  assert.deepEqual(map.getSource('sight').data.features, [])
  assert.equal(map.getSource('sky-directions').data, sky)
  assert.equal(spot.target_peak.name, '地标')
  spot.target_peak.approximate = false
  update()
  assert.equal(map.getLayer('sight').layout.visibility, 'visible')
  assert.deepEqual(map.getSource('sight').data.geometry.coordinates, [[116, 40], [116.2, 39.9]])
  assert.ok(sightReason(null))
  assert.ok(sightReason({ ...spot, target_peak: null }))
  assert.ok(sightReason({ ...spot, target_peak: { lng: 116, lat: 40 } }))
  assert.ok(sightReason({ ...spot, target_peak: { lng: null, lat: 40 } }))
  assert.ok(sightReason({ ...spot, target_peak: { lng: 116, lat: 91 } }))
})

test('原片标注与预录距离显示素材记录及适用范围', () => {
  for (const id of [22, 23, 25]) {
    assert.match(photoLocation(id), /素材记录.*未确认同一机位/)
    assert.doesNotMatch(photoLocation(id), /原片拍摄坐标/)
  }
  for (const [id, distance] of Object.entries(distances)) {
    assert.match(photoLocation(Number(id)), /素材记录.*仅供参考/)
    assert.ok(photoLocation(Number(id)).includes(distance))
  }
  assert.match(photoLocation(26), /古迹位置.*待核对/)
  assert.match(photoLocation(2), /未确认同一机位/)
})

// 由终点反算初始方位角和大圆距离，独立检查方位单位、东西方向和线长。
const rad = Math.PI / 180
function inverse([x, y], [x2, y2]) {
  const dx = (x2 - x) * rad
  const a = y * rad, b = y2 * rad
  const az = Math.atan2(Math.sin(dx) * Math.cos(b),
    Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(dx)) / rad
  const h = Math.sin((b - a) / 2) ** 2 + Math.cos(a) * Math.cos(b) * Math.sin(dx / 2) ** 2
  return { az, distance: 2 * 6371 * Math.asin(Math.sqrt(h)) }
}

test('方向线的球面终点覆盖正北、正东、正南、正西和斜向', () => {
  const spot = { lng: 116.4, lat: 39.9 }
  for (const angle of [0, 90, 180, 270, 312.5]) {
    const end = endpoint(spot, angle, 123)
    const { az, distance } = inverse([spot.lng, spot.lat], end)
    assert.ok(Math.abs((az - angle + 540) % 360 - 180) < 1e-8)
    assert.ok(Math.abs(distance - 123) < 1e-8)
  }
})

test('日出日落取北京时间当日，太阳跨北插值，月亮在地平线下，放大一级线长减半', () => {
  const start = Date.parse('2026-12-22T00:00:00+08:00')
  const spot = { lng: 115.5, lat: 39.98 }
  const forecast = {
    days: new Map([['2026-12-22', { sun: { sunrise_azimuth: 121, sunset_azimuth: 239 } }]]),
    hours: new Map([
      [start, { sun_azimuth: 358, sun_elevation: 6, moon_azimuth: 134, moon_elevation: -5 }],
      [start + 3600000, { sun_azimuth: 2, sun_elevation: 4, moon_azimuth: 146, moon_elevation: -3 }],
    ]),
  }
  const ms = start + 1800000
  const expected = { 日出: 121, 日落: 239, 太阳: 0, 月亮: 140 }
  for (const zoom of [7, 8]) {
    const rays = skyRays(spot, ms, forecast, zoom)
    assert.deepEqual(rays.map(r => r.properties.label), Object.keys(expected))
    for (const { properties, geometry } of rays) {
      assert.deepEqual(geometry.coordinates[0], [spot.lng, spot.lat])
      assert.equal(properties.below, properties.label === '月亮')
      const { az, distance } = inverse(...geometry.coordinates)
      assert.ok(Math.abs((az - expected[properties.label] + 540) % 360 - 180) < 1e-8)
      assert.ok(Math.abs(distance - 165 * 40075 * Math.cos(spot.lat * rad) / (512 * 2 ** zoom)) < 1e-8)
    }
    spot.lng += 0.1
  }
  assert.deepEqual(skyRays(spot, ms, null, 7), [])
  assert.deepEqual(skyRays(spot, start + 3600000, forecast, 7), [])
})
