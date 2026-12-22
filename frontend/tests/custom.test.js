import assert from 'node:assert/strict'
import test from 'node:test'
import { deleteSpot, saveSpot, updateSpot } from '../src/api.js'

const properties = {
  name: '北门', lng: 116.395, lat: 39.901, elevation: 35, region: '北京',
  themes: ['日出', '古建'], bortle_level: 6, difficulty: '轻松', description: '步行抵达', target_peak_id: 6,
}
const local = { file: new Blob(['photo']), panorama: 'panorama', online: true, target: '目标', temporary: false }
const spot = { ...properties, ...local, id: 1001, is_custom: true, revision: '456', bortle: 6 }
const path = '/api/spots/1001?revision=456'

function feature(fields) {
  return { type: 'Feature', properties: { ...fields, id: 1001, revision: '457', is_custom: true },
    geometry: { type: 'Point', coordinates: [fields.lng, fields.lat, fields.elevation] } }
}

test('新增只传白名单字段，多题材、难度、简介与关联目标正确保存', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'POST')
    assert.equal(url, '/api/spots')
    assert.deepEqual(JSON.parse(options.body), properties)
    return Response.json(feature(properties), { status: 201 })
  })
  const result = await saveSpot(spot)
  assert.equal(result.revision, '457')
  assert.equal(result.bortle, 6)
})

test('编辑传原始版本，保留未改字段，允许显式解绑目标，结果包含新版本', async t => {
  const changes = { name: '南门', lng: 116.4, lat: 39.9, elevation: 0, bortle: 9, target_peak_id: null }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'PUT')
    assert.equal(url, path)
    const body = JSON.parse(options.body)
    const { bortle, ...other } = changes
    assert.deepEqual(body, { ...properties, ...other, bortle_level: bortle })
    return Response.json(feature(body))
  })
  const saved = await updateSpot(spot, { ...changes, ...local, id: 1, revision: '999' })
  assert.equal(saved.revision, '457')
  assert.equal(saved.bortle, 9)
  assert.equal(saved.lng, changes.lng)
  assert.equal(saved.target_peak_id, null)
  assert.equal(spot.name, '北门')
})

test('删除只发送机位编号、版本与确认参数', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'DELETE')
    assert.equal(url, path + '&confirm=true')
    assert.equal(options.body, undefined)
    return Response.json({ id: 1001, deleted: true })
  })
  assert.deepEqual(await deleteSpot(spot), { id: 1001, deleted: true })
})

test('前端阻止操作内置、临时和版本缺失的机位', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('不应发出请求'))
  for (const invalid of [{ is_custom: false }, { temporary: true }, { id: -1 },
    { revision: null }, { revision: '12&confirm=true' }]) {
    const invalidSpot = { ...spot, ...invalid }
    await assert.rejects(updateSpot(invalidSpot, properties), /自建机位|机位版本号/)
    await assert.rejects(deleteSpot(invalidSpot), /自建机位|机位版本号/)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('旧版本操作原样返回冲突信息，不自动换版本重试', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    Response.json({ detail: '机位已被修改，请刷新' }, { status: 409 }))
  const conflict = { status: 409, message: '机位已被修改，请刷新' }
  await assert.rejects(updateSpot(spot, properties), conflict)
  await assert.rejects(deleteSpot(spot), conflict)
  assert.equal(fetch.mock.callCount(), 2)
})
