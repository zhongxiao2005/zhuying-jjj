import assert from 'node:assert/strict'
import test from 'node:test'
import { radarElevation, stationOf } from '../src/station.js'

const original = { id: 1, elevation: 2303, is_custom: false }
const dem = { basis: 'dem', elevation_m: 1161.4, delta_m: -1141.6, needs_check: true }
const unknown = { basis: 'unknown', elevation_m: null, delta_m: null, needs_check: true }

test('优先使用同批预报站位，其次机位目录，保留档案原值', () => {
  const spot = Object.freeze({ ...original, station: Object.freeze(dem) })
  const station = { basis: 'dem', elevation_m: 2297, delta_m: -6, needs_check: false }
  assert.deepEqual(stationOf(spot, { station }), station)
  assert.deepEqual(stationOf(spot, { station: unknown }), unknown)
  assert.deepEqual(stationOf(spot, { terrain: { dem_elevation: 2189 } }), dem)
  assert.deepEqual(stationOf(spot, { station: { basis: 'dem', elevation_m: NaN } }), dem)
  assert.equal(spot.elevation, 2303)
})

test('旧版内置机位按地面高程计算差值，不叠加相机视高', () => {
  const terrain = { dem_elevation: dem.elevation_m, eye_height_m: 1.65 }
  assert.deepEqual(stationOf(original, { terrain, observer_elevation: 1163.05 }), dem)
  assert.deepEqual(stationOf(original), {
    basis: 'archive', elevation_m: 2303, delta_m: null, needs_check: true,
  })
  assert.equal(stationOf({ station: { basis: 'archive', elevation_m: 0 } }).needs_check, true)
})

test('高差达到正负 100 米或服务显式提示时标记，保留海拔零值', () => {
  for (const delta of [-100, -99.9, 0, 99.9, 100]) {
    const station = { basis: 'dem', elevation_m: 100 + delta, needs_check: false }
    assert.deepEqual(stationOf({ elevation: 100, station }), {
      ...station, delta_m: delta, needs_check: Math.abs(delta) >= 100,
    })
  }
  assert.equal(stationOf({ elevation: 0, station: { ...dem, elevation_m: 0, delta_m: 0 } }).needs_check, true)
  assert.equal(stationOf({ elevation: 0 }).elevation_m, 0)
})

test('自建机位始终保留手填海拔，旧版地形数据不改写楼顶站位', () => {
  const terrain = { dem_elevation: 15.3, delta_m: -244.7 }
  for (const elevation of [260, 0, -8]) {
    const station = stationOf({ is_custom: true, elevation }, { terrain })
    assert.deepEqual(station, { basis: 'custom', elevation_m: elevation, delta_m: null, needs_check: false })
  }
  assert.deepEqual(stationOf({ is_custom: true }, { terrain }), unknown)
})

test('临时点忽略占位海拔，缺测和显式零米严格区分', () => {
  for (const spot of [{ id: -1 }, { id: 0 }, { temporary: true }]) {
    assert.deepEqual(stationOf({ ...spot, elevation: 0 }), unknown)
    assert.deepEqual(stationOf(spot, { terrain: { dem_elevation: 0, delta_m: 321 } }),
      { basis: 'dem', elevation_m: 0, delta_m: null, needs_check: false })
  }
  for (const elevation of [undefined, null, NaN, Infinity, '0']) {
    assert.deepEqual(stationOf({ elevation }, { terrain: { dem_elevation: elevation } }), unknown)
  }
})

test('雷达轴取分析海拔，限制为 0 至 100，缺测不填零', () => {
  const station = stationOf({ ...original, station: dem })
  assert.equal(radarElevation(station), 1161.4 / 30)
  assert.equal(radarElevation({ elevation_m: -1 }), 0)
  assert.equal(radarElevation({ elevation_m: 1500 }), 50)
  assert.equal(radarElevation({ elevation_m: 3001 }), 100)
  assert.equal(radarElevation(unknown), null)
})
