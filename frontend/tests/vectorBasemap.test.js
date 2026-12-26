import assert from 'node:assert/strict'
import { open, readFile } from 'node:fs/promises'
import test from 'node:test'
import { VectorTile } from '@mapbox/vector-tile'
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec'
import { PbfReader } from 'pbf'
import { addVectorMaps, syncBase, syncBuildings } from '../src/vectorBasemap.js'

// 国贸观景位 (116.462, 39.909) 与北侧 CBD 分属相邻的两块建筑瓦片。
const street = 'streets/11/1686/776'
const guomao = 'buildings/12/3373/1552'
const north = 'buildings/12/3373/1551'
const local = path => new URL('../public' + path, import.meta.url)

// 每个用例使用独立目录缓存。只模拟 HTTP，目录、字节范围和 Gzip 数据均来自实际地图包。
async function reader(t, serve) {
  const { vectorTile } = await import('../src/vectorBasemap.js?' + encodeURIComponent(t.name))
  t.mock.method(globalThis, 'fetch', serve)
  return (key, controller = new AbortController()) => vectorTile({url:'jjj-vector://' + key}, controller)
}

async function serveLocal(path, {headers, signal}) {
  assert.match(path, /^\/(streets|buildings)\/(index\.json|tiles\.bin)$/)
  signal.throwIfAborted()
  if (path.endsWith('index.json')) return new Response(await readFile(local(path)))
  const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)
  const file = await open(local(path))
  try {
    const { size } = await file.stat()
    const bytes = Buffer.alloc(+to - from + 1)
    assert.ok(bytes.length > 0 && bytes.length < size)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, +from)
    assert.equal(bytesRead, bytes.length)
    return new Response(bytes, {status:206, headers:{'Content-Range':'bytes ' + from + '-' + to + '/' + size}})
  } finally {
    await file.close()
  }
}

function features({data}, layerName) {
  assert.ok(data instanceof ArrayBuffer)
  const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers[layerName]
  assert.ok(layer?.length)
  return Array.from({length:layer.length}, (_, i) => layer.feature(i))
}

test('国贸 z11 街道含中文路名，z12 建筑区分高度、按层估算和仅轮廓', async t => {
  const read = await reader(t, serveLocal)
  const [base, southTile, northTile] = await Promise.all([read(street), read(guomao), read(north)])
  const roads = features(base, 'base').filter(f => f.type === 2 && f.properties.kind === 'road')
  for (const name of ['东三环中路', '建国门外大街']) {
    assert.ok(roads.some(f => f.properties.name === name && f.loadGeometry()[0].length >= 2), name)
  }
  const south = features(southTile, 'building')
  assert.ok(south.some(f => f.properties.basis === 'height'))
  assert.ok(south.some(f => f.properties.basis === 'levels'))
  assert.ok(south.some(f => !('basis' in f.properties)))
  for (const f of south) {
    assert.equal(f.type, 3)
    const {basis, height} = f.properties
    if (!basis) {
      assert.equal(height, undefined)
      continue
    }
    assert.ok(basis === 'height' || basis === 'levels')
    assert.ok(Number.isFinite(height) && height > 0)
    if (basis === 'levels') assert.equal(height % 3, 0)
  }
  assert.ok(features(northTile, 'building').some(f =>
    f.properties.basis === 'height' && f.properties.height === 528))
  const requests = globalThis.fetch.mock.calls.map(call => call.arguments[0])
  assert.equal(requests.filter(url => url === '/buildings/index.json').length, 1)
  assert.equal(requests.filter(url => url.endsWith('tiles.bin')).length, 3)
})

test('地址错误、区外块、未收录块均不读取实体', async t => {
  const read = await reader(t, serveLocal)
  await assert.rejects(read('wrong/11/1686/776'), /地址无效/)
  await assert.rejects(read(street + '/extra'), /地址无效/)
  // 原始区界外仍有数据的块，应先按项目边界排除。
  assert.deepEqual(await read('streets/11/1694/789'), {data:null})
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  assert.deepEqual(await read('buildings/12/3363/1550'), {data:null})
  assert.deepEqual(globalThis.fetch.mock.calls.map(c => c.arguments[0]), ['/buildings/index.json'])
})

test('索引缺失或损坏不会污染目录缓存，重试能读到真实分块', async t => {
  let attempts = 0
  const read = await reader(t, (path, init) => {
    if (path.endsWith('index.json')) {
      attempts++
      if (attempts === 1) return Promise.resolve(new Response(null, {status:404}))
      if (attempts === 2) return Promise.resolve(Response.json({}))
    }
    return serveLocal(path, init)
  })
  await assert.rejects(read(street), /未找到地图索引/)
  await assert.rejects(read(street), /地图索引损坏/)
  assert.ok((await read(street)).data.byteLength)
  assert.equal(attempts, 3)
})

