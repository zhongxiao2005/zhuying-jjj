import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { computed } from 'vue'
import { spots } from '../src/demo.js'
import catalog from '../../data/spots.json' with {type:'json'}
import { extraPanoramas, hasPanorama, panoramaFor, nearbyPanoramas } from '../src/preview/panoramas.js'
import { hasPhoto, localPhotos, references } from '../src/preview/photos.js'
import { reviewedTarget } from '../src/preview/fieldNotes.js'

function localAsset(url) {
  assert.match(url, /^\/(?:panoramas|photos)\//)
  assert.ok(statSync(new URL('../public' + url, import.meta.url)).size > 0)
}

test('核实目标同时校对站位、目标、证据和日期，演示目标始终不可用', () => {
  const peak = {id:7, lng:116.475,lat:39.908, name:'测试目标',approximate:false}
  const proof = {...peak,station_source:'https://example.org/site',source:'https://example.org/peak',checked:'2026-01-01'}
  const notes = {spot_id:7,lng:116.462,lat:39.909,reviewed_on:'2026-01-01',target:proof}
  const spot = {id:7,lng:notes.lng,lat:notes.lat,target_peak:peak,field_notes:notes}
  assert.equal(reviewedTarget(spot),peak)
  for (const change of [{id:9},{lng:116.47},{temporary:true},{is_custom:true},{field_notes:null},
    {target_peak:{...peak,approximate:true}},{target_peak:{...peak,name:'另一个目标'}},
    {field_notes:{...notes,target:{...proof,checked:'2026-01-02'}}},
    {field_notes:{...notes,target:{...proof,source:''}}}]) {
    assert.equal(reviewedTarget({...spot,...change}),null)
  }
  const fake = {lng:spot.lng+0.04,lat:spot.lat+0.025}
  assert.equal(reviewedTarget({...spot,target_peak:{...peak,...fake},field_notes:{...notes,target:{...proof,...fake}}}),null)
})

test('同站位全景须有已审来源和匹配的本地文件，移站、撤回或资料损坏即停用', () => {
  const pano = {id:'09_V01',url:'/panoramas/09_V01.jpg',width:4096,height:2048,relation:'同站位',
    author:'测试',license:'测试许可',source:'https://example.org/p',licenseUrl:'https://example.org/license'}
  const notes = {spot_id:9,lng:114.83,lat:39.98,reviewed_on:'2026-01-01',panorama:pano}
  const spot = {id:9,lng:notes.lng,lat:notes.lat,field_notes:notes}
  assert.equal(panoramaFor(spot),pano)
  for (const change of [{id:10},{lat:40},{temporary:true},{is_custom:true},{field_notes:null},{id:27,is_custom:true}])
    assert.equal(hasPanorama({...spot,...change}),false)
  for (const change of [{id:123},{relation:'周边参考'},{id:'09_V00',url:'/panoramas/09_V00.jpg'},
    {url:'/panoramas/10_V01.jpg'},{width:4000},{licenseUrl:null},{source:'invalid'}]) {
    assert.equal(hasPanorama({...spot,field_notes:{...notes,panorama:{...pano,...change}}}),false)
  }
})

test('附近全景排除当前机位、跨省、数据不完整和半径外的点，不扩大范围凑数', () => {
  const origin = { id:9, region:'河北', lng:114.83, lat:39.98 }
  const point = (id, km) => ({...origin, id, lat:origin.lat+km/6371*180/Math.PI})
  const candidates = [origin,point(1,20.001),point(2,19.999),{...point(3,1),region:'北京'},
    {...point(4,1),lat:null},point('pano-5',5)]
  assert.deepEqual(nearbyPanoramas(origin,candidates).map(r=>r.spot.id),['pano-5',2])
  assert.deepEqual(nearbyPanoramas(null,candidates),[])
  assert.deepEqual(nearbyPanoramas({...origin,lng:NaN},candidates),[])
})

test('附近全景只显示由近至远的前三张，完整目录的顺序保持不变', () => {
  const origin = {id:0,region:'天津',lng:117,lat:39}
  const list = [4,3,5,1,2].map(id=>({...origin,id,lng:origin.lng+id/100}))
  const rows = nearbyPanoramas(origin,list)
  assert.deepEqual(rows.map(r=>r.spot.id),[1,2,3])
  assert.ok(Math.abs(rows[0].km-0.864)<0.001)
  assert.deepEqual(list.map(s=>s.id),[4,3,5,1,2])
})

test('离线选点与机位库中的编号、坐标、筛选信息一致', () => {
  const fields = ({id,name,region,lng,lat,elevation,themes,bortle,bortle_level}) =>
    ({id,name,region,lng,lat,elevation,themes,bortle:bortle ?? bortle_level})
  assert.deepEqual(spots.map(fields),catalog.map(fields))
})

test('已发布的照片有来源，全景有独立文件与坐标，新增参考点不借用其他素材', () => {
  const ids = new Set(), panoramas = new Set()
  for (const spot of [...spots, ...extraPanoramas]) {
    assert.ok(!ids.has(String(spot.id)))
    ids.add(String(spot.id))
    assert.equal(hasPhoto(spot) || hasPanorama(spot), typeof spot.id === 'string' || spot.id < 32, spot.name)
    if (hasPhoto(spot)) {
      const ref = references.get(spot.id)
      assert.ok(ref.author && ref.scope && ref.url && ref.licenseUrl, spot.name)
      localAsset('/photos/' + spot.id + '.jpg')
    }
    if (hasPanorama(spot)) {
      const pano = panoramaFor(spot)
      assert.ok(Number.isFinite(spot.lng) && Number.isFinite(spot.lat), spot.name)
      assert.ok(pano.source && pano.author && pano.license && pano.licenseUrl, spot.name)
      assert.equal(pano.width, pano.height * 2)
      assert.ok(!panoramas.has(pano.url), spot.name)
      panoramas.add(pano.url)
      localAsset(pano.url)
    }
  }
})

test('无全景的机位不借用其他全景，本地照片导入和移除能更新入口', () => {
  const temp = { id: -100, temporary: true }
  const available = computed(() => hasPhoto(temp))
  assert.equal(available.value, false)
  localPhotos.set(temp.id, new Blob(['local']))
  assert.equal(available.value, true)
  assert.equal(hasPanorama(temp), false)
  localPhotos.delete(temp.id)
  assert.equal(available.value, false)
  assert.equal(hasPhoto(null), false)
  assert.equal(hasPanorama(null), false)
})
