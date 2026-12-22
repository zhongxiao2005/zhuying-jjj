<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { beijing } from '../time.js'

// 单独读取设备时钟，拖动拍摄时间轴或打开分享链接都不会更改这里的时间。
const now = ref(beijing(Date.now()))
let timer
function sync() {
  clearTimeout(timer)
  if (document.hidden) return
  const ms = Date.now()
  now.value = beijing(ms)
  timer = setTimeout(sync, 1000 - ms % 1000)
}
onMounted(() => {
  sync()
  document.addEventListener('visibilitychange', sync)
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', sync)
})
</script>

<template>
  <time class="live-clock" :datetime="now.slice(0, 19) + '+08:00'" aria-live="off">
    <span>实时 · 北京时间</span> {{ now.slice(0, 10) }} <b>{{ now.slice(11, 19) }}</b>
  </time>
</template>

<style scoped>
.live-clock {
  position: absolute;
  top: calc(var(--top) - 24px);
  left: var(--gap);
  display: flex;
  gap: 6px;
  align-items: baseline;
  font-size: 13px;
  line-height: 20px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 4px #000, 0 0 8px #000;
  pointer-events: none;
}
.live-clock span { color: var(--gold); font-size: 12px }
@media (max-width: 740px) {
  .live-clock {
    left: auto;
    right: var(--gap);
    top: calc(var(--top) - 17px);
    gap: 4px;
    font-size: 11px;
    line-height: 15px;
  }
  .live-clock span { font-size: 10px }
}
</style>
