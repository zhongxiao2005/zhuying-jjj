import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { reviewedTarget, siteReview, accessFor, stationWarning, regionWarning } from '../src/preview/fieldNotes.js'

const origin = {id:9,lng:114.83,lat:39.98}
const terrain = {
  candidate_name:'候选峰',distance_m:18694.469,azimuth_deg:103.2199,
  min_clearance_m:-174.278,obstruction_distance_m:15795.327,
}
const review = {
  status:'待核实',station_note:'待现场定位',target_note:'候选峰待核对',access_note:'请先核对通行许可',
  checked:'2026-12-22',sources:[{label:'参考出处',url:'https://example.org/site'}],terrain,
}
function site(changes = {}) {
  return {...origin,field_notes:{spot_id:origin.id,lng:origin.lng,lat:origin.lat,reviewed_on:review.checked,
    site_review:{...review,...changes}}}
}

test('核查疑点、攻略和自填难度有独立依据，未知项不以默认值计分', () => {
  const spot = {...site(), difficulty:'中等', station:{needs_check:true}}
  spot.field_notes.guide = {difficulty:'轻松'}
  assert.deepEqual(accessFor(spot),{difficulty:'未知',basis:'unknown',score:null})
  assert.equal(stationWarning(spot),'核对站位 · 查通行限制')
  assert.match(stationWarning(site({status:'有冲突'})),/站位冲突/)
  assert.equal(stationWarning({...spot,lng:115}), '核对站位')
  assert.deepEqual(accessFor({...spot,lng:115}),{difficulty:'中等',basis:'archive',score:60})
  assert.deepEqual(accessFor({...spot,is_custom:true,difficulty:'硬核'}),{difficulty:'硬核',basis:'custom',score:30})
  delete spot.field_notes.site_review
  assert.deepEqual(accessFor(spot),{difficulty:'轻松',basis:'guide',score:90})
  spot.field_notes.guide.difficulty = '未知'
  assert.deepEqual(accessFor(spot),{difficulty:'未知',basis:'guide',score:null})
  spot.field_notes.guide.access = null
  assert.deepEqual(accessFor(spot),{difficulty:'中等',basis:'archive',score:60})
  for (const empty of [null,{}, {difficulty:'constructor'}, {...spot,temporary:true}]) {
    assert.equal(accessFor(empty).score,null)
  }
})

test('地区冲突保留档案归属与已有站位提示，不替用户重分类', () => {
  const huangyaguan = Object.freeze({id:20,lng:117.3,lat:40.25,region:'天津'})
  assert.match(regionWarning(huangyaguan),/档案归入天津.*简化边界图.*北京/)
  assert.equal(stationWarning(huangyaguan),'地区待核对')
  assert.equal(stationWarning({...huangyaguan,station:{needs_check:true}}),'核对站位 · 地区待核对')
  assert.equal(regionWarning({id:2,lng:115.78,lat:40.58,region:'北京'}),'')
  const reviewed = {...site(),region:'天津', lng:116.4,lat:39.9}
  assert.match(regionWarning(reviewed),/地区待核对/)
  assert.equal(stationWarning(site()),'核对站位 · 查通行限制')
  for (const patch of [{region:'北京'}, {is_custom:true}, {temporary:true}, {lng:null}])
    assert.equal(regionWarning({...huangyaguan,...patch}),'')
})

test('站位冲突与目标冲突分别呈现，不向已核实目标传入候选峰', () => {
  assert.deepEqual(siteReview(site()),review)
  const stationConflict = siteReview(site({status:'有冲突'}))
  assert.equal(stationConflict.status,'有冲突')
  assert.deepEqual(stationConflict.terrain,terrain)
  assert.equal(siteReview(site({terrain:null})).terrain,null)
  const point = site()
  const peak = {id:9,name:'测试目标',lng:115,lat:39.9,approximate:false}
  point.target_peak = peak
  point.field_notes.target = {...peak,station_source:'https://example.org/station',
    source:'https://example.org/peak',checked:review.checked}
  assert.equal(reviewedTarget(point),null)
  delete point.field_notes.site_review
  assert.equal(reviewedTarget(point),peak)
})

test('无效剖面不显示遮挡程度或假称目标冲突，仍保留通行提醒', () => {
  for (const invalid of [
    {distance_m:0},{distance_m:NaN},{azimuth_deg:-1},{azimuth_deg:360},
    {min_clearance_m:0},{min_clearance_m:-Infinity},{min_clearance_m:'-3'},
    {min_clearance_m:-5},{min_clearance_m:-1},
    {obstruction_distance_m:0},{obstruction_distance_m:terrain.distance_m},{candidate_name:' '},
  ]) {
    const result = siteReview(site({terrain:{...terrain,...invalid}}))
    assert.equal(result.terrain,undefined)
    assert.equal(result.access_note,review.access_note)
  }
  assert.equal(siteReview(site({terrain:undefined})).terrain,undefined)
})

test('机位变更、资料撤回和无效查证日期不沿用旧站位提醒', () => {
  const selected = ref(site())
  const current = computed(() => siteReview(selected.value))
  assert.equal(current.value.access_note,review.access_note)
  for (const change of [{id:2},{lng:115},{lat:40},{is_custom:true},{temporary:true},{field_notes:null}]) {
    selected.value = {...site(),...change}
    assert.equal(current.value,null)
  }
  for (const change of [{status:'已核实'},{checked:'2026-12-23'},{checked:'2026-02-30'},
    {station_note:null},{access_note:' '},{target_note:5}]) {
    assert.equal(siteReview(site(change)),null)
  }
})
