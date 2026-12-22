import { beijing, firstDate, hour, lastDate, minute, parseBeijingMinute } from './time.js'

const firstInstant = parseBeijingMinute(firstDate + 'T00:00')
const lastInstant = parseBeijingMinute(lastDate + 'T23:59')

// 时间轴末端和链接使用同一上限，确保拖到最后一分钟仍能刷新恢复。
export const timelineEnd = start => Math.min(start + 48 * hour, lastInstant)

function planMinute(value) {
  if (!Number.isSafeInteger(value) || value < firstInstant || value >= lastInstant + minute) return null
  return Math.floor(value / minute) * minute
}

function planStart(start, ms) {
  // 没有起点的旧链接和无效起点仍可恢复选中的时刻。孤立的起点不能改动当前时间。
  return ms !== null && start !== null && start <= ms && ms <= timelineEnd(start) ? start : ms
}

function validId(value) {
  return Number.isInteger(value) && value > 0 && value <= 2147483647
}

// 分享链接只接受本地机位编号、北京时间和地图模式。重复值按无效处理。
export function readPlan(href = location.href) {
  const params = new URL(href).searchParams
  const single = key => params.getAll(key).length === 1 ? params.get(key) : null
  const spot = single('spot')
  const id = /^[1-9]\d{0,9}$/.test(spot) ? Number(spot) : null
  const ms = parseBeijingMinute(single('at'))
  return {
    id: validId(id) ? id : null,
    ms,
    start: planStart(parseBeijingMinute(single('start')), ms),
    is3D: single('mode')?.toLowerCase() !== '2d',
  }
}

// 仅从白名单字段生成完整链接，不沿用旧参数或哈希中的坐标、文件名等信息。
export function planURL({ id, ms, start, is3D }, href = location.href) {
  const url = new URL(href)
  const query = []
  if (validId(id)) query.push('spot=' + id)
  const at = planMinute(ms)
  const from = planStart(planMinute(start), at)
  if (at !== null) query.push('at=' + beijing(at).slice(0, 16))
  if (from !== at) query.push('start=' + beijing(from).slice(0, 16))
  query.push('mode=' + (is3D === false ? '2d' : '3d'))
  url.search = query.join('&')
  url.hash = ''
  return url.href
}

let timer, lastWrite = -Infinity
export function writePlan(plan) {
  const href = planURL(plan)
  // 连续拖动时最多每半秒改一次地址栏。调用方随时可直接复制本次返回的精确链接。
  clearTimeout(timer)
  if (href === location.href) return href
  const apply = () => {
    history.replaceState(history.state, '', href)
    lastWrite = Date.now()
  }
  const remaining = 500 - (Date.now() - lastWrite)
  if (remaining > 0) timer = setTimeout(apply, remaining)
  else apply()
  return href
}
