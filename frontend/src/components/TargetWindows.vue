<script setup>
import { computed, ref } from 'vue'
import { angularSeparation, exactDirectionAt, hasExactTrack, targetWindows } from '../alignment.js'
import { clock, dateLabel } from '../time.js'

const props = defineProps({
  profile:Object, spot:Object, target:Object, ms:Number, start:Number, forecast:Object, bearing:Number,
})
defineEmits(['seek'])
const limit = ref(1)
const height = computed(() => props.profile.target_elevation_deg)
const available = computed(() => Number.isFinite(height.value) && Number.isFinite(props.bearing)
  && !props.target?.approximate)
const objects = {sun:'太阳', moon:'月亮'}
const tracks = computed(() => Object.keys(objects).filter(body => hasExactTrack(props.forecast,body)))
const angles = computed(() => tracks.value.flatMap(body => {
  const point = exactDirectionAt(body, props.ms, props.forecast)
  if (!point || point.elevation <= 0) return []
  const angle = angularSeparation(point.azimuth, point.elevation, props.bearing, height.value)
  return Number.isFinite(angle) ? [objects[body] + '夹角 ' + angle.toFixed(2) + '°'] : []
}))
const windows = computed(() => available.value ? targetWindows(props.spot, props.target,
  props.start, props.forecast, props.bearing, height.value, limit.value) : [])
const obstruction = computed(() => {
  if (props.profile.status === 'blocked') return '沿途地形可能挡住目标，以下时段仅供几何对照。'
  if (props.profile.status !== 'likely_clear' || props.profile.transition_conflict)
    return '目标通视待核对，请结合下方地形剖面判断。'
  return '采样未发现明显地形遮挡。'
})
function terrainText(item) {
  if (item.body === 'moon') return '月亮遮挡未估算'
  return ({visible:'太阳上缘可见', blocked:'地形遮日', below_horizon:'地平线下'})[item.terrainStatus] || '遮日待核对'
}
</script>

<template>
  <template v-if="available">
    <p class="target-angle">目标仰角 {{ height.toFixed(2) }}° · 离地 {{ profile.target_height_m }} 米</p>
    <p v-if="angles.length">{{ angles.join(' · ') }}</p>
    <details class="target-windows">
      <summary>日月接近目标顶部 · {{ tracks.length ? windows.length + ' 段' : '缺少轨迹' }}</summary>
      <p v-if="!tracks.length">暂无逐分钟太阳或五分钟月亮轨迹，暂不能计算顶部夹角。</p>
      <template v-else>
        <label>目标夹角上限
          <select aria-label="目标夹角上限" v-model.number="limit">
            <option v-for="n in [0.5,1,2]" :key="n" :value="n">{{ n }}°</option>
          </select>
        </label>
        <p>{{ obstruction }}</p>
        <p v-if="tracks.length === 1">仅有{{ objects[tracks[0]] }}轨迹。</p>
        <p v-if="!windows.length">在轨迹覆盖的整分钟内，地平线上方没有符合该夹角的时刻。</p>
        <button v-for="item in windows" :key="item.body + item.start" @click="$emit('seek', item.ms)">
          <span>{{ objects[item.body] }} · {{ dateLabel(item.start) }} {{ clock(item.start) }}<template v-if="item.end !== item.start">–{{ dateLabel(item.start) === dateLabel(item.end) ? '' : dateLabel(item.end) + ' ' }}{{ clock(item.end) }}</template></span>
          <span>{{ terrainText(item) }}</span>
          <strong>跳至 {{ clock(item.ms) }} · 最小夹角 {{ item.separation.toFixed(2) }}° ›</strong>
        </button>
        <p>按日月中心与目标顶部的空间夹角筛选。目标仰角使用地形估高，月亮按五分钟轨迹插值。实际画面还受定位误差、折射、天气和前景遮挡影响。</p>
      </template>
    </details>
  </template>
  <p v-else-if="!Object.hasOwn(profile,'target_elevation_deg')">当前后端未提供目标仰角，请更新本地服务。</p>
  <p v-else>缺少可用的目标方位或高程，无法估算顶部夹角。</p>
</template>

<style scoped>
.target-angle { color:white }
summary { cursor:pointer; color:var(--blue); padding:3px 0 }
label,button { display:flex; align-items:center; justify-content:space-between; gap:4px; flex-wrap:wrap; padding:5px 0 }
select { width:auto; color:var(--gold); background:var(--panel,#132030); border:1px solid var(--line); padding:3px 8px; border-radius:6px }
button { width:100%; text-align:left; color:inherit; border-bottom:1px solid var(--line) }
strong { color:var(--gold); width:100%; font-weight:500 }
p { margin:4px 0 }
</style>
