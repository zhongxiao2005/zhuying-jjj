import { test } from 'node:test'
import assert from 'node:assert/strict'
import { regionAt } from '../src/regionalLayers.js'
import regions from '../src/preview/regions.json' with { type: 'json' }
import { beijing, beijingBounds, placeLabels } from '../src/beijing.js'
import { labStyle } from '../src/spatial/base.js'

test('调试页遮罩、影像边界和主图地名共用北京市界', () => {
  const {sources} = labStyle()
  assert.deepEqual(beijingBounds,[115.423411,39.442758,117.514583,41.0608])
  assert.deepEqual(sources.terrain.bounds,beijingBounds)
  assert.deepEqual(sources.borders.data,beijing)
  assert.deepEqual(sources.mask.data.geometry.coordinates.slice(1),
    beijing.geometry.coordinates.map(([ring])=>ring.toReversed()))
  for (const [name,x,y] of placeLabels) assert.equal(regionAt(x,y),'北京',name)
})

test('北京是唯一轮廓，所有顶点均可取点，区外相距百万分之一度仍须拒绝', () => {
  assert.equal(regions.features.length,1)
  const [outline] = regions.features
  assert.equal(outline.properties.adcode,110000)
  for (const [outer] of outline.geometry.coordinates) {
    for (const point of outer) assert.equal(regionAt(...point),'北京',String(point))
  }
  assert.equal(regionAt(116.677920,40.9734),'北京')
  assert.equal(regionAt(116.677921,40.9734),'北京')
  assert.equal(regionAt(116.677922,40.9734),null)
})

test('北京城区与远郊可选，津冀和北京外接矩形内的市外点不可选', () => {
  for (const point of [[116.4,39.904],[115.5,39.98],[117.223901,40.375538]])
    assert.equal(regionAt(...point),'北京')
  for (const point of [[117.185,39.154],[114.51,38.04],[116.634261,39.5340509],[117.5,41]])
    assert.equal(regionAt(...point),null)
})

test('无效值与非数值经纬度不会被吸附到边界', () => {
  for (const invalid of [null,undefined,'116.4',NaN,Infinity,-Infinity]) {
    assert.equal(regionAt(invalid,39.9),null)
    assert.equal(regionAt(116.4,invalid),null)
  }
})
