import { addProtocol } from 'maplibre-gl'
import { tileCoverage } from './tileCoverage.js'

// Mapzen Terrarium 7/104..106/47..50，原点为西北角，栅格中心采样。
// 概览的阴影和几何共用同一份高程。中近景优先读取本地展示包。
export const grid = { width: 768, height: 1024, x: 104, y: 47, zoom: 7 }
const remote = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium'
let pyramid

function downsample({ width, height, values }) {
  const out = new Uint16Array(width*height/4)
  let k = 0
  for (let y=0; y<height; y+=2) {
    for (let x=0; x<width; x+=2) {
      const i = y*width+x
      out[k++] = Math.round((values[i]+values[i+1]+values[i+width]+values[i+width+1])/4)
    }
  }
  return {width:width/2, height:height/2, values:out}
}

export function loadGrid() {
  if (!pyramid) pyramid = fetch('/terrain/jjj-z7.bin', {signal:AbortSignal.timeout(5000),priority:'high'}).then(async response => {
    const buffer = await response.arrayBuffer()
    if (!response.ok || buffer.byteLength !== grid.width*grid.height*2) throw Error('区域高程数据不可用')
    const levels = []
    levels[grid.zoom] = { ...grid, values:new Uint16Array(buffer) }
    for (let z=grid.zoom-1; z>=0; z--) levels[z] = downsample(levels[z+1])
    return levels
  }).catch(error => { pyramid = null; throw error })
  return pyramid
}

async function localTile(z, x, y, signal) {
  const {width,height,values} = (await loadGrid())[Math.min(z,grid.zoom)]
  signal.throwIfAborted()
  const pixels = new ImageData(256,256)
  const scale = 2**Math.max(0,z-grid.zoom)
  const step = 256 / 2**Math.max(0,grid.zoom-z)
  const ox = x*256/scale - grid.x*step, oy = y*256/scale - grid.y*step
  // 先对整幅数据降采样，再切片。相邻瓦片两侧取自同一网格。
  let p = 0
  for (let j=0; j<256; j++) {
    const row = Math.min(height-1,Math.max(0,oy+Math.floor(j/scale)))*width
    for (let i=0; i<256; i++) {
      const h = values[row+Math.min(width-1,Math.max(0,ox+Math.floor(i/scale)))]
      pixels.data[p++] = 128 + (h >> 8)
      pixels.data[p++] = h & 255
      pixels.data[p++] = 0
      pixels.data[p++] = 255
    }
  }
  return bitmap(pixels,signal)
}

let directory, retryIndexAfter = 0
const recent = new Map()
const pending = new Map()
// 地形和晕渲会并发读取同一个 PNG。只共享压缩包请求，不共享要转交给 worker 的位图。
// 某一层取消不影响另一层，最后一个读者离开时才中止下载。
function sharedBlob(key,signal,load) {
  signal.throwIfAborted()
  let entry = pending.get(key)
  if (!entry) {
    const controller = new AbortController()
    entry = { controller, readers:0 }
    entry.promise = load(controller.signal).finally(() => {
      if (pending.get(key) === entry) pending.delete(key)
    })
    pending.set(key,entry)
  }
  entry.readers++
  return new Promise((resolve,reject) => {
    const cancel = () => {
      if (--entry.readers === 0 && pending.get(key) === entry) {
        pending.delete(key)
        entry.controller.abort()
      }
      reject(signal.reason)
    }
    signal.addEventListener('abort',cancel,{once:true})
    entry.promise.then(resolve,reject).finally(() => signal.removeEventListener('abort',cancel))
  })
}
async function packedTile(z,x,y,signal) {
  const key = [z,x,y].join('/')
  const cached = recent.get(key)
  if (cached) {
    recent.delete(key)
    recent.set(key,cached)
    return cached
  }
  if (Date.now() < retryIndexAfter) return null
  directory ??= fetch('/terrain/tiles/index.json',{signal:AbortSignal.timeout(3500),priority:'high'})
    .then(r => r.json()).then(index => {
      if (!index?.tiles) throw Error('地形索引不可用')
      return index.tiles
    }).catch(() => {
      directory = null
      retryIndexAfter = Date.now()+5000
      return {}
    })
  const entry = (await directory)[key]
  signal.throwIfAborted()
  if (!entry) return null
  return sharedBlob(key,signal,s => readRange(z,key,entry,s))
}
async function readRange(z,key,entry,signal) {
  const [offset,length] = entry
  const end = offset + length - 1
  const r = await fetch('/terrain/tiles/'+z+'.bin', {
    headers:{Range:'bytes='+offset+'-'+end}, priority:'high',
    signal:AbortSignal.any([signal,AbortSignal.timeout(3500)]),
  })
  // 不支持 Range 时禁止为每张瓦片下载整个包。
  if (r.status !== 206 || !r.headers.get('Content-Range')?.startsWith('bytes '+offset+'-'+end+'/')) {
    await r.body?.cancel()
    throw Error('本地地形分块不可用')
  }
  const blob = await r.blob()
  signal.throwIfAborted()
  if (blob.size !== length) throw Error('本地地形分块不完整')
  if (recent.size >= 96) recent.delete(recent.keys().next().value)
  recent.set(key,blob)
  return blob
}

