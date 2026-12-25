import test from 'node:test'
import assert from 'node:assert/strict'
import { nextTick, ref } from 'vue'
import { attach } from '../../src/spatial/layers.js'

test('每帧只更新变化的空间分析源，移除后无残留图层和绘制回调', async t => {
  const frames = new Map()
  let nextFrame = 0
  globalThis.requestAnimationFrame = fn => {
    frames.set(++nextFrame,fn)
    return nextFrame
  }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  t.after(() => {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  function flush() {
    assert.equal(frames.size,1)
    const [callback] = frames.values()
    frames.clear()
    callback()
  }
  const layers = new Map(), sources = new Map(), writes = []
  const map = {
    addLayer: layer => layers.set(layer.id,layer),
    getLayer: id => layers.get(id),
    removeLayer: id => layers.delete(id),
    addSource: id => sources.set(id,{setData:data => writes.push([id,data.features])}),
    getSource: id => sources.get(id),
    removeSource: id => sources.delete(id),
  }
  const center = {lng:116,lat:39}
  const preview = ref([])
  const active = ref({center,km:20}), draft = ref('line'), ellipsoid = ref(false)
  const remove = attach(map,{
    active, draft, ellipsoid, points:ref([[116,39]]),
    rows:ref([{spot:{lng:116.02,lat:39}}]), preview,
  })
  flush()
  assert.deepEqual(writes.map(([id]) => id).sort(),['spatial-area','spatial-hits','spatial-pins'])
  const sphere = writes.find(([id]) => id==='spatial-area')[1][0].geometry.coordinates[0]
  ellipsoid.value = true
  await nextTick()
  flush()
  assert.equal(writes.at(-1)[0],'spatial-area')
  assert.notDeepEqual(writes.at(-1)[1][0].geometry.coordinates[0][0],sphere[0])
  writes.length = 0
  for (let i=1; i<=30; i++) {
    preview.value = [[116,39],[116+i/1000,39]]
    await nextTick()
    if (i%3 === 0) flush()
  }
  assert.deepEqual(writes.map(([id]) => id),Array(10).fill('spatial-draft'))
  assert.deepEqual(writes.at(-1)[1][0].geometry.coordinates,[[116,39],[116.03,39]])
  writes.length = 0
  const vertices = [[115.462,38.409],[117.462,41.409],[115.462,41.409]]
  draft.value = 'poly'
  preview.value = vertices
  active.value = {type:'poly',vertices}
  await nextTick()
  flush()
  const ring = id => writes.find(([key]) => key===id)[1][0].geometry.coordinates[0]
  const complete = ring('spatial-area')
  assert.deepEqual(ring('spatial-draft'),complete)
  assert.deepEqual(complete.at(-1),vertices[0])
  assert.ok(complete.some(([x,y]) => Math.hypot(x-116.462,y-39.909)<1e-9))
  preview.value = []
  await nextTick()
  flush()
  assert.deepEqual(writes.at(-1),['spatial-draft',[]])
  preview.value = [[116,39],[116.02,39]]
  await nextTick()
  remove()
  preview.value = []
  await nextTick()
  assert.equal(frames.size,0)
  assert.equal(layers.size,0)
  assert.equal(sources.size,0)
})
