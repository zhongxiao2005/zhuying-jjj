import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed } from 'vue'
import {
  activePhoto, addPhotos, clearPhotos, hasPhoto, localPhotos, movePhotos, photoAlbum, photoIndex,
  references, removePhoto, stepPhoto,
} from '../src/preview/photos.js'

const spot = {id:9,lng:114.83,lat:39.98}
const source = {
  id:'09_P01', src:'/photos/09_P01.jpg', title:'测试实拍', scope:'拍摄范围示例', relation:'周边参考',
  author:'摄影师', url:'https://example.org/p', license:'CC BY 4.0', licenseUrl:'https://example.org/license',
  settings:'35 mm', scene:'清晨', group:'春季', distance_km:0.75,
}
const reviewed = {
  ...spot,field_notes:{spot_id:9,lng:spot.lng,lat:spot.lat,reviewed_on:'2026-01-01',photos:[source]},
}
function file(name) {
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  return new File([data],name,{type:'image/png'})
}
function setup(t, decode) {
  const original = globalThis.createImageBitmap
  const closed = t.mock.fn()
  const codec = t.mock.fn(decode ?? (() => ({close:closed})))
  globalThis.createImageBitmap = codec
  t.after(() => {
    if (original) globalThis.createImageBitmap = original
    else delete globalThis.createImageBitmap
    for (const id of [9,27,-101,1005]) clearPhotos(id)
  })
  return {closed,codec}
}

test('空机位、不同站位、未审核或其他机位的图片不进入当前相册', () => {
  assert.deepEqual(photoAlbum(null),[])
  assert.equal(activePhoto(undefined),null)
  assert.equal(hasPhoto(null),false)
  // 移动站位应撤下所有旧照。只有补充资料错位时仍保留原有参考照。
  assert.deepEqual(photoAlbum({...reviewed,lng:spot.lng+0.001}),[])
  const other = { ...source,id:'10_P01',src:'/photos/10_P01.jpg' }
  for (const bad of [
    {...reviewed,field_notes:{...reviewed.field_notes,lng:spot.lng+0.001}},
    {...reviewed,field_notes:{...reviewed.field_notes,reviewed_on:null}},
    {...reviewed,field_notes:{...reviewed.field_notes,spot_id:10}},
    {...reviewed,field_notes:{...reviewed.field_notes,photos:[
      other,{...source,src:other.src},{...source,src:'https://example.org/09_P01.jpg'},
      {...source,src:'/photos/09_P01.foo.jpg'},{...source,url:'javascript:alert(0)'},
      {...source,relation:'同站位'},{...source,relation:'全景'},
    ]}},
  ]) assert.deepEqual(photoAlbum(bad).map(p=>p.src),['/photos/9.jpg'])
  assert.equal(hasPhoto({...reviewed,is_custom:true}),false)
})

test('多图机位保留旧底片，切换和撤回照片后仍按作品匹配序号、署名和拍摄范围', t => {
  setup(t)
  const p2 = {...source,id:'09_P02',src:'/photos/09_P02.jpg',url:'https://example.org/a'}
  const p3 = {...source,id:'09_P03',src:'/photos/09_P03.jpg',url:'https://example.org/b',
    author:'另一位摄影师',relation:'同景区',distance_km:null}
  const withPhotos = (...photos) => ({...spot,field_notes:{...reviewed.field_notes,photos}})
  const full = withPhotos(p2,p3)
  assert.deepEqual(photoAlbum(full).map(p => p.src),['/photos/9.jpg',p2.src,p3.src])
  stepPhoto(full,1)
  assert.equal(activePhoto({...full}).src,p2.src)
  stepPhoto(full,1)
  const reduced = withPhotos(p3)
  assert.equal(photoIndex(reduced),1)
  assert.deepEqual(activePhoto(reduced),{...p3,locationLabel:'同景区'})
  assert.equal(activePhoto(spot).src,'/photos/9.jpg')
  assert.equal(activePhoto({id:2}).src,'/photos/2.jpg')
  stepPhoto(reduced,1)
  assert.equal(activePhoto(full).src,'/photos/9.jpg')
  assert.equal(activePhoto(full).settings,undefined)
})

test('原有参考照与已审照片链接的中文编码不同，仍只显示一次同一作品', () => {
  const id = 1, lng = 115.5, lat = 39.98
  const p = {...source,id:'01_P01',src:'/photos/01_P01.jpg',url:decodeURI(references.get(id).url)}
  const site = {id,lng,lat,field_notes:{spot_id:id,lng,lat,reviewed_on:'2026-01-01',photos:[p]}}
  assert.deepEqual(photoAlbum(site).map(x => x.src),[p.src])
})

