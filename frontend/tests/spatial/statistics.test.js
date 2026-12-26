import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import notes from '../../../data/field-notes.json' with {type:'json'}
import { spots } from '../../src/demo.js'
import { describe, csv, geojson } from '../../src/spatial/statistics.js'

for (const {id,input,expected} of fixture.cases.filter(c=>c.id.startsWith('S4'))) {
  const selected = input.ids ? input.ids.map(key=>spots.find(s=>s.id===key)) : spots
  test(id, () => {
    const {records,region,themes,levels,elevation,media} = describe(selected,true)
    assert.equal(records.length,expected.count)
    assert.deepEqual(region,expected.region)
    assert.deepEqual(themes,expected.themes)
    assert.deepEqual(levels,expected.bortle_B1_to_B9)
    if (elevation.mean!=null) elevation.mean = +elevation.mean.toFixed(2)
    assert.deepEqual(elevation,expected.elevation_m)
    assert.deepEqual(media,expected.offline_demo)
    assert.equal(records.length>0,expected.export_enabled)
    assert.ok(records.every(r=>r.has_online_panorama===null))
    assert.ok(geojson(records).features.every(f=>f.properties.has_online_panorama===null))
    assert.ok(csv(records).trimEnd().split('\r\n').slice(1).every(line=>line.endsWith(',')))
    if (expected.point_7) {
      const {features} = geojson(records)
      assert.deepEqual(features.map(f=>f.properties.id),expected.geojson_ids)
      assert.deepEqual(features.find(f=>f.properties.id===7).geometry.coordinates,expected.point_7)
    }
  })
  test(id + ' 公开资料按机位去重，外站参考不计入站内全景', () => {
    const {records,media} = describe(selected.map(s=>({...s, field_notes:notes.find(n=>n.spot_id===s.id)})))
    assert.equal(records.length,expected.count)
    assert.deepEqual(media,expected.api_catalog)
    const exported = geojson(records).features.map(f=>f.properties)
    assert.deepEqual(exported.filter(r=>r.has_online_panorama).map(r=>r.id).sort((a,b)=>a-b),expected.online_panorama_ids)
    assert.ok(exported.every(r=>!(r.has_panorama && r.has_online_panorama)))
    assert.doesNotMatch(csv(records), /https?:\/\//)
    assert.doesNotMatch(JSON.stringify(exported), /https?:\/\//)
  })
}
test('0 米、缺失值和重复题材，不计私有素材',()=>{
  const sample = [0,undefined,NaN,10,null,''].map((elevation,id)=>({
    ...spots[0],id,elevation,is_custom:true,themes:['x','x'],photo:'private',has_photo:true,
  }))
  const {themes,elevation,media,records} = describe(sample)
  assert.deepEqual(elevation,{min:0,max:10,mean:5,missing:4})
  assert.deepEqual(themes,{x:6})
  assert.equal(media.covered_unique,0)
  assert.ok(!csv(records).includes('private'))
})
test('CSV 引号、逗号、换行、公式，GeoJSON 属性白名单',()=>{
  for (const prefix of ['=','  +','\t-','\n@','\u200b=','＝']) {
    const name = prefix+'a,"b"\nc'
    const {records} = describe([{...spots[0],name,elevation:-5,notes:'secret',themes:['@x','y']}])
    const text = csv(records)
    assert.ok(text.startsWith('\ufeffid,name,region,lng,lat,elevation,bortle,themes,'))
    assert.ok(text.includes("\"'"+prefix+'a,""b""\nc"'))
    assert.ok(text.includes(',-5,'))
    assert.ok(text.includes("\"'@x、y\""))
    assert.ok(!text.includes('secret'))
    const {properties} = geojson([{...records[0],notes:'secret'}]).features[0]
    assert.deepEqual(properties.themes,['@x','y'])
    assert.equal(properties.name,name)
    assert.ok(!Object.hasOwn(properties,'notes'))
  }
})
