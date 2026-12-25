const HOUR = 3600_000
const STEP = 3 * HOUR
const bands = ['total', 'low', 'mid', 'high']

// 清单和已加载的栅格共用时次选择。保留帧对象引用，拖动只改变混合比例。
export function resolveCloud(source, frames, ms, now) {
  if (!Array.isArray(frames) || !Number.isFinite(ms) || !Number.isFinite(now)) return null
  if (source === 'satellite') {
    if (ms > now) return null
    let last = null
    for (const frame of frames) {
      if (frame?.run != null || !Number.isFinite(frame?.t) || frame.t <= now - 24 * HOUR ||
          frame.t > ms || ms - frame.t > STEP) continue
      if (!last || frame.t > last.t) last = frame
    }
    return last && { a:last, b:last, mix:0 }
  }
  if (source !== 'forecast' || ms < now || ms > now + 48 * HOUR) return null

  // 分批寻找前后帧，新批次尚未到齐时仍可用上一批的完整区间。
  const runs = new Map()
  for (const frame of frames) {
    const { t, run } = frame ?? {}
    if (!Number.isFinite(run) || run < now - 24 * HOUR || run > now ||
        !Number.isFinite(t) || t < run || Math.abs(t - ms) >= STEP) continue
    let pair = runs.get(run)
    if (!pair) {
      pair = { a:null, b:null }
      runs.set(run, pair)
    }
    if (t <= ms && (!pair.a || t > pair.a.t)) pair.a = frame
    if (t >= ms && (!pair.b || t < pair.b.t)) pair.b = frame
  }
  let best = null
  for (const { a, b } of runs.values()) {
    if (!a || !b || (a !== b && b.t - a.t !== STEP)) continue
    if (!best || a.run > best.a.run) best = { a, b, mix:(ms - a.t) / STEP }
  }
  return best
}

// 只对同一起报、相邻且均已就绪的剖面做时间混合。只有一个端点时
// 保留它的真实时次，绝不把缺测当成晴空。剖面读数始终取最近的原始帧。
export function volumeSelection(pair, getProfile) {
  if (!pair) return null
  const {a,b,mix} = pair
  if (!a || !b || !Number.isFinite(mix) || mix < 0 || mix > 1 || a.run !== b.run ||
      (a !== b && b.t-a.t !== STEP)) return null
  const from = mix < 1 ? getProfile(a) : null
  const to = mix > 0 ? getProfile(b) : null
  if (from && to && sameGrid(a,b)) {
    return { a,b,mix,from,to,profile:mix <= .5 ? from : to }
  }
  const earlier = !to || (from && mix <= .5)
  const frame = earlier ? a : b
  const profile = earlier ? from : to
  return profile ? {a:frame, b:frame, mix:0, profile} : null
}

function sameGrid(a,b) {
  return a.width === b.width && a.height === b.height &&
    a.bounds?.length === 4 && b.bounds?.length === 4 &&
    a.bounds.every((value,i) => value === b.bounds[i])
}

// 新起报的分层云量通常先到，立体剖面仍在下载。只在新剖面缺失时
// 查找能覆盖这一时刻的上一轮缓存，沿用它自己的起报、格网和读数。
export function availableVolume(pair, getProfile, frames, ms, now) {
  const current = volumeSelection(pair, getProfile)
  if (!pair?.a || !Array.isArray(frames) || (current && (current.mix || !pair.mix))) return current
  const older = frames.filter(f => f?.run < pair.a.run && Math.abs(f.t - ms) < STEP && getProfile(f))
  const fallback = volumeSelection(resolveCloud('forecast', older, ms, now), getProfile)
  if (fallback && (fallback.mix || !pair.mix)) return fallback

  // 仅在普通云量预报连续、同批同格网且中间恰缺一个剖面时，用两侧
  // 真帧做显示过渡。保持缓存缺帧标记，数值仍读原帧，不写入模拟数据。
  const gap = getProfile(pair.a) ? pair.b : pair.a
  if (!gap || getProfile(gap) || pair.a.run !== pair.b?.run ||
      !Number.isFinite(ms) || ms < now || ms > now + 48*HOUR) return current
  const neighbor = delta => frames.find(f => f?.run === gap.run && f.t === gap.t + delta &&
    f.t >= gap.run && sameGrid(gap,f))
  const a = neighbor(-STEP), b = neighbor(STEP)
  if (!a || !b || ms <= a.t || ms >= b.t) return current
  const from = getProfile(a), to = getProfile(b)
  if (!from || !to) return current
  const mix = (ms-a.t)/(2*STEP)
  return {a,b,mix,from,to,profile:mix <= .5 ? from : to, gap:gap.t}
}

export function nearestIndex(frame, lng, lat) {
  const { bounds, width, height } = frame
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) ||
      !Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 2) return -1
  const [w, s, e, n] = bounds
  if (w >= e || s >= n || lng < w || lng > e || lat < s || lat > n) return -1
  const col = Math.round((lng - w) * (width - 1) / (e - w))
  const row = Math.round((n - lat) * (height - 1) / (n - s))
  return row * width + col
}

// 卫星与预报分开读取，保留拼图原始强度，不转换成云量。
export function sampleInfrared(selection, lng, lat) {
  const a = selection?.a
  if (!a?.ir || !Number.isFinite(lng) || !Number.isFinite(lat)) return null
  const value = a.ir[nearestIndex(a, lng, lat)]
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null
}

// 最近格点仅作读数，不能把红外影像强度解读为云量百分比。
export function sampleCloud(selection, lng, lat) {
  const { a, b, mix } = selection ?? {}
  if (!a || !b || a.ir || b.ir || !Number.isFinite(lng) || !Number.isFinite(lat) ||
      !Number.isFinite(mix) || mix < 0 || mix > 1) return null
  const i = nearestIndex(a, lng, lat)
  const j = a === b ? i : nearestIndex(b, lng, lat)
  if (i < 0 || j < 0) return null
  const result = {}
  for (const key of bands) {
    const x = a[key]?.[i], y = b[key]?.[j]
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) return null
    result[key] = Math.round(x + mix * (y - x))
  }
  return result
}
