import { sunTimes } from './demo.js'

export const minute = 60_000
export const hour = 60 * minute
export const day = 24 * hour
export const currentMinute = () => Math.floor(Date.now() / minute) * minute
export const firstDate = '1901-01-01'
export const lastDate = '2099-12-31'

// 所有时间均按北京时间显示，包括系统设置为其他时区的电脑。
export function beijing(ms) {
  return new Date(ms + 8 * hour).toISOString()
}
export function clock(ms) {
  return beijing(ms).slice(11, 16)
}
export function dateLabel(ms) {
  return beijing(ms).slice(5, 10).replace('-', '月') + '日'
}

// 日期输入与规划链接共用严格的北京时间格式，拒绝无效闰日和 24:00 自动进位。
export function parseBeijingMinute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null
  const date = value.slice(0, 10)
  if (date < firstDate || date > lastDate) return null
  const time = Date.parse(value + ':00+08:00')
  return Number.isFinite(time) && beijing(time).slice(0, 16) === value ? time : null
}

export function datePlan(date, selected) {
  const start = parseBeijingMinute(date + 'T00:00')
  if (start === null) return null
  // 预览保留当前时分。滑轨覆盖所选日和次日，不漏掉当天清晨。
  return { start, ms: parseBeijingMinute(date + 'T' + clock(selected)) }
}

// 滑轨可选 2099 年最后一分钟，后端窗口右端则是排他边界。
const lastMinute = parseBeijingMinute(lastDate + 'T23:59')

// 后端按整点取报，首个推荐窗口可能已有一部分过去。只跳到滑轨覆盖的有效整分钟。
export function bestWindow(window, start) {
  if (!window) return null
  const left = Math.max(start, Math.ceil(Date.parse(window.start) / minute) * minute)
  const right = Math.min(start + 48 * hour, lastMinute + minute, Date.parse(window.end))
  if (!(right > left)) return null
  const target = Math.floor((left + right) / (2 * minute)) * minute
  // 逐分钟可见的窗口显示实际能选的最后一分钟，切勿把刚好被挡住的右端点标成可见。
  const shownEnd = Math.min(window.visible_minutes > 0 ? (Math.ceil(right / minute) - 1) * minute : right, lastMinute)
  const endDate = dateLabel(left) === dateLabel(shownEnd) ? '' : dateLabel(shownEnd) + ' '
  const label = dateLabel(left) + ' ' + clock(left) + (left === shownEnd ? '' : '–' + endDate + clock(shownEnd))
  const result = { left, right, target, label, score: window.score }
  if (window.visible_minutes > 0) result.visibleMinutes = 1 + (shownEnd - left) / minute
  return result
}

export function sunAt(spot, ms, forecast) {
  const date = beijing(ms).slice(0, 10)
  const sun = forecast?.days?.get(date)?.sun
  if (!sun) {
    const { sunrise, sunset } = sunTimes(spot, ms)
    return { sunrise, sunset, morning: sunrise + 15 * minute, evening: sunset + 20 * minute }
  }
  // 后端的黄金、蓝调窗口为北京时间，快捷按钮跳到窗口中间的整分钟。
  const local = time => Date.parse(date + 'T' + time + ':00+08:00')
  const midpoint = ([a, b]) => Math.round((local(a) + local(b)) / (2 * minute)) * minute
  return {
    sunrise: Date.parse(sun.sunrise), sunset: Date.parse(sun.sunset),
    morning: midpoint(sun.golden_hour_morning), evening: midpoint(sun.blue_hour_evening),
  }
}

// 从当前选中分钟起向前找，跨天拖动后也不回到此前的拍摄窗口。
export function windows(spot, start, forecast) {
  const today = sunAt(spot, start, forecast)
  const tomorrow = sunAt(spot, start + day, forecast)
  const midnight = Math.floor((start + 8 * hour) / day) * day - 8 * hour
  return {
    morning: today.morning >= start ? today.morning : tomorrow.morning,
    evening: today.evening >= start ? today.evening : tomorrow.evening,
    night: midnight + (start <= midnight + 2 * hour ? 2 : 26) * hour,
  }
}
