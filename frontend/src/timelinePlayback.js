// 每秒推进 15 个模拟分钟。以整数微秒累计，仅跨过整分钟时通知地图和天气图层。
const rate = 15
const second = 1_000_000

export function playTimeline(advance) {
  let previous, remainder = 0
  let id = requestAnimationFrame(frame)
  function frame(timestamp) {
    if (id === null) return
    const now = Math.round(timestamp * 1000)
    const elapsed = Math.max(0, now - (previous ?? now))
    previous = now
    // 慢帧最多走两分钟，丢弃超出的延迟，后面的帧也不追赶。
    remainder += Math.min(2 * second, elapsed * rate)
    const steps = Math.floor(remainder / second)
    remainder %= second
    if (steps) advance(steps)
    // 到达终点时 advance 会同步取消本次播放。
    if (id !== null) id = requestAnimationFrame(frame)
  }
  return () => {
    if (id !== null) cancelAnimationFrame(id)
    id = null
  }
}
