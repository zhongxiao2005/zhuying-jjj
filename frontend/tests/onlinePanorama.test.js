import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { onlinePanorama } from '../src/preview/fieldNotes.js'
import { hasPanorama, panoramaFor, removeLocalPanorama, setLocalPanorama } from '../src/preview/panoramas.js'

const link = {title:'入口', author:'测试作者', url:'https://www.720yun.com/vr/Abcd1234',
  relation:'周边参考', checked:'2026-12-02', note:'仅为入口示意'}
const point = {id:9, lng:114.83, lat:39.98}
const site = (changes = {}) => ({...point,field_notes:{
  spot_id:point.id, lng:point.lng, lat:point.lat, reviewed_on:'2026-12-22',
  online_panorama:{...link,...changes},
}})

test('景区作品页保留指定场景，仅允许 720 云的两种作品地址', () => {
  for (const url of [link.url,'https://www.720yun.com/t/12vkz7p7rd9?scene_id=81275544']) {
    for (const relation of ['同景区','周边参考','位置未知']) {
      assert.deepEqual(onlinePanorama(site({url,relation})),{...link,url,relation})
    }
  }
  for (const url of [
    undefined,null,[link.url],'javascript:alert(1)','http://www.720yun.com/vr/A','//www.720yun.com/vr/A',
    'https://www.720yun.com.evil.test/vr/A','https://www.720yun.com@evil.test/t/A',
    'https://www.720yun.com/vr/','https://www.720yun.com/bbs/abc','https://www.720yun.com/t/a%20b',
    link.url + '\n',link.url + ' ',link.url + '/more',link.url + '#abc',link.url + '?scene_id=abc',
    link.url + '?scene_id=12&next=3',link.url + '?scene_id=',
  ]) assert.equal(onlinePanorama(site({url})),null,String(url))
})

test('站位改变、资料撤回或来源有缺口时关闭外链，不呈现上一机位的作品', () => {
  const spot = ref(site())
  const current = computed(() => onlinePanorama(spot.value))
  assert.deepEqual(current.value,link)
  for (const change of [{id:1},{lat:40},{lng:114.84},{is_custom:true},{temporary:true},{field_notes:null}]) {
    spot.value = {...site(),...change}
    assert.equal(current.value,null)
  }
  for (const change of [{title:''},{note:' '},{author:null},{checked:'2026-12-23'},
    {checked:'20261202'},{relation:'同站位'},{relation:'其他'}]) {
    assert.equal(onlinePanorama(site(change)),null)
  }
})

test('站外作品不算本站位全景，导入和移除自选全景都保留景区入口', () => {
  const spot = site()
  assert.equal(hasPanorama(spot),false)
  const local = {file:new Blob(['local'])}
  setLocalPanorama(spot, local)
  assert.equal(panoramaFor(spot).file,local.file)
  assert.deepEqual(onlinePanorama(spot),link)
  removeLocalPanorama(spot)
  assert.equal(hasPanorama(spot),false)
  assert.deepEqual(onlinePanorama(spot),link)
})
