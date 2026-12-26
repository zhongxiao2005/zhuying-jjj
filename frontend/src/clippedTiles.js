import { addProtocol } from 'maplibre-gl'
import { tileCoverage } from './tileCoverage.js'

const arcgis = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/'
const eox = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/'
export const eoxCredit = '<a href="https://cloudless.eox.at/">EOxCloudless</a> by <a href="https://maps.eox.at/">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2025) · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a>'
let pack

// 这个小包只读取一次，所有缩放级别共享。无需预先解码每一个机位的照片。
async function loadPack() {
  const r = await fetch('/terrain/eox-2025.bin', { signal: AbortSignal.timeout(5000) })
  if (!r.ok) throw Error('本地卫星底图不可用')
  const data = await r.arrayBuffer()
  const length = new DataView(data).getUint32(0, true)
  const tiles = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length)))
  return (z,x,y) => {
    const entry = tiles[z + '/' + x + '/' + y]
    return entry && new Blob([new Uint8Array(data, 4 + length + entry[0], entry[1])], { type:'image/jpeg' })
  }
}
function localImages() {
  return pack ??= loadPack().catch(err => { pack = null; throw err })
}

function clip(ctx,tile) {
  ctx.beginPath()
  for (const polygon of tile.features) {
    for (const ring of polygon.geometry) {
      for (const [i,[u,v]] of ring.entries()) {
        if (i === 0) ctx.moveTo(u/16,v/16)
        else ctx.lineTo(u/16,v/16)
      }
      ctx.closePath()
    }
  }
  ctx.clip('evenodd')
}
async function decode(blob,signal) {
  signal?.throwIfAborted()
  const image = await createImageBitmap(blob)
  if (signal?.aborted || image.width !== 256 || image.height !== 256) {
    image.close()
    signal?.throwIfAborted()
    throw Error('卫星图块尺寸异常')
  }
  return image
}
async function draw(ctx,blob,signal,...args) {
  const image = await decode(blob,signal)
  try { ctx.drawImage(image,...args) } finally { image.close() }
}

// 同一 z8 母图最多可供 256 张 z12 子图裁取。只复用画布采样源，交给地图的位图仍独立。
const parents = new Map()
const parentLimit = 12 // 256 × 256 × 4 × 12 ≈ 3 MiB，正在解码或绘制的图用完再淘汰。
async function drawParent(ctx,get,x,y,signal,...args) {
  signal.throwIfAborted()
  const key = x + '/' + y
  let entry = parents.get(key)
  if (!entry) {
    const blob = get(8,x,y)
    if (!blob) return
    // 子图取消只影响自己，不能中止其他子图共用的解码。
    entry = { pending:decode(blob), readers:0 }
  } else parents.delete(key)
  parents.set(key,entry)
  entry.readers++
  try {
    entry.image ??= await entry.pending
    signal.throwIfAborted()
    ctx.drawImage(entry.image,...args)
  } finally {
    entry.readers--
    if (!entry.readers && !entry.image) parents.delete(key)
    if (parents.size > parentLimit) {
      for (const [oldest,item] of parents) {
        if (item.readers) continue
        item.image.close()
        parents.delete(oldest)
        break
      }
    }
  }
}

async function paintLocal(ctx,get,z,x,y,signal) {
  const scale = 2**(8-z)
  // 远景拼成低级瓦片，近景无本地细图时精确裁取母瓦片，避免空白或坐标错位。
  for (let i=Math.max(208,Math.floor(x*scale)); i<Math.min(214,(x+1)*scale); i++) {
    for (let j=Math.max(94,Math.floor(y*scale)); j<Math.min(101,(y+1)*scale); j++) {
      if (!tileCoverage(8,i,j)) continue
      await drawParent(ctx,get,i,j,signal,(i/scale-x)*256,(j/scale-y)*256,256/scale,256/scale)
    }
  }
}

async function online(url,signal,ms) {
  const response = await fetch(url, {
    signal:AbortSignal.any([signal,AbortSignal.timeout(ms)]), credentials:'omit', referrerPolicy:'no-referrer', priority:'low',
  })
  if (!response.ok) throw Error('影像瓦片不可用 ' + response.status)
  return response.blob()
}

// 失败只影响这一块。MapLibre 会保留底下的本地底图，重试时只刷新缺失部分。
export const imageryEvents = new EventTarget()
let consecutiveFailures = 0, pausedUntil = 0
export function retrySatellite() {
  consecutiveFailures = 0
  pausedUntil = 0
}
function report(z,x,y,ok) {
  imageryEvents.dispatchEvent(new CustomEvent('tile',{ detail:{z,x,y,ok} }))
}
async function render(tile,blob,signal) {
  // 完整内瓦片直接交给 MapLibre，省去每块 256 × 256 的中间画布和纹理复制。
  if (tile.full) return { data:await decode(blob,signal) }
  const canvas = new OffscreenCanvas(256,256)
  const ctx = canvas.getContext('2d')
  clip(ctx,tile)
  await draw(ctx,blob,signal,0,0)
  return {data:canvas.transferToImageBitmap()}
}
export async function imageryTile({ url }, { signal }) {
  signal.throwIfAborted()
  const [source,...coords] = url.slice(6).split('/')
  const [z,x,y] = coords.map(Number)
  const tile = tileCoverage(z,x,y)
  if (!tile) return {data:null}
  if (source === 'arcgis') {
    // 遇到连续失败时让出下载队列给本地高程和影像，避免逐批等待网络超时。
    if (navigator.onLine === false || Date.now() < pausedUntil) {
      report(z,x,y,false)
      return {data:null}
    }
    try {
      const blob = await online(arcgis + [z,y,x].join('/'),signal,4200)
      const result = await render(tile,blob,signal)
      retrySatellite()
      report(z,x,y,true)
      return result
    } catch {
      signal.throwIfAborted()
      if (++consecutiveFailures >= 6) pausedUntil = Date.now()+8000
      report(z,x,y,false)
      // 同一近景可能对应数百张高清子瓦片，禁止重复请求其父图。
      if (z>12 || pausedUntil > Date.now()) return {data:null}
      try {
        if ((z===8 || z===12) && (await localImages().catch(()=>null))?.(z,x,y)) return {data:null}
        const blob = await online(eox+[z,y,x].join('/')+'.jpg',signal,2500)
        // 备份服务也可能以 200 返回 HTML 或残缺图片，解码失败时仍保留底图。
        return await render(tile,blob,signal)
      } catch {
        signal.throwIfAborted()
        return {data:null}
      }
    }
  }
  const get = await localImages()
  signal.throwIfAborted()
  const detail = get(z,x,y)
  if (detail) return render(tile,detail,signal)
  const canvas = new OffscreenCanvas(256,256)
  const ctx = canvas.getContext('2d')
  if (!tile.full) clip(ctx,tile)
  await paintLocal(ctx,get,z,x,y,signal)
  signal.throwIfAborted()
  return {data:canvas.transferToImageBitmap()}
}
addProtocol('jjj', imageryTile)
