import { nearestIndex } from './cloudFrames.js'
import { regionalIndices } from './cloudStats.js'
import { regionAt } from './regionalLayers.js'
import { grid, loadGrid } from './terrainGrid.js'

const pressures = [1000,950,900,850,800,700,600,500,400,300,250,200]
const ranges = { all:[0,20001], low:[0,2000], mid:[2000,6000], high:[6000,20001] }
const ground = new WeakMap()
const valid = new WeakSet()
const regionalSamples = new WeakMap()
export const strideM = 125
export const maxSlices = 20000 / strideM

// 只缓存通过校验的只读帧。原始采样的物理量和后续渲染用的密度始终分离。
export function isValidProfile(p) {
  if (valid.has(p)) return true
  if (!p || !Number.isSafeInteger(p.run) || !Number.isSafeInteger(p.t) || p.t < p.run ||
      ![p.width,p.height].every(v => Number.isInteger(v) && v > 1 && v <= 128) ||
      !Array.isArray(p.levels) || p.levels.length !== pressures.length ||
      !Array.isArray(p.bounds) || p.bounds.length !== 4 || !p.bounds.every(Number.isFinite) ||
      p.bounds[0] >= p.bounds[2] || p.bounds[1] >= p.bounds[3]) return false
  const size = p.width * p.height
  for (const [k, level] of p.levels.entries()) {
    if (level?.hpa !== pressures[k] || level.water?.length !== size || level.height?.length !== size) return false
    for (let i=0; i<size; i++) {
      const h = level.height[i], w = level.water[i]
      if (!Number.isInteger(h) || h < -1000 || h > 20000 ||
          (k && h <= p.levels[k-1].height[i]) || !Number.isInteger(w) || w < 0 || w > 50000) return false
    }
  }
  valid.add(p)
  return true
}

// DEM 是本地 z7 网格，气象剖面按经纬度等间距。将每个气象格点配准到地表。
// 高度近似海拔，只剔除地表以下样本，不能再把山高累加到云高上。
export async function prepareProfile(p, dem) {
  if (!isValidProfile(p)) throw Error('云层剖面不完整')
  if (ground.has(p)) return p
  if (!dem) {
    dem = (await loadGrid())[grid.zoom]
  }
  const [w,s,e,n] = p.bounds
  const tile = 2 ** dem.zoom
  const floor = new Uint16Array(p.width * p.height)
  for (let y=0; y<p.height; y++) {
    const lat = (n - y * (n-s) / (p.height-1)) * Math.PI / 180
    const row = Math.floor(((1 - Math.asinh(Math.tan(lat))/Math.PI) / 2 * tile - dem.y) * 256)
    for (let x=0; x<p.width; x++) {
      const lng = w + x * (e-w) / (p.width-1)
      const col = Math.floor(((lng+180)/360 * tile - dem.x) * 256)
      if (row >= 0 && col >= 0 && row < dem.height && col < dem.width)
        floor[y*p.width+x] = dem.values[row*dem.width+col]
    }
  }
  ground.set(p,floor)
  regionalSamples.delete(p)
  return p
}

function stats(p, band, indices, onSample) {
  const [lo, hi] = ranges[band]
  const floor = ground.get(p)
  let min = Infinity, max = 0, count = 0
  for (const i of indices) {
    for (const {height,water} of p.levels) {
      const h = height[i]
      if (!water[i] || h < lo || h >= hi || h < (floor?.[i] ?? 0)) continue
      onSample?.(i,h,water[i])
      min = Math.min(min, h)
      max = Math.max(max, h)
      count++
    }
  }
  return count ? { min, max, count } : null
}
// 读数跟随最近的原始帧。两帧间改变混合比例时，不必为标签重新遍历 12 层格网。
function regionalStats(p, band) {
  let cached = regionalSamples.get(p)
  if (!cached) regionalSamples.set(p,cached = new Map())
  if (!cached.has(band)) {
    let strongest = 0, index = -1
    const summary = stats(p,band,regionalIndices(p),(i,h,water) => {
      if (water > strongest) { strongest = water; index = i }
    })
    const sparse = summary && summary.count <= 24 ? columnAt(p,band,index) : null
    cached.set(band,{ summary, sparse })
  }
  return cached.get(band)
}
export function volumeSummary(p, band = 'all') {
  if (!isValidProfile(p) || !Object.hasOwn(ranges,band)) return null
  return regionalStats(p,band).summary
}

// 边界内的点可能落在区外格心的半格范围。这里和绘制一样只用区内格心。
function closest(p,lng,lat) {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return -1
  const index = nearestIndex(p,lng,lat)
  if (index < 0) return -1
  const cells = regionalIndices(p)
  if (cells.includes(index)) return index
  if (!regionAt(lng,lat)) return -1
  const [w,s,e,n] = p.bounds
  const cos = Math.cos(lat*Math.PI/180)
  let best = -1, distance = Infinity
  for (const i of cells) {
    const dx = (w+(i%p.width)*(e-w)/(p.width-1)-lng)*cos
    const dy = n-Math.floor(i/p.width)*(n-s)/(p.height-1)-lat
    if (dx*dx+dy*dy < distance) {
      best = i
      distance = dx*dx+dy*dy
    }
  }
  return best
}

