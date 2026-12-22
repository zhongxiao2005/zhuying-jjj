import { bestWindow, minute } from './time.js'

export const moonlessDurations = [30, 60, 90]

// 无月连续时长是硬条件。时间轴推进后，裁短的窗口不能继续以原时长推荐。
export function moonlessSlot(night, minutes, start) {
  if (!moonlessDurations.includes(minutes)) return null
  const slot = night?.moonless_windows?.[minutes]
  if (!slot || slot.moonless_minutes !== minutes || !Number.isFinite(slot.score)
    || slot.score < 0 || slot.score > 100
    || !Number.isFinite(slot.max_cloud_cover) || slot.max_cloud_cover < 0 || slot.max_cloud_cover > 100
    || !Number.isFinite(slot.max_wind_speed) || slot.max_wind_speed < 0) return null
  const period = bestWindow(slot, start)
  if (!period || period.left !== Date.parse(slot.start) || period.right !== Date.parse(slot.end)
    || period.right - period.left !== minutes * minute || period.target !== Date.parse(slot.midpoint)) return null
  return slot
}

export function moonlessHint(report, minutes) {
  const nights = report?.items?.map(item => item.windows?.night).filter(Boolean) ?? []
  const missing = nights.filter(night => !Object.hasOwn(night.moonless_windows ?? {}, minutes)).length
  if (!missing) return ''
  return missing === nights.length
    ? '当前后端未提供连续无月窗口，请切回原推荐或更新后端。'
    : '部分机位缺少连续无月窗口字段，已从结果中排除。'
}

export function moonlessWeather(slot) {
  return `最高云量 ${slot.max_cloud_cover}% · 最大风速 ${slot.max_wind_speed} km/h`
}
