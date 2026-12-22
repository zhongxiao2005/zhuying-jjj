import { shallowReactive } from 'vue'
import { photoSize } from './panoramaInput.js'
import { referencePhoto, reviewedPhotos } from './publishedMedia.js'
export { references } from './publishedMedia.js'

// 自选文件仅保留在当前页面。选择位置按机位共享，详情卡和目录切换时同步。
export const localPhotos = shallowReactive(new Map())
const selected = shallowReactive(new Map())
const localFiles = id => {
  const value = localPhotos.get(id)
  return value instanceof Blob ? [value] : value ?? []
}
// 下列距离来自素材整理记录，未对当前机位与原片定位做同点核验。
export const distances = { 5:'约 21 km', 8:'约 1 km', 9:'约 13.8 km', 10:'约 1.3 km', 11:'约 1.2 km', 13:'约 0.15 km' }
export function photoLocation(id) {
  if ([22,23,25].includes(id)) return '素材记录 · 原片标注位置，未确认同一机位'
  if (id === 26) return '素材记录 · 古迹位置，拍摄点待核对'
  return distances[id] ? '素材记录 · 距示例点' + distances[id] + '，仅供参考' : '景区参考 · 未确认同一机位'
}

function sourcePage(url) {
  // Commons 同一作品页可能同时有中文和百分号编码的写法。
  try { return new URL(url).href } catch { return url }
}

export function photoAlbum(spot) {
  if (!spot) return []
  const images = localFiles(spot.id).map(file => ({
    file, title:file.name || '自选照片', scope:'本地实拍', locationLabel:'位置和朝向由你核对',
  }))
  const published = reviewedPhotos(spot)
  const ref = referencePhoto(spot)
  // 首批沿用原库的 P01，补充 P02 和 P03。若回传中也有同一作品，优先使用已审资料。
  if (ref && !published.some(p => sourcePage(p.url) === sourcePage(ref.url))) {
    const original = {...ref, src:'/photos/' + spot.id + '.jpg', locationLabel:photoLocation(spot.id)}
    if (published.some(p => p.id.endsWith('_P01'))) published.push(original)
    else published.unshift(original)
  }
  return images.concat(published)
}

export function hasPhoto(spot) { return photoAlbum(spot).length > 0 }
export function photoIndex(spot, album = photoAlbum(spot)) {
  // 刷新审核资料时，前一张被撤下不应让当前选片也跳号。自选照片始终在最前。
  const choice = selected.get(spot?.id)
  if (typeof choice === 'string') return Math.max(0,album.findIndex(p => p.src === choice))
  return album[choice]?.file ? choice : 0
}
export function activePhoto(spot) {
  const album = photoAlbum(spot)
  return album[photoIndex(spot,album)] ?? null
}
export function stepPhoto(spot, step) {
  const album = photoAlbum(spot)
  if (album.length < 2) return
  const index = (photoIndex(spot,album) + step + album.length) % album.length
  selected.set(spot.id, album[index].src ?? index)
}
export function clearPhotos(id) {
  localPhotos.delete(id)
  selected.delete(id)
}
export function movePhotos(fromId,toId) {
  if (fromId === toId || !localPhotos.has(fromId)) return
  const index = selected.get(fromId) ?? 0
  localPhotos.set(toId,localPhotos.get(fromId))
  selected.set(toId,index)
  clearPhotos(fromId)
}
export function removePhoto(spot) {
  const files = [...localFiles(spot.id)]
  const index = photoIndex(spot)
  if (index >= files.length) return
  files.splice(index,1)
  if (!files.length) return clearPhotos(spot.id)
  localPhotos.set(spot.id,files)
  selected.set(spot.id,Math.min(index,files.length-1))
}

// 先限数量、字节和像素，再逐张试解码缩略图。整批通过后才改相册。
export async function addPhotos(spot, files, signal) {
  if (!files.length) return
  const id = spot.id
  const original = localPhotos.get(id)
  const current = localFiles(id)
  if (current.length + files.length > 8) throw new Error('每个机位最多自选 8 张照片')
  for (const file of files) {
    if (!(file instanceof Blob) || !file.size) throw new Error('请选择非空照片')
    if (file.size > 20 * 1024 * 1024) throw new Error('每张照片不能超过 20 MB')
  }
  for (const file of files) {
    signal?.throwIfAborted()
    const {width,height} = await photoSize(file)
    signal?.throwIfAborted()
    if (width * height > 32_000_000 || Math.max(width,height) > 12000) {
      throw new Error('照片不能超过 3200 万像素，长边最多 12000 像素')
    }
    let image
    try {
      image = await createImageBitmap(file,{resizeWidth:128,resizeHeight:128})
    } catch {
      throw new Error('照片解码失败，请重新导出后再选择')
    } finally {
      image?.close()
    }
  }
  signal?.throwIfAborted()
  if (id !== spot.id || original !== localPhotos.get(id)) throw new Error('机位或相册已变化，请重新选择')
  localPhotos.set(id,[...current,...files])
  selected.set(id,current.length)
}