async function bitmap(blob,signal,scale=1,x=0,y=0) {
  signal.throwIfAborted()
  const w = 256/scale
  // Terrarium 的 RG 两个字节不可分开做颜色插值。缺测时只做最近邻放大。
  const image = scale === 1 ? await createImageBitmap(blob,{colorSpaceConversion:'none'}) :
    await createImageBitmap(blob,x%scale*w,y%scale*w,w,w,{
      colorSpaceConversion:'none',resizeWidth:256,resizeHeight:256,resizeQuality:'pixelated',
    })
  if (signal.aborted || image.width!==256 || image.height!==256) {
    image.close()
    signal.throwIfAborted()
    throw Error('地形瓦片尺寸异常')
  }
  return {data:image}
}

let failed = 0, pausedUntil = 0
async function remoteTile(z,x,y,signal) {
  try {
    const response = await fetch(`${remote}/${z}/${x}/${y}.png`, {
      signal:AbortSignal.any([signal,AbortSignal.timeout(3000)]), credentials:'omit',referrerPolicy:'no-referrer',
    })
    if (!response.ok) throw Error('地形瓦片加载失败 ' + response.status)
    const blob = await response.blob()
    failed = pausedUntil = 0
    return blob
  } catch (error) {
    signal.throwIfAborted()
    if (++failed >= 4) pausedUntil = Date.now()+8000
    throw error
  }
}

export async function terrainTile({url}, {signal}) {
  signal.throwIfAborted()
  const [z,x,y] = url.slice('jjj-dem://'.length).split('/').map(Number)
  // 省界外没有可见地表。空块在 MapLibre 中是已加载状态，不会触发整个场景降级。
  if (!tileCoverage(z,x,y)) return {data:null}
  if (z <= grid.zoom) {
    try {
      return await localTile(z,x,y,signal)
    } catch {
      signal.throwIfAborted()
    }
  } else {
    try {
      const tile = await packedTile(z,x,y,signal)
      if (tile) return await bitmap(tile,signal)
    } catch { signal.throwIfAborted() }
  }
  if (navigator.onLine !== false && Date.now() >= pausedUntil) {
    try {
      const blob = await sharedBlob(url,signal,s => remoteTile(z,x,y,s))
      return await bitmap(blob,signal)
    } catch { signal.throwIfAborted() }
  }
  // 缺块只降级本块。缺损的某个父层也不能阻止尝试下一层，最差用 z7 对应位置补齐。
  for (let parent=z-1;parent>grid.zoom;parent--) {
    const scale = 2**(z-parent)
    try {
      const tile = await packedTile(parent,Math.floor(x/scale),Math.floor(y/scale),signal)
      if (tile) return await bitmap(tile,signal,scale,x,y)
    } catch { signal.throwIfAborted() }
  }
  return localTile(z,x,y,signal)
}
addProtocol('jjj-dem', terrainTile)
