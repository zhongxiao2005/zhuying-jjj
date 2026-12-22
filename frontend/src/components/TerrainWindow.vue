<script setup>
import { computed } from 'vue'
import { beijing, bestWindow, clock, dateLabel } from '../time.js'
import { tripKinds } from '../catalog.js'
import { terrainAt, terrainEvents } from '../horizon.js'

const props = defineProps({
  ms: { type: Number, required: true },
  start: { type: Number, required: true },
  forecast: Object,
  spot: { type: Object, required: true },
})
const emit = defineEmits(['seek', 'trip'])
const terrain = computed(() => props.forecast?.days?.get(beijing(props.ms).slice(0, 10))?.terrain)
const local = computed(() => props.spot.temporary || props.spot.is_custom)
const events = computed(() => terrainEvents(terrain.value, props.start))
const visibleTrips = computed(() => {
  const trips = props.forecast?.trips
  if (!trips || props.forecast.fallback) return []
  return ['sunset','sunrise'].flatMap(key => {
    const slot = trips[key]?.visible_window
    const period = bestWindow(slot,props.start)
    return period?.visibleMinutes && slot.terrain_status === 'visible'
      ? [{key, theme:tripKinds[key].theme, ...period}] : []
  })
})
const current = computed(() => terrainAt(props.ms, props.forecast))
const delta = computed(() => props.spot.temporary ? null : terrain.value?.delta_m)
const largeGap = computed(() => Number.isFinite(delta.value) && Math.abs(delta.value) >= 100)
const status = {
  below_horizon: '太阳在地平线下',
  unknown: '该方向暂无地形数据',
  blocked: '太阳被地形遮挡',
  visible: '太阳上缘可能可见',
}
const time = ms => Number.isFinite(ms) ? clock(ms) : '暂无'
</script>

<template>
  <details v-if="terrain" :key="spot.id" class="terrain">
    <summary>
      地形{{ local ? '粗估' : '' }} · 首露 {{ time(events[0].ms) }}　末见 {{ time(events[1].ms) }}
      <span v-if="largeGap" class="warn">海拔差大</span>
    </summary>
    <p v-if="largeGap" class="warn">坐标处与档案海拔相差约 {{ Math.round(Math.abs(delta)) }} 米。按地图坐标估算，请核对实际站位，勿当作山顶实测。</p>
    <p v-if="local">此处仅有区域地形，窄山脊可能漏判。遮挡按地面站位计算，楼顶和高台需现场核对。</p>
    <p>{{ dateLabel(ms) }} · 与同海拔无遮挡时相比</p>
    <button v-for="item in events" :key="item.label" type="button" :disabled="item.target == null"
      :title="item.reason || '跳转到' + item.label + '时刻'" @click="emit('seek', item.target)">
      <span>{{ item.label }} {{ time(item.ms) }}</span>
      <span>{{ item.reason || item.shift }}</span>
      <span v-if="!item.reason">跳转</span>
    </button>
    <template v-if="visibleTrips.length">
      <p>黄金时段 · 逐分钟估算太阳上缘可见，点击跳至中点</p>
      <button class="visible-trip" v-for="item in visibleTrips" :key="item.key" type="button" @click="emit('trip', item.key)">
        <span>{{ item.theme }} · {{ item.label }}</span><span>{{ item.visibleMinutes }} 分钟　›</span>
      </button>
    </template>
    <p>{{ clock(ms) }} · {{ status[current?.status] || '暂无太阳位置数据' }}</p>
    <p v-if="current">太阳高度 {{ current.sun_elevation.toFixed(1) }}° · 方位 {{ current.sun_azimuth.toFixed(1) }}°
      <template v-if="current.horizon_deg != null"> · 地形角 {{ current.horizon_deg.toFixed(1) }}°</template>
    </p>
    <p v-if="Number.isFinite(terrain.dem_elevation)">坐标处估高 {{ terrain.dem_elevation }} 米
      <template v-if="Number.isFinite(delta)"> · {{ delta === 0 ? '与档案一致' : (delta > 0 ? '比档案高 ' : '比档案低 ') + Math.abs(delta) + ' 米' }}</template>
    </p>
    <p>首末时刻向可见时段内取整到分钟。当前太阳位置{{ forecast.sunTrack ? '按分钟计算' : '按小时插值' }}，临界时刻以首末估算为准。</p>
    <p>{{ terrain.note }}</p>
    <p v-if="terrain.source"><a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noreferrer">{{ terrain.source }}</a></p>
  </details>
</template>

<style scoped>
.terrain { width: 100%; font-size: 12px; color: var(--muted); line-height: 1.55; }
summary, a { color: var(--blue); cursor: pointer; }
.warn { color: var(--gold); }
summary .warn { margin-left: 4px; }
p { margin: 5px 0 0; overflow-wrap: anywhere; }
button {
  display: flex;
  width: 100%;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 6px 0;
  border-bottom: 1px solid var(--line);
}
button span:first-child { color: white; }
button:not(:disabled) span:last-child { color: var(--gold); }
</style>
