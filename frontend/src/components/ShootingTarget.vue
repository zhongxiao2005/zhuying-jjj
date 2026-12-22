<script setup>
import { computed, ref, watch } from 'vue'
import { Crosshair } from '@lucide/vue'
import { alignmentAt, alignmentWindows } from '../alignment.js'
import { request } from '../api.js'
import { clock, dateLabel } from '../time.js'
import { reviewedTarget } from '../preview/fieldNotes.js'
import TerrainProfile from './TerrainProfile.vue'
import TargetWindows from './TargetWindows.vue'

const props = defineProps({ spot:Object, target:Object, ms:Number, start:Number, forecast:Object })
const emit = defineEmits(['choose','clear','seek','use-target'])
const verified = computed(() => reviewedTarget(props.spot))
const result = ref(null)
const loading = ref(false)
const error = ref('')
const above = ref(0)
const position = p => ({ lng:p.lng, lat:p.lat })
watch(() => props.target, () => { above.value = 0 })
const profile = computed(() => result.value?.profile)
watch([() => props.target, above], async ([target, height], old, cleanup) => {
  if (target !== old[0]) result.value = null
  error.value = ''
  loading.value = !!target
  if (!target) return
  const control = new AbortController()
  cleanup(() => control.abort())
  try {
    const data = await request('/sightline', {signal:control.signal,
      body:{ origin:position(props.spot), target:position(target), target_height_m:height }})
    if (!control.signal.aborted) result.value = data
  } catch (e) {
    if (!control.signal.aborted) error.value = e.status === 422 ? e.message : '本地剖面服务暂不可用'
    if (!control.signal.aborted) result.value = null
  } finally {
    if (!control.signal.aborted) loading.value = false
  }
}, {immediate:true})
const now = computed(() => alignmentAt(props.spot, props.target, props.ms, props.forecast, result.value?.azimuth))
const matches = computed(() => alignmentWindows(props.spot, props.target, props.start, props.forecast, result.value?.azimuth))
const bodies = computed(() => [now.value?.sun, now.value?.moon].filter(Boolean))
const distance = computed(() => result.value?.distance_m < 1000
  ? Math.round(result.value.distance_m) + ' m' : (result.value.distance_m / 1000).toFixed(2) + ' km')
const label = body => body === 'sun' ? '太阳' : '月亮'
function difference(item) {
  const delta = Math.abs(item.delta)
  if (!item.aboveHorizon) return '地平线下'
  return delta < 0.05 ? '同向' : item.side + ' ' + delta.toFixed(1) + '°'
}
</script>

<template>
  <div class="aim">
    <div class="aim-head">
      <button v-if="verified && target !== verified" @click="emit('use-target',verified)">使用核实目标 · {{ verified.name }}</button>
      <button @click="emit('choose')"><Crosshair :size="14"/>{{ target ? '重新选目标' : '地图选拍摄目标' }}</button>
      <button v-if="target" @click="emit('clear')">清除目标</button>
    </div>
    <template v-if="target">
      <p v-if="target === verified">
        {{ verified.name }} · {{ spot.field_notes.target.checked }} 查证
        <a :href="spot.field_notes.target.station_source" target="_blank" rel="noopener noreferrer">站位来源</a>
        <a :href="spot.field_notes.target.source" target="_blank" rel="noopener noreferrer">目标来源</a>
      </p>
      <p v-if="error" role="status">{{ error }} · 方向按球面近似计算</p>
      <p v-else-if="loading" role="status">正在分析沿途地形…</p>
      <p v-else-if="result?.notice">{{ result.notice }}</p>
      <p class="azimuth" v-if="now">
        目标方位 {{ now.bearing.toFixed(1) }}°<span v-if="result"> · {{ distance }}</span>
      </p>
      <p v-for="item in bodies" :key="item.body">{{ label(item.body) }} · {{ difference(item) }} · 高度 {{ item.elevation.toFixed(1) }}°</p>
      <div v-if="profile" v-show="!loading">
        <TargetWindows :profile="profile" :spot="spot" :target="target"
          :bearing="result.azimuth" :ms="ms" :start="start" :forecast="forecast" @seek="emit('seek',$event)" />
      </div>
      <details v-if="bodies.length" class="alignment">
        <summary>日月接近目标方向 · {{ matches.length }} 段</summary>
        <p>面向目标，以真北为 0°。只筛选地平线以上、方位差不超过 2° 的时刻。跳转到角差最小的分钟。月亮位置按{{ forecast?.moonTrack ? '五分钟' : '小时' }}轨迹插值。</p>
        <button v-for="item in matches" :key="item.body + item.start" @click="emit('seek',item.ms)">
          <span>{{ label(item.body) }} · {{ dateLabel(item.start) }} {{ clock(item.start) }}–{{ dateLabel(item.start) === dateLabel(item.end) ? '' : dateLabel(item.end) + ' ' }}{{ clock(item.end) }}</span>
          <span>{{ item.terrainStatus === 'blocked' ? '地形遮日' : '高度 ' + item.elevation.toFixed(1) + '°' }} ›</span>
        </button>
        <p v-if="!matches.length">所选时间轴内没有符合条件的时段。</p>
        <p>方位相近不能保证日月与目标重合。未考虑月亮遮挡、建筑、树木或天气。</p>
      </details>
      <TerrainProfile v-if="profile" :profile="profile" :inert="loading" @height="above = $event" />
      <p>{{ target === verified ? '核实目标' : '手选目标' }} {{ target.lng.toFixed(5) }}°E　{{ target.lat.toFixed(5) }}°N，本次选择仅保留在本页。</p>
    </template>
  </div>
</template>

<style scoped>
.aim { font-size:12px; line-height:1.6; color:var(--muted); }
.aim-head, .alignment button { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px }
.aim-head button { display:flex; align-items:center; gap:5px; color:var(--blue); padding:5px 0 }
.aim p { margin:4px 0 }
.aim a { color:var(--blue); margin-left:4px }
.azimuth { color:white; font-weight:600 }
summary { cursor:pointer; color:var(--blue); padding:3px 0 }
.alignment button { width:100%; padding:5px 0; color:var(--gold); border-bottom:1px solid var(--line); }
</style>
