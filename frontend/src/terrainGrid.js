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

// MapLibre 的 128 格地形网格取上一级 DEM，顶点还会平均相邻的四个格心。
// 全貌常用 z5、z6，保留一级本地采样，避免先后两次均值削平主山脊。
// 同级邻块必须等宽，远程应急分支也走相同的尺寸规则。
const tileWidth = z => z === grid.zoom-1 || z === grid.zoom-2 ? 512 : 256
const smoothed = new WeakMap()
function overviewSurface(level) {
  if (smoothed.has(level)) return smoothed.get(level)
  const {width:w,height:h,values} = level
  // 在整幅栅格上使用可分离的 1:2:1 低通滤波，减少陡坡抽样产生的锯齿。
  const rows = new Uint16Array(values.length)
  const out = new Uint16Array(values.length)
  for (let y=0; y<h; y++) {
    for (let x=0; x<w; x++) {
      const i = y*w+x
      rows[i] = values[x ? i-1 : i] + 2*values[i] + values[x<w-1 ? i+1 : i]
    }
  }
  for (let i=0; i<rows.length; i++) {
    out[i] = Math.round((rows[i<w ? i : i-w] + 2*rows[i] + rows[i+w<rows.length ? i+w : i])/16)
  }
  const result = {width:w,height:h,values:out}
  smoothed.set(level,result)
  return result
}

function raster({width,height,values}, ox,oy, size,scale) {
  const pixels = new ImageData(size,size)
  let p = 0
  // 父图放大时按格心坐标在真实高程间插值，再编码为 Terrarium。
  // 分别缩放颜色通道会在跨 256 米处产生伪峰；最近邻会把整条坡面变成台阶。
  for (let j=0; j<size; j++) {
    const y = Math.min(height-1,Math.max(0,oy+(j+0.5)/scale-0.5))
    const y0 = Math.floor(y), fy = y-y0, top = y0*width, bottom = Math.min(y0+1,height-1)*width
    for (let i=0; i<size; i++) {
      const x = Math.min(width-1,Math.max(0,ox+(i+0.5)/scale-0.5))
      const x0 = Math.floor(x)
      let h = values[top+x0]
      if (scale !== 1) {
        const x1 = Math.min(width-1,x0+1), fx = x-x0
        const a = h*(1-fx) + values[top+x1]*fx
        const b = values[bottom+x0]*(1-fx) + values[bottom+x1]*fx
        h = a*(1-fy) + b*fy
      }
      const raw = Math.round(h*256)
      pixels.data[p++] = 128 + (raw >> 16)
      pixels.data[p++] = (raw >> 8) & 255
      pixels.data[p++] = raw & 255
      pixels.data[p++] = 255
    }
  }
  return pixels
}

async function localTile(z, x, y, signal) {
  const levels = await loadGrid()
  signal.throwIfAborted()
  const size = tileWidth(z)
  const level = size===512 ? overviewSurface(levels[z+1]) : levels[Math.min(z,grid.zoom)]
  const scale = 2**Math.max(0,z-grid.zoom)
  const step = size / 2**Math.max(0,grid.zoom-z)
  const ox = x*size/scale - grid.x*step, oy = y*size/scale - grid.y*step
  return bitmap(raster(level,ox,oy,size,scale),signal,size)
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
async function packedBlob(z,key,signal) {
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
async function packedTile(z,x,y,signal,scale=1) {
  const key = [z,Math.floor(x/scale),Math.floor(y/scale)].join('/')
  const blob = await packedBlob(z,key,signal)
  if (!blob) return null
  try {
    return scale === 1 ? await bitmap(blob,signal) : await enlarged(blob,signal,x,y,scale)
  } catch (error) {
    // Range 长度正确也可能是坏图。取消请求时保留共享数据，旧解码失败不能淘汰刚重取的块。
    if (!signal.aborted && recent.get(key) === blob) recent.delete(key)
    throw error
  }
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

async function bitmap(blob,signal,size=256) {
  signal.throwIfAborted()
  const image = await createImageBitmap(blob,{colorSpaceConversion:'none'})
  if (signal.aborted || image.width!==size || image.height!==size) {
    image.close()
    signal.throwIfAborted()
    throw Error('地形瓦片尺寸异常')
  }
  return {data:image}
}

async function decodeSurface(blob) {
  const image = await createImageBitmap(blob,{colorSpaceConversion:'none'})
  try {
    if (image.width!==256 || image.height!==256) throw Error('地形瓦片尺寸异常')
    const ctx = new OffscreenCanvas(256,256).getContext('2d', {willReadFrequently:true})
    ctx.drawImage(image,0,0)
    const { data } = ctx.getImageData(0,0,256,256)
    const values = new Float32Array(256*256)
    for (let k=0; k<values.length; k++) {
      const i = k*4
      values[k] = (data[i]-128)*256 + data[i+1] + data[i+2]/256
    }
    return {width:256,height:256,values}
  } finally {
    image.close()
  }
}
// 同一父图只解码一次，最多保留 8 张（2 MiB），各子图仍持有独立的位图。
const parents = new Map()
async function enlarged(blob,signal,x,y,scale,size=256) {
  let surface = parents.get(blob)
  if (!surface) {
    if (parents.size >= 8) parents.delete(parents.keys().next().value)
    surface = decodeSurface(blob).catch(error => {
      // 解码中断后允许下一张子图重试，避免缓存失败的 Promise。
      if (parents.get(blob) === surface) parents.delete(blob)
      throw error
    })
    parents.set(blob,surface)
  }
  const level = await surface
  signal.throwIfAborted()
  const w = 256/scale
  return bitmap(raster(level,x%scale*w,y%scale*w,size,size/w),signal,size)
}

let failed = 0, pausedUntil = 0
async function remoteTile(z,x,y,signal) {
  const response = await fetch(`${remote}/${z}/${x}/${y}.png`, {
    signal:AbortSignal.any([signal,AbortSignal.timeout(3000)]), credentials:'omit',referrerPolicy:'no-referrer',
  })
  if (!response.ok) throw Error('地形瓦片加载失败 ' + response.status)
  return response.blob()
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
      if (tile) return tile
    } catch { signal.throwIfAborted() }
  }
  if (navigator.onLine !== false && Date.now() >= pausedUntil) {
    try {
      const blob = await sharedBlob(url,signal,s => remoteTile(z,x,y,s))
      const tile = tileWidth(z)===512 ? await enlarged(blob,signal,x,y,1,512) : await bitmap(blob,signal)
      // 校园网认证页有时也返回 HTTP 200，只有地形真正可绘制后才恢复正常请求。
      failed = pausedUntil = 0
      return tile
    } catch {
      signal.throwIfAborted()
      if (++failed >= 4) pausedUntil = Date.now()+8000
    }
  }
  // 缺块只降级本块。缺损的某个父层也不能阻止尝试下一层，最差用 z7 对应位置补齐。
  for (let parent=z-1;parent>grid.zoom;parent--) {
    const scale = 2**(z-parent)
    try {
      const tile = await packedTile(parent,x,y,signal,scale)
      if (tile) return tile
    } catch { signal.throwIfAborted() }
  }
  return localTile(z,x,y,signal)
}
addProtocol('jjj-dem', terrainTile)
