<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Play, Pause, Sunrise, Sunset, MoonStar, RotateCcw } from '@lucide/vue'
import { beijing, bestWindow, clock, currentMinute, dateLabel, datePlan, firstDate, lastDate,
  hour, minute, day, sunAt, windows } from '../time.js'
import { timelineEnd } from '../planLink.js'
import { playTimeline } from '../timelinePlayback.js'

const ms = defineModel({ type: Number, required: true })
const emit = defineEmits(['now'])
const start = defineModel('start', { type: Number, required: true })
const props = defineProps({ spot: Object, forecast: Object, initialTime: Number, showDemo: Boolean })
const selectedDate = computed(() => beijing(ms.value).slice(0, 10))
const sample = computed(() => props.forecast?.source === 'sample')
const end = computed(() => timelineEnd(start.value))
const span = computed(() => end.value - start.value)
const full = computed(() => span.value === 48 * hour)
const limitLabel = '时间轴截至 ' + lastDate + ' 23:59'
const fraction = duration => 100 * duration / Math.max(minute, span.value) + '%'
const position = t => fraction(t - start.value)
const presets = computed(() => windows(props.spot, ms.value, props.forecast))
function shortcutTitle(t) {
  return t > end.value ? '当前时间轴内没有下一次时段' : '跳至 ' + dateLabel(t) + ' ' + clock(t)
}
const best = computed(() => {
  const valid = ['cache', 'open-meteo'].includes(props.forecast?.source) && !props.forecast.fallback
  if (!valid && !(props.showDemo && sample.value)) return null
  return bestWindow(props.forecast.best, start.value)
})
const ticks = computed(() => {
  const minutes = span.value / minute
  const count = Math.min(8, minutes)
  if (!count) return [start.value]
  return Array.from({ length: count + 1 }, (_, i) => start.value + Math.round(minutes * i / count) * minute)
})
const events = computed(() => [0, 1, 2].flatMap(offset => {
  const { sunrise, sunset } = sunAt(props.spot, start.value + offset * day, props.forecast)
  return [{ time: sunrise, name: '日出' }, { time: sunset, name: '日落' }]
}).filter(event => event.time >= start.value && event.time <= end.value))

const playing = ref(false)
const following = ref(!Number.isFinite(props.initialTime))
let cancelPlayback, tick
function stopFrames() {
  cancelPlayback?.()
  cancelPlayback = undefined
}
function pause() {
  stopFrames()
  playing.value = false
}
// 手动取景和播放期间冻结起点，避免后台回到前台时改动摄影师选定的时刻。
function followNow() {
  pause()
  clearTimeout(tick)
  following.value = true
  if (document.hidden) return
  start.value = ms.value = currentMinute()
  tick = setTimeout(resumeClock, minute - Date.now() % minute)
}
function resumeClock() {
  clearTimeout(tick)
  stopFrames()
  if (document.hidden) return
  if (following.value) return followNow()
  // 切回页面从新帧重新计时，后台经过的时间不计入播放。
  if (playing.value) cancelPlayback = playTimeline(steps => {
    const next = Math.min(ms.value + steps * minute, end.value)
    ms.value = next
    if (next >= end.value) pause()
  })
}
function stopFollowing() {
  clearTimeout(tick)
  following.value = false
}
function changeDate(event) {
  const plan = datePlan(event.target.value, ms.value)
  if (!plan) return
  stopFollowing()
  pause()
  start.value = plan.start
  ms.value = plan.ms
}
function seek(time) {
  stopFollowing()
  pause()
  ms.value = Math.max(start.value, Math.min(end.value, time))
}
function play() {
  if (playing.value) return pause()
  stopFollowing()
  if (ms.value >= end.value) ms.value = start.value
  playing.value = true
  resumeClock()
}
function restore(anchor, time) {
  stopFollowing()
  pause()
  start.value = anchor
  ms.value = time
}
defineExpose({ pause, seek, restore, followNow, following })
onMounted(() => {
  if (following.value) followNow()
  document.addEventListener('visibilitychange', resumeClock)
})
onBeforeUnmount(() => {
  pause()
  clearTimeout(tick)
  document.removeEventListener('visibilitychange', resumeClock)
})
</script>

