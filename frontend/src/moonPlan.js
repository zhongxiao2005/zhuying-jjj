import { minute, clock, dateLabel } from './time.js'
import { timelineEnd } from './planLink.js'

// 天文黑夜的首、末分钟都可取景，保留跨午夜和只有一分钟的片段。
export function moonPlan(forecast, start) {
  const last = timelineEnd(start)
  const windows = []
  for (const slot of forecast?.darkWindows ?? []) {
    const a = Math.max(start, Date.parse(slot.start))
    const b = Math.min(last, Date.parse(slot.end))
    if (!(b >= a)) continue
    const endDay = dateLabel(b) === dateLabel(a) ? '' : dateLabel(b) + ' '
    const label = dateLabel(a) + ' ' + clock(a) + (b === a ? '' : '–' + endDay + clock(b))
    windows.push({a,b,label,target:Math.floor((a+b)/(2*minute))*minute})
  }
  const events = (forecast?.moonEvents ?? []).map(item => ({kind:item.kind,ms:Date.parse(item.time)}))
    .filter(item => item.ms >= start && item.ms <= last && ['rise','set'].includes(item.kind))
  return {windows, events}
}
