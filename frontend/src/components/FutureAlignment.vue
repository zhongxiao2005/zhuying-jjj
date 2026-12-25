<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { request } from '../api.js'
import { beijing, clock } from '../time.js'

const props = defineProps({ spot:Object, target:Object, profile:Object, bearing:Number, ms:Number })
const emit = defineEmits(['seek'])
const body = ref('sun')
const days = ref(30)
const limit = ref(1)
const showClear = ref(false)
const report = ref(null)
const loading = ref(false)
const error = ref('')
const shown = ref(4)
const solar = computed(() => body.value === 'sun')
const available = computed(() => props.target && !props.target.approximate &&
  Number.isFinite(props.bearing) && Number.isFinite(props.profile?.target_elevation_deg))
const date = computed(() => beijing(props.ms).slice(0,10))
const results = computed(() => {
  const windows = report.value?.windows ?? []
  return showClear.value ? windows.filter(w => w.terrain_status === 'visible') : windows
})
const terrain = {
  visible:'高于山脊', blocked:'山脊遮挡', unknown:'山脊待核对',
}
const position = p => ({lng:p.lng, lat:p.lat})
// 月亮按月心、太阳按上缘判断遮挡，后者不能直接套用中心角度差。
function moonClearance(w) {
  if (!Number.isFinite(w.elevation_deg) || !Number.isFinite(w.horizon_deg)) return ''
  const delta = w.elevation_deg - w.horizon_deg
  const value = Math.abs(delta) < 0.0005 ? '约 0°' : (delta > 0 ? '+' : '−') + Math.abs(delta).toFixed(3) + '°'
  return `月心 ${w.elevation_deg.toFixed(3)}° · 山脊 ${w.horizon_deg.toFixed(3)}° · 高度角差 ${value}`
}

let controller
function reset() {
  controller?.abort()
  report.value = null
  error.value = ''
  loading.value = false
  showClear.value = false
  shown.value = 4
}
// 同一目标跳至远期时刻后保留原搜索结果，便于逐日对照。变更目标或重算高度后必须重新查。
watch([body, days, limit, () => props.spot, () => props.target, () => props.profile, () => props.bearing], reset)
onBeforeUnmount(() => controller?.abort())

async function search() {
  if (!available.value || loading.value) return
  reset()
  controller = new AbortController()
  const signal = controller.signal
  const spot = props.spot
  const builtin = Number.isSafeInteger(spot.id) && spot.id > 0 && spot.id < 1000 && !spot.temporary && !spot.is_custom
  loading.value = true
  try {
    const data = await request('/target-windows', {signal, body:{
      origin:position(spot), target:position(props.target), target_height_m:props.profile.target_height_m,
      spot_id:builtin ? spot.id : undefined, date:date.value, days:days.value, body:body.value, tolerance_deg:limit.value,
    }})
    if (signal.aborted) return
    if (data.target_elevation_deg !== props.profile.target_elevation_deg || data.azimuth !== props.bearing) {
      error.value = '目标方向或高程有变，请重新选取目标后查询。'
      return
    }
    report.value = data
  } catch (e) {
    if (!signal.aborted) error.value = e.status === 422 ? e.message : '本机长期对齐查询暂不可用，请检查后端再试。'
  } finally {
    if (!signal.aborted) loading.value = false
  }
}
</script>

<template>
  <details v-if="available" class="future-alignment">
    <summary>查未来日月对齐</summary>
    <p>从 {{ date }} 起，含当日。按北京时间寻找天体中心与目标顶部接近的整分钟。</p>
    <div class="future-options">
      <select v-model="body" aria-label="对齐天体">
        <option value="sun">太阳</option>
        <option value="moon">月亮</option>
      </select>
      <select v-model="days" aria-label="查询天数">
        <option :value="30">30 天</option>
        <option :value="90">90 天</option>
      </select>
      <select v-model="limit" aria-label="长期夹角上限">
        <option v-for="n in [0.5,1,2]" :key="n" :value="n">≤ {{ n }}°</option>
      </select>
    </div>
    <button class="search" :disabled="loading" @click="search">{{ loading ? '计算中…' : '查询对齐日期' }}</button>
    <p v-if="error" role="status" class="warn">{{ error }}</p>
    <template v-if="report">
      <p role="status">本次 {{ report.date }} 至 {{ report.until_date }} · {{ report.windows.length }} 段</p>
      <p v-if="report.target_status === 'blocked'" class="warn">沿途地形可能挡住目标，仅作几何对照。</p>
      <p v-else-if="report.target_status !== 'likely_clear'" class="warn">目标通视待核对，仅作几何对照。</p>
      <p v-if="!report.windows.length">所查日期没有符合夹角且天体中心在地平线上方的整分钟。</p>
      <template v-else>
        <label><input v-model="showClear" type="checkbox" @change="shown = 4">只看{{ solar ? '太阳上缘' : '月心' }}高于山脊的时段</label>
        <p v-if="!results.length">没有明确高于山脊的时段，可取消勾选查看全部。</p>
        <button v-for="w in results.slice(0,shown)" :key="w.start" class="future-result"
          @click="emit('seek', Date.parse(w.best_time))">
          <span>{{ w.start.slice(0,10) }} · {{ clock(Date.parse(w.start)) }}<template v-if="w.start !== w.end">–{{ clock(Date.parse(w.end)) }}</template> · {{ terrain[w.terrain_status] }}</span>
          <strong>跳至 {{ clock(Date.parse(w.best_time)) }} · 最小夹角 {{ w.separation_deg.toFixed(2) }}° ›</strong>
          <small v-if="!solar">{{ moonClearance(w) }}</small>
        </button>
        <button v-if="shown < results.length" class="more-dates" @click="shown += 8">查看更多（剩余 {{ results.length - shown }} 段）</button>
      </template>
      <p>{{ solar ? '按太阳上缘估算地形遮挡' : '按五分钟轨迹插值估算月心遮挡，未计折射和月面半径' }}。{{ report.horizon_quality === 'coarse' ? '采用 24 公里内粗略地形。' : report.horizon_quality === 'detailed' ? '采用 50 公里内地形。' : '缺少地形地平线。' }}未计天气、建筑和树木，接近不保证重合。</p>
    </template>
  </details>
</template>

<style scoped>
summary,.more-dates { color:var(--blue); cursor:pointer; padding:5px 0 }
p { margin:5px 0; line-height:1.5 }
.future-options,label { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
select,.search { font:inherit; width:auto; background:var(--panel,#132030); border:1px solid var(--line); border-radius:6px; padding:5px 6px; color:white }
select { flex:1 0 auto }
.search { width:100%; color:var(--blue); margin-top:6px }
.future-result { display:block; width:100%; text-align:left; padding:6px 0; color:inherit; border-bottom:1px solid var(--line) }
.future-result strong { display:block; color:var(--gold); font-weight:500 }
.future-result small { font-variant-numeric:tabular-nums; line-height:1.45 }
.warn { color:var(--gold) }
</style>