<template>
  <section class="glass timeline" :aria-label="full ? '48 小时时间轴' : limitLabel">
    <div class="time-head">
      <button class="play" :aria-label="playing ? '暂停' : '自动播放'" :disabled="!span" @click="play">
        <Pause v-if="playing" :size="17" /><Play v-else :size="17" fill="currentColor" />
      </button>
      <strong>{{ clock(ms) }}</strong>
      <input class="date" type="date" :min="firstDate" :max="lastDate" :value="selectedDate"
        aria-label="选择拍摄日期" title="按北京时间选择日期，查看当天和次日的拍摄窗口"
        @change="changeDate" @blur="$event.target.value = selectedDate">
      <span class="zone">北京时间<small v-if="sample"
        :title="showDemo ? '天气和评分仅供演示' : '当前没有有效天气预报，仍可规划天文时刻'">
        {{ showDemo ? '天气示例' : '仅天文规划' }}
      </small></span>
      <div class="shortcuts">
        <button @click="followNow(); emit('now')" :aria-pressed="following" title="跟随当前北京时间，按分钟更新"><RotateCcw />现在</button>
        <button :title="shortcutTitle(presets.morning)" :disabled="presets.morning > end" @click="seek(presets.morning)"><Sunrise />日出黄金</button>
        <button :title="shortcutTitle(presets.evening)" :disabled="presets.evening > end" @click="seek(presets.evening)"><Sunset />日落蓝调</button>
        <button :title="shortcutTitle(presets.night)" :disabled="presets.night > end" @click="seek(presets.night)"><MoonStar />深夜星空</button>
      </div>
    </div>
    <div class="time-track">
      <span v-for="e in events" :key="e.time" class="event" :style="{left:position(e.time)}"
        :title="e.name + ' ' + clock(e.time)">
        <Sunrise v-if="e.name === '日出'" /><Sunset v-else />
      </span>
      <input type="range" :min="start" :max="end" :step="minute" :value="ms" :disabled="!span"
        :aria-label="full ? '未来48小时时间轴' : limitLabel" :aria-valuetext="dateLabel(ms) + clock(ms)"
        @input="seek(Number($event.target.value))">
      <span v-if="best" class="best-period" role="img"
        :aria-label="(sample ? '示例窗口 ' : best.visibleMinutes ? '地形可见窗口 ' : forecast?.moonless ? '连续无月黑夜 ' + forecast.moonless + ' 分钟 ' : '最佳窗口 ') + best.label"
        :style="{'--offset':position(best.left), width:fraction(Math.min(best.right, end) - best.left)}" />
      <div class="ticks">
        <span v-for="(tick, i) in ticks" :key="tick">{{ full && i === 8 ? '+48h' : clock(tick) }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.time-head .date {
  width: 128px;
  font-size: 12px;
  padding: 5px 6px;
  color: inherit;
  background: transparent;
  cursor: pointer;
}
.zone small { display: block; color: var(--gold); font-size: 11px; }
@media (max-width: 835px) {
  .time-head .date { width: 116px; font-size: 11px; padding: 4px; }
  .zone small { font-size: 10px; }
}
@media (min-width: 741px) and (max-width: 835px) {
  .time-head { gap: 8px; }
  .shortcuts { gap: 10px; }
}
@media (max-width: 380px) {
  .time-head .date { width: 108px; padding: 3px; }
  .time-head strong { font-size: 20px; }
  .time-head .zone { font-size: 10px; width: 40px; line-height: 1.25; }
}
.best-period {
  position: absolute;
  left: min(var(--offset), calc(100% - 3px));
  top: 34px;
  height: 3px;
  min-width: 3px;
  background: var(--gold);
  box-shadow: 0 0 5px var(--gold);
  border-radius: 2px;
  pointer-events: none;
}
.shortcuts [aria-pressed=true] { color: var(--gold); }
</style>
