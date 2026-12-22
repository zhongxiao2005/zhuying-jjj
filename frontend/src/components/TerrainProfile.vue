<script setup>
import { computed, ref, watch } from 'vue'
const props = defineProps({ profile: {type:Object, required:true} })
const emit = defineEmits(['height'])
const height = ref(props.profile.target_height_m)
watch(() => props.profile.target_height_m, value => { height.value = value })
const pointIndex = ref(0)
const points = computed(() => props.profile.samples)
const current = computed(() => points.value[pointIndex.value])
const m = n => Number.isFinite(n) ? n.toFixed(1) + ' m' : '缺测'
const km = n => n >= 1000 ? (n/1000).toFixed(2) + ' km' : m(n)
const labels = {unknown:'遮挡待核对', blocked:'可能遮挡', likely_clear:'未发现明显遮挡'}
const status = computed(() => props.profile.transition_conflict ? labels.unknown : labels[props.profile.status] ?? labels.unknown)
const levels = computed(() => {
  const zooms = props.profile.zoom_levels
  if (!Array.isArray(zooms)) return ''
  return [...new Set(zooms.filter(z => Number.isInteger(z) && z >= 0))]
    .sort((a,b) => a-b).map(z => 'z' + z).join(' / ')
})
const spacing = n => Number.isFinite(n) && n > 0 ? m(n) : null
const coverage = computed(() => {
  const fine = spacing(props.profile.finest_resolution_m)
  const coarse = spacing(props.profile.resolution_m)
  if (fine && coarse && fine !== coarse) return '沿途像元间隔 · 最细 ' + fine + ' · 最粗 ' + coarse
  if (coarse) return '沿途像元间隔约 ' + coarse
  return fine ? '最细像元间隔约 ' + fine : '沿途像元间隔未知'
})
// 旧版仅有沿途汇总值，不能把整条路径最粗的像元间隔当作光标位置的读数。
const localSpacing = computed(() => {
  if (!current.value || !Object.hasOwn(current.value, 'resolution_m')) return ''
  const { resolution_m, zoom } = current.value
  const value = spacing(resolution_m)
  const level = Number.isInteger(zoom) && zoom >= 0 ? ' · z' + zoom : ''
  return (value ? '此处像元间隔约 ' + value : '此处像元间隔未知') + level
})
const pointLabel = computed(() => {
  const p = current.value
  return p && ['距机位 ' + km(p.distance_m), '海拔 ' + m(p.elevation_m),
    '视线海拔 ' + m(p.sight_m), '净空 ' + m(p.clearance_m), localSpacing.value].filter(Boolean).join('，')
})
watch(points, data => {
  const obstruction = props.profile.obstruction_distance_m
  pointIndex.value = obstruction == null ? Math.floor(data.length / 2)
    : Math.max(0,data.findIndex(p => p.distance_m === obstruction))
}, {immediate:true})
const chart = computed(() => {
  const values = points.value.flatMap(p=>[p.sight_m,p.elevation_m]).filter(Number.isFinite)
  if (!values.length || !props.profile.distance_m) return null
  const low = Math.min(...values), high = Math.max(...values)
  const x = p => p.distance_m / props.profile.distance_m * 300
  const y = v => 106 - (v - low) / Math.max(high-low,1) * 96
  function line(key) {
    let move = true
    return points.value.map(p => {
      if (!Number.isFinite(p[key])) { move = true; return '' }
      const path = (move ? 'M' : 'L') + x(p).toFixed(2) + ',' + y(p[key]).toFixed(2)
      move = false
      return path
    }).join(' ')
  }
  return {ground:line('elevation_m'), sight:line('sight_m'), x, y, high, low}
})
function inspect(e) {
  const rect = e.currentTarget.getBoundingClientRect()
  const distance = (e.clientX-rect.left) / rect.width * props.profile.distance_m
  pointIndex.value = points.value.reduce((best, p, i, rows) =>
    Math.abs(p.distance_m-distance) < Math.abs(rows[best].distance_m-distance) ? i : best,0)
}
</script>
<template>
  <details class="section">
    <summary>地形剖面 · {{ status }}</summary>
    <p v-if="profile.transition_conflict" class="caution">过渡带的粗细地形网格对遮挡判断有分歧，需现场核对。</p>
    <p v-else>{{ profile.reason }}</p>
    <p v-if="profile.fallback_count > 0" class="caution">覆盖区内有 {{ profile.fallback_count }} 个采样点的地形层不完整，已尝试回退到可用网格。</p>
    <p v-if="Number.isFinite(profile.minimum_target_height_m) && profile.minimum_target_height_m > 0">
      按沿途采样，目标顶部离地约需 {{ Math.ceil(profile.minimum_target_height_m * 10) / 10 }} 米才能越过地形。
      这里仅估算几何临界高度，未计入判定余量、树木和建筑。
    </p>
    <form @submit.prevent="emit('height',height)">
      <label>目标离地 <input type="number" min="0" max="1000" step="0.1" required v-model.number="height" aria-label="目标离地高度（米）"> 米</label>
      <button type="submit" :disabled="height === profile.target_height_m">重算</button>
    </form>
    <template v-if="chart && current">
      <div class="keys"><span>机位　<span class="ground">地形</span>　<span class="sight">视线</span></span>目标</div>
      <svg viewBox="0 0 300 116" role="img" aria-label="机位到目标的地形和视线剖面" @pointermove="inspect" @click="inspect">
        <path :d="chart.ground" fill="none" stroke="var(--blue)" stroke-width="2" />
        <path :d="chart.sight" fill="none" stroke="var(--gold)" stroke-width="1.6" stroke-dasharray="5 3" />
        <line :x1="chart.x(current)" :x2="chart.x(current)" y1="0" y2="116" stroke="#ffffff88"/>
        <circle v-if="Number.isFinite(current.elevation_m)" :cx="chart.x(current)" :cy="chart.y(current.elevation_m)" r="3.5"
          :fill="current.clearance_m < 0 ? '#ff8468' : 'white'" />
      </svg>
      <input type="range" aria-label="剖面采样点" :aria-valuetext="pointLabel" min="0" :max="points.length - 1" v-model.number="pointIndex">
      <p>距机位 {{ km(current.distance_m) }} · 海拔 {{ m(current.elevation_m) }}</p>
      <p>视线海拔 {{ m(current.sight_m) }} · 净空 {{ m(current.clearance_m) }}</p>
      <p v-if="localSpacing" class="ground">{{ localSpacing }}</p>
      <p v-if="profile.obstruction_distance_m != null">最小净空 {{ m(profile.min_clearance_m) }}，位于距机位 {{ km(profile.obstruction_distance_m) }} 处。</p>
    </template>
    <p>剖面地面估高 · 起点 {{ m(profile.start_elevation_m) }} · 目标 {{ m(profile.end_elevation_m) }}</p>
    <p>视高 {{ profile.observer_height_m }} m<template v-if="levels"> · Mapzen 地形 {{ levels }}</template></p>
    <p>{{ coverage }}</p>
    <p>像元间隔仅表示地形网格的疏密，不代表观测精度。剖面估高可能与机位海拔有差异。纵轴按地形范围缩放。</p>
    <p>{{ profile.note }}</p>
    <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noreferrer">{{ profile.source }}</a>
  </details>
</template>
<style scoped>
summary, a { color:var(--blue); cursor:pointer }
.ground { color:var(--blue) }
.caution { color:var(--gold) }
summary { padding:3px 0 }
p { margin:5px 0; overflow-wrap:anywhere }
form,.keys { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:5px; margin-top:7px }
button,.sight { color:var(--gold) }
input[type=number],button { background:transparent; border:1px solid var(--line); padding:4px 8px; border-radius:6px }
input[type=number] { color:white; width:70px }
svg { display:block; width:100%; cursor:crosshair; background:#0002; margin:4px 0 }
input[type=range] { width:100%; accent-color:var(--gold) }
</style>
