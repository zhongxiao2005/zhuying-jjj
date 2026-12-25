import { resolveCloud } from './cloudFrames.js'
import regions from './preview/regions.json' with { type:'json' }
import { regionAt } from './regionalLayers.js'
import { hour } from './time.js'

const masks = new Map()
const frameStats = new WeakMap()
const bands = ['low', 'mid', 'high']
const layers = ['total', ...bands, 'layers', 'ir']

// 与 regionAt 使用同一京津冀外轮廓。用各边的包围盒快速排除不可能跨界的相邻格点。
const edgeBoxes = regions.features[3].geometry.coordinates.flat().flatMap(ring =>
  ring.slice(1).map(([x, y], i) => {
    const [u, v] = ring[i]
    return { west:Math.min(x, u), east:Math.max(x, u), south:Math.min(y, v), north:Math.max(y, v) }
  }))

// 两种数据源的范围、分辨率不同。bounds 对应西北至东南的格点中心。
export function regionalIndices(a, b = a) {
  const { width, height, bounds } = a
  if (![width, height].every(v => Number.isInteger(v) && v >= 2 && v <= 1024) ||
      !Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) ||
      bounds[0] >= bounds[2] || bounds[1] >= bounds[3] ||
      width !== b.width || height !== b.height || b.bounds?.length !== 4 ||
      !bounds.every((v, i) => v === b.bounds[i])) return null
  const key = [width, height, ...bounds].join(',')
  if (masks.has(key)) return masks.get(key)
  const [w, s, e, n] = bounds
  const result = []
  for (let row = 0; row < height; row++) {
    const lat = n - (n - s) * row / (height - 1)
    const edges = edgeBoxes.filter(box => box.south <= lat && box.north >= lat)
    if (!edges.length) continue
    let inside, previous
    for (let col = 0; col < width; col++) {
      const lng = w + (e - w) * col / (width - 1)
      if (!col || edges.some(box => box.west <= lng && box.east >= previous)) inside = regionAt(lng, lat)
      if (inside) result.push(row * width + col)
      previous = lng
    }
  }
  masks.set(key, result)
  return result
}

// 逐格插值后再取三层峰值。预报保留百分数小数，红外保留原始 0–255 强度。
export function summarizeCloud(selection, layer) {
  const { a, b, mix } = selection ?? {}
  if (!a || !b || !Number.isFinite(mix) || mix < 0 || mix > 1 || !layers.includes(layer) ||
      a.run !== b.run || Boolean(a.ir) !== (layer === 'ir') || Boolean(b.ir) !== (layer === 'ir')) return null
  // 云图快照整批替换，原始帧只读。拖动时复用各候选帧的结果，不保留插值时刻。
  const cached = a === b && frameStats.get(a)
  if (cached && cached.has(layer)) return cached.get(layer)
  const fields = layer === 'layers' ? bands : [layer]
  const size = a.width * a.height
  if (fields.some(k => a[k]?.length !== size || b[k]?.length !== size)) return null
  const mask = regionalIndices(a, b)
  if (!mask?.length) return null
  const limit = layer === 'ir' ? 255 : 100
  let min = limit, max = 0, sum = 0, peakIndex = -1
  for (const i of mask) {
    let value = 0
    for (const key of fields) {
      const x = a[key][i], y = b[key][i]
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > limit || y > limit) return null
      value = Math.max(value, x + mix * (y - x))
    }
    min = Math.min(min, value)
    if (value > max) {
      max = value
      peakIndex = i
    }
    sum += value
  }
  // 仅标一个达到峰值的区内格点。并列时不能用坐标平均值，那里可能恰好无云。
  const [w,s,e,n] = a.bounds
  const peak = min === max ? null : [
    w + (e - w) * (peakIndex % a.width) / (a.width - 1),
    n - (n - s) * Math.floor(peakIndex / a.width) / (a.height - 1),
  ]
  const result = { min, max, mean:sum / mask.length, count:mask.length, peak }
  if (a === b) frameStats.set(a, (cached || new Map()).set(layer, result))
  return result
}

// 立体云面板只显示总云量的区域均值。同一格网的均值和时间线性插值可交换顺序，
// 复用两个端点的区域统计。多层峰值、极值和峰值位置仍须逐格计算。
export function totalCloudMean(selection) {
  const { a, b, mix } = selection ?? {}
  if (!a || !b || !Number.isFinite(mix) || mix < 0 || mix > 1 || a.run !== b.run ||
      !regionalIndices(a,b)?.length) return null
  const left = summarizeCloud({ a,b:a,mix:0 },'total')
  const right = a === b ? left : summarizeCloud({ a:b,b,mix:0 },'total')
  return left && right ? { mean:left.mean + (right.mean - left.mean)*mix } : null
}

// 预报看同起报的后续时次，弱红外图可回看近 24 小时内强度较高的观测。
export function strongerFrame(frames, selection, layer, ms, now, summary) {
  if (!Array.isArray(frames) || !Number.isFinite(ms) || !Number.isFinite(now)) return null
  const ir = layer === 'ir'
  const run = selection?.a?.run
  const start = ir ? now - 24 * hour : ms
  const end = ir ? now : now + 48 * hour
  if (ir ? run != null || ms <= start || ms > end : !Number.isFinite(run) || ms < now || ms >= end) return null
  const current = summary ?? summarizeCloud(selection, layer)
  if (!current || (ir && current.max >= 110)) return null
  // 依区域均值排名，避免单个高值格点误导。预报至少增加 5 个百分点。
  let best = null, bestMean = current.mean + (ir ? 15 : 5)
  for (const frame of frames) {
    if (!Number.isFinite(frame?.t) || frame.t <= start || frame.t > end ||
        (ir ? frame.run != null : frame.run !== run)) continue
    // 同一有效时间可能有多个起报批次，跳转后实际显示的必须是当前批次。
    const target = ir ? { a:frame, b:frame, mix:0 } : resolveCloud('forecast', frames, frame.t, now)
    if (target?.a !== frame) continue
    const stats = summarizeCloud(target, layer)
    if (!stats || (ir && stats.max < 145) || stats.mean < bestMean) continue
    if (best && stats.mean === bestMean && (ir ? frame.t <= best.t : frame.t >= best.t)) continue
    best = frame
    bestMean = stats.mean
  }
  return best
}
