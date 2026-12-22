import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as settle, setTimeout as wait } from 'node:timers/promises'
import { effectScope, ref } from 'vue'
import { useGround } from '../src/ground.js'

const point = { lng: 116.395, lat: 39.901 }
const moved = { lng: 115.5, lat: 39.98 }

function form(t, position = {}, original = null) {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve, reject) => {
    calls.push({
      url, body: JSON.parse(options.body), method: options.method, signal: options.signal,
      respond: elevation => resolve(Response.json({
        region: '北京', source: '本机测试栅格', resolution_m: 117.4, elevation_m: elevation,
      })),
      fail: () => reject(new Error('本机服务不可用')),
    })
  }))
  async function call(index = 0) {
    for (let i = 0; i < 100 && !calls[index]; i++) await wait(5)
    assert.ok(calls[index], '未发出预期的高程查询')
    return calls[index]
  }
  const draft = ref({ lng: '', lat: '', elevation: '', ...position })
  const scope = effectScope()
  const fields = scope.run(() => useGround(draft, original))
  t.after(() => scope.stop())
  return { draft: draft.value, call, calls, stop: () => scope.stop(), ...fields }
}

test('临时点的地图占位零海拔不能直接提交，本机返回的零米可以保存', async t => {
  const f = form(t, { ...point, temporary: true, name: '测试点', photo: 'local', elevation: 0 })
  assert.equal(f.ready.value, false)
  assert.equal(f.draft.elevation, '')
  assert.equal(f.status.value, 'loading')
  const first = await f.call()
  assert.equal(first.url, '/api/ground')
  assert.equal(first.method, 'POST')
  assert.deepEqual(first.body, point)
  first.respond(0)
  await settle()
  assert.equal(f.draft.elevation, 0)
  assert.equal(f.ready.value, true)
  assert.deepEqual(f.estimate.value, { elevation: 0, resolution: 117.4, source: '本机测试栅格' })
})

test('手填坐标只查完整区内点，连续输入合并请求，移点立即使旧估高失效', async t => {
  const f = form(t)
  f.draft.lng = 116
  assert.equal(f.region.value, '')
  f.draft.lat = 34
  assert.equal(f.region.value, null)
  assert.equal(f.status.value, 'idle')
  assert.equal(f.calls.length, 0)
  Object.assign(f.draft, point)
  f.draft.lng = 116.396
  const first = await f.call()
  assert.deepEqual(first.body, { ...point, lng: 116.396 })
  first.respond(49.2)
  await settle()
  assert.equal(f.ready.value, true)
  Object.assign(f.draft, moved)
  assert.equal(f.draft.elevation, '')
  assert.equal(f.ready.value, false)
  const second = await f.call(1)
  assert.deepEqual(second.body, moved)
  second.respond(2101.3)
  await settle()
  assert.equal(f.calls.length, 2)
  assert.equal(f.draft.elevation, 2101.3)
})

test('只编辑名称时保留档案海拔，移点重算，移回原坐标恢复档案值', async t => {
  const saved = { ...point, elevation: 0, is_custom: true }
  const f = form(t, saved, saved)
  f.draft.name = '改名'
  assert.equal(f.ready.value, true)
  assert.equal(f.mode.value, 'stored')
  const first = await f.call()
  first.respond(38)
  await settle()
  assert.equal(f.draft.elevation, 0)
  assert.equal(f.estimate.value.elevation, 38)
  Object.assign(f.draft, moved)
  assert.equal(f.ready.value, false)
  const second = await f.call(1)
  second.respond(2110)
  await settle()
  assert.equal(f.draft.elevation, 2110)
  Object.assign(f.draft, point)
  assert.equal(f.mode.value, 'stored')
  assert.equal(f.draft.elevation, 0)
  assert.equal(saved.elevation, 0)
})

test('旧查询即使忽略取消而晚返回，也不会覆盖新坐标的海拔', async t => {
  const f = form(t, point)
  const first = await f.call()
  Object.assign(f.draft, moved)
  assert.equal(first.signal.aborted, true)
  const second = await f.call(1)
  second.respond(2170)
  await settle()
  first.respond(31)
  await settle()
  assert.equal(f.draft.elevation, 2170)
  assert.equal(f.estimate.value.elevation, 2170)
})

test('手填海拔立即优先，移动坐标会提示核对，只有主动采用才回填估高', async t => {
  const f = form(t, point)
  const first = await f.call()
  f.draft.elevation = -2.5
  f.manual()
  assert.equal(f.ready.value, true)
  first.respond(38)
  await settle()
  assert.equal(f.draft.elevation, -2.5)
  Object.assign(f.draft, moved)
  assert.equal(f.moved.value, true)
  const second = await f.call(1)
  second.respond(2180)
  await settle()
  assert.equal(f.draft.elevation, -2.5)
  f.accept()
  assert.equal(f.draft.elevation, 2180)
  assert.equal(f.mode.value, 'auto')
})

test('缺测、离线均不写零，重试有效，手填需为范围内的有限数值', async t => {
  const f = form(t, point)
  const first = await f.call()
  first.respond(null)
  await settle()
  assert.equal(f.status.value, 'missing')
  assert.equal(f.ready.value, false)
  assert.equal(f.draft.elevation, '')
  f.retry()
  const second = await f.call(1)
  second.fail()
  await settle()
  assert.equal(f.status.value, 'error')
  assert.equal(f.ready.value, false)
  for (const value of ['', null, '0', -501, 9001, NaN]) {
    f.draft.elevation = value
    f.manual()
    assert.equal(f.ready.value, false)
  }
  f.draft.elevation = 0
  f.manual()
  assert.equal(f.ready.value, true)
  f.retry()
  const last = await f.call(2)
  last.respond(45)
  await settle()
  assert.equal(f.status.value, 'ready')
  assert.equal(f.draft.elevation, 0)
})

test('关闭表单取消请求，离开后不回填', async t => {
  const f = form(t, point)
  const first = await f.call()
  f.stop()
  assert.equal(first.signal.aborted, true)
  first.respond(88)
  await settle()
  assert.equal(f.draft.elevation, '')
})
