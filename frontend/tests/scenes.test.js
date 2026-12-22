import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { computed } from 'vue'
import { spots } from '../src/demo.js'
import { extraPanoramas, hasPanorama, panoramaFor, nearbyPanoramas } from '../src/preview/panoramas.js'
import { hasPhoto, localPhotos, references } from '../src/preview/photos.js'

function localAsset(url) {
  assert.match(url, /^\/(?:panoramas|photos)\//)
  assert.ok(statSync(new URL('../public' + url, import.meta.url)).size > 0)
}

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

test('目录覆盖全部内置机位，单张照片有来源，全景有独立文件与坐标', () => {
  const ids = new Set(), panoramas = new Set()
  for (const spot of [...spots, ...extraPanoramas]) {
    assert.ok(!ids.has(String(spot.id)))
    ids.add(String(spot.id))
    assert.ok(hasPhoto(spot) || hasPanorama(spot), spot.name)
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
