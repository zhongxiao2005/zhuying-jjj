import { districtOf } from './demo.js'
import { hour, bestWindow } from './time.js'
import { publishedMedia } from './preview/publishedMedia.js'
import { gapLabel } from './scoreInputs.js'
import { moonlessDurations, moonlessSlot } from './moonless.js'

export { moonlessSlot }

export const tripKinds = {
  sunset: {key:'sunset', theme:'日落', label:'当日日落'},
  sunrise: {key:'sunrise', theme:'日出', label:'次日日出'},
  stars: {key:'night', theme:'星空', label:'当晚星空'},
}

export function tripKind(mode, visible = false, moonless = 0) {
  const kind = tripKinds[mode]
  if (mode === 'stars' && moonlessDurations.includes(moonless)) {
    return { ...kind, moonless, label:`${kind.label} · 连续无月 ${moonless} 分钟` }
  }
  if (!visible || (mode !== 'sunrise' && mode !== 'sunset')) return kind
  return { ...kind, visible: true, label: kind.label + ' · 地形可见' }
}

// 当前日景/星空榜只切换评分口径，不跳到出行榜的中点。机位可能同时有日出、日落和星空窗口。
export function forecastForTheme(data, theme) {
  if (!data || !theme) return data
  const options = data.options ?? {}
  if (Object.hasOwn(options,theme)) return { ...data, best:options[theme], theme }
  if (theme === '日景') {
    // 对齐后端的排序：分数高优先，同分优先较长、较早的时段。
    const length = w => Date.parse(w.end) - Date.parse(w.start)
    const daylight = Object.entries(options)
      .filter(([key,slot]) => key !== '星空' && Number.isFinite(slot?.score))
      .sort(([,a],[,b]) => b.score-a.score || length(b)-length(a) || Date.parse(a.start)-Date.parse(b.start))
    if (daylight.length) return { ...data, theme:daylight[0][0], best:daylight[0][1] }
  }
  // 无对应题材时保留正确的整点主分，不用另一种题材的窗口填空。
  return { ...data, theme, best:theme === '星空' ? data.trips?.night ?? null : null }
}

// 新接口用 null 明确表示没有可见时段。旧接口缺少该字段，不能将它误读成山体遮挡。
export function visibleWindowHint(report, mode) {
  if (mode !== 'sunrise' && mode !== 'sunset') return ''
  const slots = report?.items?.map(item => item.windows?.[mode]).filter(Boolean) ?? []
  const missing = slots.filter(slot => !Object.hasOwn(slot, 'visible_window')).length
  if (!missing) return ''
  return missing === slots.length
    ? '当前后端版本未提供可见分钟窗口，请关闭重选或更新后端。'
    : '部分机位缺少可见分钟窗口字段，已从重选结果中排除。'
}

export function matches(spot, filters) {
  const district = districtOf(spot)
  const words = filters.text.trim().toLowerCase().split(/\s+/)
  const fields = [spot.name, spot.region, district, spot.target, ...spot.themes].join(' ').toLowerCase()
  return (filters.region === '全部' || spot.region === filters.region || district === filters.region)
    && (!filters.media || publishedMedia(spot)[filters.media] === true)
    && !(filters.hideUncertain && spot.station?.needs_check)
    && filters.themes.every(t => spot.themes.includes(t))
    && spot.bortle <= filters.bortle && words.every(word => fields.includes(word))
}

export function nightlightReference(n, period = n?.period) {
  const valid = n?.period && n.period === period && n.quality === 'valid'
    && n.nights >= 3 && Number.isFinite(n.radiance)
  const light = valid ? Number(n.radiance.toFixed(2)) : null
  return {light, label: valid ? light.toFixed(2)
    : n?.quality === 'low' ? '样本少' : n?.period && n.period !== period ? '月份不同' : '缺测'}
}

// 只在同一月合成中比较卫星向上辐亮度，零值也是观测。相同显示值优先观测夜数较多者。
export function byNightlight(spots) {
  const periods = spots.map(s => s.nightlight?.period).filter(Boolean).sort()
  const period = periods.at(-1)
  return spots.map(spot => ({spot, ...nightlightReference(spot.nightlight, period)})).sort((a,b) => {
    if (a.light == null || b.light == null) return Number(a.light == null) - Number(b.light == null)
    return a.light - b.light || b.spot.nightlight.nights - a.spot.nightlight.nights
  })
}

// 混合题材时可统一按日景或星空排序。未获得有效预报的机位仅供点选，不参与排名。
export function sortedSpots(spots, report, ms, mode, now = Date.now(), start = Date.parse(report?.start), sunFilter = '', moonless = 0) {
  const index = Math.floor(ms / hour) - Math.floor(Date.parse(report?.start) / hour)
  const trip = tripKind(mode, sunFilter === 'visible', moonless)
  if (mode === 'stars' && moonless && !trip.moonless) return []
  const midpointOnly = sunFilter === 'midpoint' && (mode === 'sunrise' || mode === 'sunset')
  const byId = new Map(report?.items?.map(item => [item.id, item]))
  // 稳定排序只在无月筛选同分时参考同月 VIIRS，卫星夜光不折算为星空分。
  const entries = trip?.moonless ? byNightlight(spots) : spots.map(spot => ({spot}))
  const rows = entries.map(({spot, label, light}) => {
    const item = byId.get(spot.id)
    if (trip) {
      // 重选在整个黄金时段内计算，可能落在原榜单窗口以外，不能先筛掉原中点被挡的机位。
      const original = item?.windows?.[trip.key]
      const slot = trip.moonless ? moonlessSlot(original, trip.moonless, start)
        : trip.visible ? original?.visible_window : original
      const period = Date.parse(item?.expires_at) > now ? bestWindow(slot,start) : null
      if (!Number.isFinite(period?.score)) return trip.visible || midpointOnly || trip.moonless ? null : {spot, score:null}
      if (midpointOnly && slot.terrain_status !== 'visible') return null
      // 榜单与详情用同一中点，字段不一致时不推荐该窗口。
      if (trip.visible && (slot.terrain_status !== 'visible' || period.score < 0 || period.score > 100
          || !Number.isInteger(slot.visible_minutes) || slot.visible_minutes !== period.visibleMinutes
          || Date.parse(slot.midpoint) !== period.target)) return null
      const row = {spot, score:period.score, period, trip, slot, gap:gapLabel(slot.missing_inputs)}
      if (trip.moonless) row.nightlight = {label, light}
      return row
    }
    const field = mode === 'auto' ? (spot.themes.includes('星空') ? 'night' : 'day') : mode
    const value = Date.parse(item?.expires_at) > now ? item?.[field]?.[index] : null
    const score = Number.isFinite(value) ? value : null
    return {spot, score, gap:score == null ? '' : gapLabel(item.missing_inputs?.[index])}
  })
  return rows.filter(Boolean).sort((a,b) => (b.score ?? -1) - (a.score ?? -1))
}