test('整包响应和错误范围被立即取消，损坏的压缩流可重试', async t => {
  let attempts = 0, cancelled = 0
  const read = await reader(t, async (path, init) => {
    if (path.endsWith('index.json')) return serveLocal(path, init)
    attempts++
    if (attempts < 3) {
      const body = new ReadableStream({cancel() { cancelled++ }})
      return new Response(body, {status:attempts === 1 ? 200 : 206, headers:{'Content-Range':'bytes 0-1/2'}})
    }
    const response = await serveLocal(path, init)
    if (attempts === 3) return new Response('invalid gzip', {status:206, headers:response.headers})
    return response
  })
  await assert.rejects(read(guomao), /HTTP Range/)
  await assert.rejects(read(guomao), /HTTP Range/)
  assert.equal(cancelled, 2)
  await assert.rejects(read(guomao))
  assert.ok((await read(guomao)).data.byteLength)
})

test('已取消请求不发起读取，等待共享目录时取消一项不影响另一项', async t => {
  const ready = Promise.withResolvers()
  const read = await reader(t, (path, init) => path.endsWith('index.json')
    ? ready.promise.then(() => serveLocal(path, init)) : serveLocal(path, init))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(read(guomao, controller), {name:'AbortError'})
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  const first = new AbortController()
  const cancelled = read(guomao, first)
  const sibling = read(north)
  first.abort()
  ready.resolve()
  await assert.rejects(cancelled, {name:'AbortError'})
  assert.ok((await sibling).data.byteLength)
  assert.equal(globalThis.fetch.mock.callCount(), 2)
})

test('取消在途分块会中断 HTTP 读取，后续请求继续使用已加载的索引', async t => {
  const started = Promise.withResolvers()
  let attempts = 0
  const read = await reader(t, (path, init) => {
    if (path.endsWith('index.json') || ++attempts > 1) return serveLocal(path, init)
    const {signal} = init
    started.resolve(signal)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once:true})
    })
  })
  const controller = new AbortController()
  const pending = read(street, controller)
  const signal = await started.promise
  controller.abort()
  assert.equal(signal.aborted, true)
  await assert.rejects(pending, {name:'AbortError'})
  assert.ok((await read(street)).data.byteLength)
  assert.equal(globalThis.fetch.mock.callCount(), 3)
})

test('二维只显示普通底图和建筑轮廓，三维按开关挤出有高度的建筑', () => {
  const sources = {}, layers = [], visible = {}
  const map = {
    addSource(id, source) { sources[id] = source },
    addLayer(layer, before) {
      const index = layers.findIndex(l => l.id === before)
      layers.splice(index < 0 ? layers.length : index, 0, layer)
    },
    setLayoutProperty(id, prop, value) {
      assert.equal(prop, 'visibility')
      visible[id] = value
    },
    setPaintProperty() {},
  }
  addVectorMaps(map)
  assert.deepEqual(validateStyleMin({version:8, sources, layers}).map(e => e.message), [])
  for (const [id, min, max] of [['streets', 4, 11], ['buildings', 12, 12]]) {
    const source = sources[id]
    assert.deepEqual(source.tiles, ['jjj-vector://' + id + '/{z}/{x}/{y}'])
    assert.equal(source.minzoom, min)
    assert.equal(source.maxzoom, max)
    assert.match(source.attribution, /OpenStreetMap/)
  }
  const buildings = layers.find(layer => layer.id === 'buildings-3d')
  assert.equal(buildings.type, 'fill-extrusion')
  assert.deepEqual(buildings.filter, ['has', 'height'])
  assert.deepEqual(buildings.paint['fill-extrusion-height'], ['get', 'height'])
  const flat = layers.filter(layer => layer.source === 'streets' || layer.id === 'footprints')
  assert.ok(flat.some(layer => layer.id === 'roadmap-street'))
  assert.ok(flat.some(layer => layer.id === 'footprints'))
  for (const terrain of [false, true, false]) {
    syncBase(map, terrain, true)
    for (const {id} of flat) assert.equal(visible[id], terrain ? 'none' : 'visible', id)
    assert.equal(visible.image, terrain ? 'visible' : 'none')
    assert.equal(visible['buildings-3d'], terrain ? 'visible' : 'none')
    syncBuildings(map, terrain, false)
    assert.equal(visible['buildings-3d'], 'none')
  }
})