test('已审实拍和原有参考照并存，参数、来源和站位范围随切换更新', t => {
  setup(t)
  assert.deepEqual(activePhoto(reviewed),{...source,locationLabel:'周边参考 · 距站位约 0.75 km'})
  assert.equal(photoAlbum(reviewed).length,2)
  stepPhoto(reviewed,-1)
  assert.equal(activePhoto(reviewed).src,'/photos/9.jpg')
  assert.match(activePhoto(reviewed).locationLabel,/13\.8 km/)
  removePhoto(reviewed)
  assert.equal(photoAlbum(reviewed).length,2)
  stepPhoto(reviewed,1)
  assert.equal(activePhoto(reviewed).group,'春季')
})

test('多张自选在两个视图保持同一张，逐张移除恢复内置底片，文件从不上传', async t => {
  const {closed} = setup(t)
  const network = t.mock.method(globalThis,'fetch',() => { throw Error('不应联网') })
  const detail = computed(() => activePhoto(spot))
  const gallery = computed(() => activePhoto({...spot}))
  const a = file('A.png'), b = file('B.png')
  await addPhotos(spot,[a,b])
  assert.deepEqual(photoAlbum(spot).map(p=>p.file?.name ?? p.src),['A.png','B.png','/photos/9.jpg'])
  assert.equal(detail.value.file,a)
  stepPhoto(spot,1)
  assert.equal(gallery.value.file,b)
  stepPhoto(spot,1)
  assert.equal(detail.value.src,'/photos/9.jpg')
  stepPhoto(spot,-1)
  removePhoto(spot)
  assert.equal(gallery.value.file,a)
  removePhoto(spot)
  assert.equal(detail.value.src,'/photos/9.jpg')
  assert.equal(localPhotos.has(spot.id),false)
  assert.equal(closed.mock.callCount(),2)
  assert.equal(network.mock.callCount(),0)
})

test('临时点转为正式机位时保留顺序与选择，清除相册不会借用另一个机位的素材', async t => {
  setup(t)
  const from = {id:-101,temporary:true}, to = {id:1005,is_custom:true}
  localPhotos.set(from.id,new Blob(['legacy']))
  assert.ok(activePhoto(from).file instanceof Blob)
  await addPhotos(from,[file('B.png')])
  movePhotos(from.id,to.id)
  assert.equal(hasPhoto(from),false)
  assert.equal(photoIndex(to),1)
  assert.equal(activePhoto(to).file.name,'B.png')
  clearPhotos(to.id)
  assert.equal(hasPhoto(to),false)
  assert.equal(activePhoto(to),null)
  // 已有全景的地点也允许添加普通照片。
  await addPhotos({id:27},[file('P.png')])
  assert.equal(activePhoto({id:27}).file.name,'P.png')
})

test('超量、超重、超像素和损坏文件在解码前拒绝，已有相册保持不变', async t => {
  const {codec} = setup(t)
  const existing = file('A.png')
  localPhotos.set(spot.id,existing)
  const heavy = Object.defineProperty(file('heavy.png'),'size',{value:20*1024*1024+1})
  await assert.rejects(addPhotos(spot,Array(8).fill(existing)),/8 张/)
  await assert.rejects(addPhotos(spot,[heavy]),/20 MB/)
  await assert.rejects(addPhotos(spot,[new Blob()]),/非空/)
  await assert.rejects(addPhotos(spot,[new Blob(['broken'])]),/静态/)
  for (const [width,height] of [[12001,1],[8000,6000]]) {
    const header = Buffer.from(await existing.arrayBuffer())
    header.writeUInt32BE(width,16)
    header.writeUInt32BE(height,20)
    await assert.rejects(addPhotos(spot,[new Blob([header])]),/3200 万像素/)
  }
  assert.equal(codec.mock.callCount(),0)
  assert.equal(activePhoto(spot).file,existing)
})

test('第二张失败不会留下半批，取消正在解码的导入时也会释放位图', async t => {
  const controller = new AbortController()
  const close = t.mock.fn()
  setup(t, file => {
    if (file.name === 'bad.png') throw Error('损坏')
    if (file.name === 'stop.png') controller.abort()
    return {close}
  })
  await assert.rejects(addPhotos(spot,[file('A.png'),file('bad.png')]),/解码失败/)
  assert.equal(localPhotos.has(spot.id),false)
  await assert.rejects(addPhotos(spot,[file('stop.png')],controller.signal),{name:'AbortError'})
  assert.equal(localPhotos.has(spot.id),false)
  assert.equal(close.mock.callCount(),2)
})
