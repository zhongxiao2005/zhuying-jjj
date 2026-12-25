import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { onlinePanorama, panoramaSource } from '../src/preview/fieldNotes.js'
import { hasPanorama, panoramaFor, removeLocalPanorama, setLocalPanorama } from '../src/preview/panoramas.js'

const link = {title:'入口', author:'测试作者', url:'https://www.720yun.com/vr/Abcd1234',
  relation:'周边参考', checked:'2026-12-02', note:'仅为入口示意'}
const point = {id:9, lng:114.83, lat:39.98}
const site = (changes = {}) => ({...point,field_notes:{
  spot_id:point.id, lng:point.lng, lat:point.lat, reviewed_on:'2026-12-22',
  online_panorama:{...link,...changes},
}})

test('仅接受核验平台的 HTTPS 作品页，保留场景参数，天空之城走原站', () => {
  for (const [url, name, inline] of [
    [link.url, '720云', true],
    ['https://www.720yun.com/t/test123?scene_id=125', '720云', true],
    ['https://www.skypixel.com/photo360s/demo-1', '天空之城', false],
    ['https://www.qkk.cn/vr/101/199/?startscene=scene1012', '去看看', true],
    ['https://www.qkk.cn/vr/101/29/', '去看看', true],
    ['https://9kvr.cn/tour/index?id=6781df12e00fd38', '芊云全景', true],
    ['https://f683ew1y5.wasee.com/wt/f683ew1y5', '蛙色全景', true],
  ]) {
    assert.equal(panoramaSource(url).name, name)
    assert.equal(panoramaSource(url).inline, inline)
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
    'https://www.qkk.cn/vr/101/48/?startscene=scene123&next=a',
    'https://www.qkk.cn.evil.example/vr/101/48/', 'https://www.qkk.cn/vr/101/../',
    'https://example.wasee.com/wt/f683ew1y5','https://f683ew1y5.wasee.com/wt/other',
    'https://9kvr.cn/tour/index?id=6781df12e00fd38#fragment',
    'https://www.skypixel.com/photo360s/a?next=/b','https://www.skypixel.com/photo360s/a%2Fb',
    'https://www.skypixel.com/photo360s/a--b','https://www.skypixel.com/users/1',
  ]) {
    assert.equal(panoramaSource(url),null,String(url))
    assert.equal(onlinePanorama(site({url})),null,String(url))
  }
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
    {checked:'20261202'},{checked:'2026-02-30'},{relation:'同站位'},{relation:'其他'}]) {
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
