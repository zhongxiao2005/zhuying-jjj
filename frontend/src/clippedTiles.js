import { addProtocol } from 'maplibre-gl'
import { GeoJSONVT } from '@maplibre/geojson-vt'
import regions from './preview/regions.json'

// 影像和模型使用同一个省界。只绘制跨界瓦片的区内部分，完整内瓦片直接解码。
const index = new GeoJSONVT(regions.features[3], { maxZoom: 18, extent: 4096, buffer: 0, tolerance: 0.25 })
const arcgis = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/'
const eox = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/'
let pack

// 这个小包只读取一次，所有缩放级别共享。无需预先解码每一个机位的照片。
async function loadPack() {
  const r = await fetch('/terrain/eox-2020.bin', { signal: AbortSignal.timeout(5000) })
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
function whole(tile) {
  const rings = tile.features[0].geometry
  return tile.features.length === 1 && rings.length === 1 && rings[0].length === 5 &&
    new Set(rings[0].map(([x,y]) => x + ',' + y)).size === 4 &&
    rings[0].every(([x,y]) => (x===0 || x===4096) && (y===0 || y===4096))
}

async function decode(blob,signal) {
  signal.throwIfAborted()
  const image = await createImageBitmap(blob)
  if (signal.aborted || image.width !== 256 || image.height !== 256) {
    image.close()
    signal.throwIfAborted()
    throw Error('卫星图块尺寸异常')
  }
  return image
}
async function draw(ctx,blob,signal,...args) {
  const image = await decode(blob,signal)
  try { ctx.drawImage(image,...args) } finally { image.close() }
}

async function paintLocal(ctx,z,x,y,signal) {
  const get = await localImages()
  signal.throwIfAborted()
  const detail = get(z,x,y)
  if (detail) return draw(ctx,detail,signal,0,0)
  const scale = 2**(8-z)
  // 远景拼成低级瓦片，近景无本地细图时精确裁取母瓦片，避免空白或坐标错位。
  for (let i=Math.max(208,Math.floor(x*scale)); i<Math.min(214,(x+1)*scale); i++) {
    for (let j=Math.max(94,Math.floor(y*scale)); j<Math.min(101,(y+1)*scale); j++) {
      const blob = get(8,i,j)
      if (blob) await draw(ctx,blob,signal,(i/scale-x)*256,(j/scale-y)*256,256/scale,256/scale)
    }
  }
}

async function online(url,signal,ms) {
  const response = await fetch(url, {
    signal:AbortSignal.any([signal,AbortSignal.timeout(ms)]), credentials:'omit', referrerPolicy:'no-referrer',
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
addProtocol('jjj', async ({ url }, { signal }) => {
  const [source,...coords] = url.slice(6).split('/')
  const [z,x,y] = coords.map(Number)
  const tile = index.getTile(z,x,y)
  if (!tile?.features.length) return {data:null}
  const full = whole(tile)
  let blob
  if (source === 'arcgis') {
    // 遇到连续失败时让出下载队列给本地高程和影像，避免逐批等待网络超时。
    if (navigator.onLine === false || Date.now() < pausedUntil) {
      report(z,x,y,false)
      return {data:null}
    }
    try {
      blob = await online(arcgis + [z,y,x].join('/'),signal,4200)
      const image = await decode(blob,signal)
      retrySatellite()
      report(z,x,y,true)
      if (full) return {data:image}
      const canvas = new OffscreenCanvas(256,256)
      const ctx = canvas.getContext('2d')
      clip(ctx,tile)
      try { ctx.drawImage(image,0,0) } finally { image.close() }
      return {data:canvas.transferToImageBitmap()}
    } catch {
      signal.throwIfAborted()
      if (++consecutiveFailures >= 6) pausedUntil = Date.now()+8000
      report(z,x,y,false)
      // 同一近景可能对应数百张高清子瓦片，禁止重复请求其父图。
      if (z>12 || pausedUntil > Date.now()) return {data:null}
      try {
        if (z===12 && (await localImages().catch(()=>null))?.(z,x,y)) return {data:null}
        blob = await online(eox+[z,y,x].join('/')+'.jpg',signal,2500)
      } catch {
        signal.throwIfAborted()
        return {data:null}
      }
    }
  }
  const canvas = new OffscreenCanvas(256,256)
  const ctx = canvas.getContext('2d')
  if (!full) clip(ctx,tile)
  if (blob) await draw(ctx,blob,signal,0,0)
  else await paintLocal(ctx,z,x,y,signal)
  return {data:canvas.transferToImageBitmap()}
})