export function sampleVolume(p, band, lng, lat) {
  if (!isValidProfile(p) || !Object.hasOwn(ranges,band)) return null
  const i = closest(p,lng,lat)
  return i < 0 ? null : stats(p,band,[i])
}

// 鼠标读数和稀疏时次的提示都取原始气压层。在地图上标出格心与采样高度，
// 同一点若有上下分离的云系，读数中也分别列出，避免把两者间的晴空算进去。
export function volumeColumn(p, band, point) {
  if (!isValidProfile(p) || !Object.hasOwn(ranges,band)) return null
  if (!point) return regionalStats(p,band).sparse
  return columnAt(p,band,closest(p,point.lng,point.lat))
}

function columnAt(p, band, index) {
  if (index < 0) return null
  const samples = []
  stats(p,band,[index],(i,height,water) => samples.push({height,water}))
  const [w,s,e,n] = p.bounds
  return { lng:w + (index%p.width)*(e-w)/(p.width-1),
    lat:n - Math.floor(index/p.width)*(n-s)/(p.height-1), samples }
}

// 每个时次独立按绝对海拔分桶。加入下一时次的低层云时，原有的高层取样位置
// 不随并集下标平移。空隙两侧和单层薄云单独保留，积分权重只计算真实占用层。
function sliceWeights(slices, preview) {
  const weights = new Uint8Array(maxSlices)
  const step = preview && slices.length > 12 ? 3 : 1
  for (let i = 0; i < slices.length;) {
    const start = slices[i]
    const limit = start - start % step + step
    let end = i + 1
    while (end < slices.length && slices[end] < limit && slices[end] === slices[end-1]+1) end++
    const row = Math.max(start,Math.min(slices[end-1],limit - Math.ceil(step/2)))
    weights[row] = end - i
    i = end
  }
  return weights
}

// 一次上传各层的高度索引和两帧的积分步长。帧间滑动只需改动混合权重。
export function volumeRows(first, second = first, preview = false) {
  const a = sliceWeights(first,preview)
  const b = first === second ? a : sliceWeights(second,preview)
  const rows = []
  for (let i = 0; i < maxSlices; i++)
    if (a[i] || b[i]) rows.push(i,a[i],b[i])
  return new Float32Array(rows)
}

// 逐柱按该格点实际层高重采样，连续的零值层不会被跨越。125 m 是积分步长，
// 不代表模式垂直精度。两端不外推。R 表示消光强度，G 为上方云体对光线的衰减。
export function volumePixels(p, band = 'all') {
  if (!isValidProfile(p) || !Object.hasOwn(ranges,band)) throw Error('云层剖面异常')
  const {width,height,bounds,levels} = p
  const size = width*height
  const [lo,hi] = ranges[band]
  const floor = ground.get(p)
  const depth = Math.max(1, Math.min(maxSlices, Math.ceil(Math.max(...levels.at(-1).height) / strideM)))
  const bytes = new Uint8Array(size * depth * 2)
  const occupied = new Set()
  for (const i of regionalIndices(p)) {
    let light = 1
    const lower = Math.max(lo, floor?.[i] ?? 0)
    for (let k=levels.length-1; k>0; k--) {
      const a = levels[k-1], b = levels[k]
      const z0 = a.height[i], z1 = b.height[i]
      const u = z0 < lower || z0 >= hi ? 0 : a.water[i]
      const v = z1 < lower || z1 >= hi ? 0 : b.water[i]
      if ((!u && !v) || z1 < lower || z0 >= hi) continue
      const top = Math.min(z1,hi)
      for (let j=Math.ceil(top/strideM-.5)-1; (j+.5)*strideM >= Math.max(z0,lower); j--) {
        const mix = ((j+.5)*strideM - z0)/(z1-z0)
        const water = u+(v-u)*mix
        const density = Math.min(1, Math.log1p(water)/Math.log(151))
        const offset = 2*(j*size+i)
        bytes[offset] = Math.round(255*density)
        if (!bytes[offset]) continue
        bytes[offset+1] = Math.round(255*light)
        light *= Math.exp(-density * strideM / 1250)
        occupied.add(j)
      }
    }
  }
  const [w,s,e,n] = bounds
  const dx = (width-1)/(width*(e-w)), dy = (height-1)/(height*(s-n))
  return { bytes, depth, slices:[...occupied].sort((a,b) => a-b),
    axis:[dx,dy,.5/width-w*dx,.5/height-n*dy] }
}
