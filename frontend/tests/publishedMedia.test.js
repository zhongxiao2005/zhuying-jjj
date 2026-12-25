import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { spots } from '../src/demo.js'
import { publishedMedia } from '../src/preview/publishedMedia.js'
import { hasPhoto, photoAlbum, localPhotos, clearPhotos } from '../src/preview/photos.js'
import { hasPanorama, extraPanoramas, setLocalPanorama, removeLocalPanorama } from '../src/preview/panoramas.js'
import notes from '../../data/field-notes.json' with { type: 'json' }

const flags = (has_photo = false, has_panorama = false, has_online_panorama = false) =>
  ({ has_photo, has_panorama, has_online_panorama })
const catalog = spots.map(s => ({...s, field_notes:notes.find(n => n.spot_id === s.id)}))
const nine = catalog.find(s => s.id === 9)
const panorama = {id:'09_V01', url:'/panoramas/09_V01.jpg', relation:'同站位', width:4096, height:2048,
  author:'测试',license:'测试许可',source:'https://example.org/p',licenseUrl:'https://example.org/license'}

test('按机位统计已发布素材，外链与站内全景分开，实拍有多张只计一个机位', () => {
  const media = catalog.map(publishedMedia)
  assert.equal(media.filter(m => m.has_photo).length,26)
  assert.equal(media.filter(m => m.has_panorama).length,3)
  assert.deepEqual(catalog.filter(s => publishedMedia(s).has_online_panorama).map(s => s.id),
    [...Array.from({length:26}, (_, i) => i+1),30,31])
  assert.ok(media.every(m => m.has_online_panorama !== m.has_panorama))
  for (const s of catalog.filter(s => [30,31].includes(s.id))) {
    assert.deepEqual(publishedMedia(s),flags(false,false,true))
  }
  assert.deepEqual(catalog.filter(s => [6,7,27,28].includes(s.id)).map(publishedMedia),
    [flags(true,false,true),flags(true,false,true),flags(false,true),flags(false,true)])
  assert.equal(photoAlbum(nine).length,3)
  assert.deepEqual(publishedMedia(nine),flags(true,false,true))
  for (const item of extraPanoramas) {
    assert.equal(hasPanorama(item),true)
    assert.deepEqual(publishedMedia(item),flags())
  }
})

test('自选照片和自选全景不改变统计或泄露文件，临时点与自建点不借用内置素材', t => {
  const park = {id:27}
  localPhotos.set(park.id,new Blob(['private']))
  setLocalPanorama(nine,{file:new Blob(['private'])})
  t.after(() => { clearPhotos(park.id); removeLocalPanorama(nine) })
  assert.equal(hasPhoto(park),true)
  assert.equal(hasPanorama(nine),true)
  assert.deepEqual(publishedMedia(park),flags(false,true))
  assert.deepEqual(publishedMedia(nine),flags(true,false,true))
  for (const s of [null,undefined,{}, {id:'27'}, {...nine,temporary:true}, {...nine,is_custom:true},
    {...park,is_custom:true}, {...park,temporary:true}]) assert.deepEqual(publishedMedia(s),flags())
})

test('仅传编号仍可查内置目录，坐标缺项或移站时同步撤下底片和全景', () => {
  for (const spot of catalog) {
    assert.deepEqual(publishedMedia({id:spot.id}),flags(hasPhoto(spot),hasPanorama(spot)))
    for (const patch of [{lng:spot.lng+0.001},{lat:spot.lat+0.001},{lat:null},{lng:undefined}]) {
      const moved = {...spot,...patch}
      assert.deepEqual(publishedMedia(moved),flags())
      assert.equal(hasPhoto(moved),false)
      assert.equal(hasPanorama(moved),false)
    }
  }
})

test('同一机位允许三种素材并存。重新核实移站后的资料时只计新附件，撤回后即时失效', () => {
  const lng = nine.lng + 0.01
  const site = ref({...nine,lng,field_notes:{...nine.field_notes,lng,panorama}})
  const media = computed(() => publishedMedia(site.value))
  assert.deepEqual(media.value,flags(true,true,true))
  assert.deepEqual(photoAlbum(site.value).map(p => p.src),['/photos/09_P02.jpg','/photos/09_P03.jpg'])
  site.value.field_notes.photos = []
  assert.deepEqual(media.value,flags(false,true,true))
  site.value.field_notes.panorama.relation = '同景区'
  assert.deepEqual(media.value,flags(false,false,true))
  site.value.field_notes = null
  assert.deepEqual(media.value,flags())
})
