import { test } from 'node:test'
import assert from 'node:assert/strict'
import { regionAt } from '../src/regionalLayers.js'
import regions from '../src/preview/regions.json' with { type: 'json' }

// 固定点已与本机 PostGIS 的 ST_Covers 结果核对。判区顺序为全域、北京、天津、河北。
test('外轮廓和离岛的每个顶点都能取点，区外相距百万分之一度仍须拒绝', () => {
  const outline = regions.features.find(f => f.properties.name === '京津冀')
  for (const [outer] of outline.geometry.coordinates) {
    for (const point of outer) assert.ok(regionAt(...point),String(point))
  }
  for (const [x,y,dy] of [[118.050864,39.200112,1e-6],[118.640005,39.042306,1e-6],[118.869446,39.142733,-1e-6]]) {
    assert.equal(regionAt(x,y),'河北')
    assert.equal(regionAt(x,y+dy),'河北')
    assert.equal(regionAt(x,y-dy),null)
  }
})

test('省界顶点及水平和垂直边段计入对应地区，不扩大到边界两侧', () => {
  assert.equal(regionAt(117.223901,40.375538),'北京')
  assert.equal(regionAt(117.805291,39.373299),'天津')
  assert.equal(regionAt(116.677921,40.9734),'北京')
  assert.equal(regionAt(116.677922,40.9734),'河北')
  assert.equal(regionAt(117.062,38.635708),'天津')
  assert.equal(regionAt(117.062,38.635707),'河北')
})

test('天津内洞边界仍属天津，洞内归河北，重合省界优先判北京', () => {
  const hole = regions.features.find(f => f.properties.name === '天津').geometry.coordinates[1]
  for (const point of hole) assert.equal(regionAt(...point),'天津',String(point))
  assert.equal(regionAt(117.692205,39.357959),'河北')
  assert.equal(regionAt(117.692203,39.357959),'天津')
  assert.equal(regionAt(117.393723,40.221663),'北京')
  assert.equal(regionAt(117.639027,38.626714),null)
})

test('无效值与非数值经纬度不会被吸附到边界', () => {
  for (const invalid of [null,undefined,'116.4',NaN,Infinity,-Infinity]) {
    assert.equal(regionAt(invalid,39.9),null)
    assert.equal(regionAt(116.4,invalid),null)
  }
})
