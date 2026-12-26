<script setup>
import { districts, districtOf } from '../demo.js'
import { computed, nextTick, ref } from 'vue'
import daily from '../preview/daily.json'
import { ChevronDown, Layers, RotateCcw, SlidersHorizontal } from '@lucide/vue'
import { hasPanorama } from '../preview/panoramas.js'
import { onlinePanorama, siteReview, stationWarning } from '../preview/fieldNotes.js'
import { sortedSpots, tripKinds, byNightlight, visibleWindowHint } from '../catalog.js'
import { moonlessDurations, moonlessHint, moonlessWeather } from '../moonless.js'
import { useRanking } from '../forecast.js'
import { setLayer, sightReason } from '../regionalLayers.js'
import { clock, dateLabel, day } from '../time.js'

const props = defineProps({ filtered: Array, spots: Array, spot: Object, is3D: Boolean,
  ms: Number, start: Number, online: Boolean, disabled: Boolean })
const filters = defineModel('filters')
const layers = defineModel('layers')
const emit = defineEmits(['select', 'reset'])
const open = ref(false)
const more = ref(false)
const layerButton = ref(null)
async function toggleLayers() {
  more.value = !more.value
  if (!more.value) return
  await nextTick()
  // 展开前图层按钮常在滚动区最底部。将标题连同首批选项一起移到可见区。
  layerButton.value?.scrollIntoView({block:'start',inline:'nearest'})
}
defineExpose({collapse() { open.value = false }})
const themes = computed(() => [...new Set(props.spots.flatMap(s => s.themes))])
function toggleTheme(t) {
  const selected = filters.value.themes
  if (t === '全部') filters.value.themes = []
  else filters.value.themes = selected.includes(t) ? selected.filter(theme => theme !== t) : [...selected, t]
}
const ranking = ref('')
const uncertainCount = computed(() => props.spots.filter(s => s.station?.needs_check).length)
// 边界包含判断只随机位资料更新，播放时间轴时复用，不随每次排名重新遍历轮廓。
const warnings = computed(() => new Map(props.spots.map(s => [s.id, stationWarning(s)])))
const lightMode = computed(() => ranking.value === 'radiance')
const trip = computed(() => tripKinds[ranking.value])
const active = computed(() => open.value && !!ranking.value && !lightMode.value && props.online)
const { report, rankStatus, retry } = useRanking(active, computed(() => props.start), trip)
const sunTrip = computed(() => trip.value && trip.value.key !== 'night')
// 两个复选框共用一个筛选值。只变更本地榜单，保持查询时间、模式和响应缓存不变。
const sunFilter = ref('')
const moonless = ref(0)
const darkMinutes = computed(() => props.online && ranking.value === 'stars' ? moonless.value : 0)
const darkHint = computed(() => darkMinutes.value ? moonlessHint(report.value, darkMinutes.value) : '')
const reselect = computed(() => sunTrip.value && sunFilter.value === 'visible')
const visibilityHint = computed(() => reselect.value ? visibleWindowHint(report.value, ranking.value) : '')
const terrainLabel = {visible:'上缘可见', blocked:'山体遮挡', below_horizon:'地平线下', unknown:'地形未知'}
function orderNow() {
  if (lightMode.value) return byNightlight(props.filtered)
  return sortedSpots(props.filtered, report.value, props.ms, ranking.value, Date.now(), props.start,
    props.online ? sunFilter.value : '', darkMinutes.value)
}
const ordered = computed(orderNow)
const selectedId = computed({
  get: () => ordered.value.find(row => row.spot.id === props.spot?.id)?.spot.id ?? '',
  set: id => choose(id),
})
const stamp = computed(() => trip.value
  ? dateLabel(props.start + (ranking.value === 'sunrise' ? day : 0)) + ' ' + trip.value.theme
  : dateLabel(props.ms) + ' ' + clock(props.ms))
const ranked = computed(() => ordered.value.filter(row => row.score != null))
const nightlightSample = computed(() => ranked.value.find(row => row.nightlight?.light != null)?.spot.nightlight)
const observed = computed(() => ordered.value.filter(row => row.light != null))
const lowSamples = computed(() => ordered.value.filter(row => row.label === '样本少').length)
const sightWarning = computed(() => sightReason(props.spot))
const items = {
  directions: '日月方位线',
  enhance: '增强起伏', light: '三维光照', shadows: '山体晕渲', buildings: '三维建筑', borders: '市界',
  nightlights: '卫星夜光', zones: '光污染示意', sight: '目标方向线',
  localOnly: '仅用 2025 底图', daily: '单日真彩色',
}
function choose(id, rankedOnly = false) {
  // 标签页恢复、系统休眠或计时器阻塞时，DOM 中缓存的榜单可能刚好过期。
  const rows = orderNow()
  const row = id == null ? rows[0] : rows.find(row => row.spot.id === Number(id))
  if (rankedOnly && row?.score == null) {
    retry.value++
    return
  }
  if (!row) return
  const route = row.score == null ? undefined : {
    ranked:true, kind:row.trip, target:row.period?.target,
    theme:ranking.value === 'day' ? '日景' : ranking.value === 'night' ? '星空' : '',
  }
  emit('select', row.spot, route)
  if (matchMedia('(max-width: 920px)').matches) open.value = false
}
</script>

<template>
  <section class="glass filters" aria-label="筛选机位">
    <button class="filter-head" :aria-expanded="open && !disabled" :disabled="disabled" @click="open = !open">
      <SlidersHorizontal />机位筛选 <small>{{ filtered.length }} / {{ spots.length }}</small>
      <ChevronDown :style="{ transform: open ? 'rotate(180deg)' : '' }" />
    </button>
    <div class="filter-body" v-if="open && !disabled">
      <input type="search" v-model="filters.text" placeholder="搜索机位、区名或题材" aria-label="搜索机位"
        @keydown.enter.prevent="choose()">
      <select aria-label="选择机位" v-model="selectedId">
        <option disabled value="">{{ ordered.length ? '选择机位' : '没有符合条件的机位' }}</option>
        <option v-for="{spot:s, score, label, gap} in ordered" :key="s.id" :value="s.id">{{ lightMode ? label + ' · ' : score == null ? '' : score + ' 分 · ' }}{{ districtOf(s) || s.region }} · {{ s.name }}{{ gap ? ' · 缺测 ' + gap : '' }}{{ hasPanorama(s) ? ' · 360°' : '' }}{{ onlinePanorama(s) ? ' · 在线全景' : '' }}{{ warnings.get(s.id) ? ' · ' + warnings.get(s.id) : '' }}</option>
      </select>
      <select v-model="filters.media" aria-label="实景类型">
        <option value="">全部实景类型</option>
        <option value="has_panorama">本地 360° 全景</option>
        <option value="has_online_panorama">景区在线全景</option>
        <option value="has_photo">实拍参考照片</option>
      </select>
      <small v-if="filters.media" class="verify-hint">只统计机位目录资料，不含自选文件和独立街景点。<template v-if="filters.media === 'has_online_panorama'">在线全景未确认同一机位。{{ online ? '' : '离线时资料可能不完整。' }}</template></small>
      <select v-model="ranking" aria-label="机位排序" :disabled="!online">
        <option value="">默认顺序</option>
        <option value="auto">当前出片指数 · 按机位题材</option>
        <option value="day">当前日景分 · 从高到低</option>
        <option value="night">当前星空分 · 从高到低</option>
        <option value="radiance">卫星夜光 · 从低到高</option>
        <optgroup label="按时间轴起始日规划">
          <option v-for="(kind,key) in tripKinds" :key="key" :value="key">{{ kind.label }} · 最佳时段</option>
        </optgroup>
      </select>
      <label v-if="uncertainCount" class="verify-filter" title="档案与坐标处地面估高相差至少 100 米，或缺少匹配地形。其余机位也需实地核对。">
        <input v-model="filters.hideUncertain" type="checkbox">隐藏海拔待核对机位（{{ uncertainCount }}）
      </label>
      <small v-if="uncertainCount && filters.hideUncertain" class="verify-hint">已隐藏档案与地面估高相差至少 100 米或缺少匹配地形的机位。</small>
      <div v-if="lightMode" class="rankings radiance">
        <div v-if="observed.length">VIIRS {{ observed[0].spot.nightlight.period }} · {{ observed.length }} 个机位</div>
        <div v-else>暂无满足观测要求的机位</div>
        <button v-for="row in observed.slice(0,5)" :key="row.spot.id" @click="choose(row.spot.id)">
          <span><span class="name">{{ row.spot.name }}</span><small v-if="warnings.get(row.spot.id)" class="verify" :title="siteReview(row.spot)?.access_note">{{ warnings.get(row.spot.id) }}</small></span>
          <b>{{ row.label }} · {{ row.spot.nightlight.nights }} 夜</b>
        </button>
        <small v-if="observed.length">{{ observed[0].spot.nightlight.period === '2025-12' ? '12 月 5–31 日' : '月' }}合成辐亮度（{{ observed[0].spot.nightlight.units }}），同值按观测夜数排序。仅供选址，不代表当晚天空亮度。</small>
        <small v-if="lowSamples">{{ lowSamples }} 个机位不足 3 夜，标“样本少”，保留在下拉列表末尾。</small>
      </div>
      <div v-else-if="ranking && online" class="rankings">
        <template v-if="sunTrip">
          <label><input type="checkbox" v-model="sunFilter" true-value="midpoint" false-value=""> 只看中点太阳上缘可见的机位</label>
          <label><input type="checkbox" v-model="sunFilter" true-value="visible" false-value=""> 按太阳上缘可见分钟重选</label>
        </template>
        <select v-if="ranking === 'stars'" v-model.number="moonless" aria-label="连续无月黑夜">
          <option :value="0">原推荐 · 不限无月时长</option>
          <option v-for="minutes in moonlessDurations" :key="minutes" :value="minutes">连续无月黑夜 · {{ minutes }} 分钟</option>
        </select>
        <div>{{ stamp }} · {{ rankStatus || (darkMinutes ? ranked.length + ' 个机位满足时长' : trip && !ranked.length ? '无可用窗口' : ranked.length + ' 个机位有有效预报') }}</div>
        <small v-if="visibilityHint" role="status" class="verify">{{ visibilityHint }}</small>
        <small v-if="darkHint" role="status" class="verify">{{ darkHint }}</small>
        <button v-for="row in ranked.slice(0, 5)" :key="row.spot.id" @click="choose(row.spot.id, true)">
          <span><span class="name">{{ row.spot.name }}</span>
            <small v-if="warnings.get(row.spot.id)" class="verify" :title="siteReview(row.spot)?.access_note">{{ warnings.get(row.spot.id) }}</small>
            <small v-if="row.period">{{ row.period.label }}</small>
            <small v-if="row.nightlight" class="moonless-summary">{{ moonlessWeather(row.slot) }}<br>卫星夜光 · {{ row.nightlight.label }}</small>
            <small v-if="row.gap" class="verify score-gap">缺测 · {{ row.gap }}</small>
            <small v-if="reselect">地形可见 · {{ row.slot.visible_minutes }} 分钟</small>
            <small v-else-if="sunTrip">中点 · {{ terrainLabel[row.slot.terrain_status] || '地形未知' }}</small></span><b>{{ row.score }} 分</b>
        </button>
        <small v-if="ranked.some(row => row.gap)">缺测项未计分，分数可能偏高。</small>
        <button v-if="rankStatus && !rankStatus.includes('正在') && !report?.retry_at" @click="retry++">重新查询</button>
        <small v-if="darkMinutes">含次日凌晨，结束时刻不计入。按时段加权星空分排名，点选跳至中点。<template v-if="nightlightSample">同分优先 VIIRS {{ nightlightSample.period }} 辐亮度较低者（{{ nightlightSample.units }}），仅供选址参考。</template></small>
        <small v-else-if="trip">{{ reselect ? '在黄金时段内按连续可见的整分钟重选并排名' : '按各机位最佳时段排名' }}，点选跳至中点。{{ sunTrip ? '可见性仅按地形估算，未计入天气、建筑和树木。' : '含次日凌晨。' }}</small>
        <small v-else>公开机位按整点预报排序，示例及过期数据不参与。</small>
      </div>
      <div class="row"><b>区域</b><button class="reset" @click="ranking = ''; sunFilter = ''; moonless = 0; emit('reset')"><RotateCcw />重置</button></div>
      <select class="region" v-model="filters.region" aria-label="行政区">
        <option value="全部">北京全市</option>
        <option v-for="r in districts" :key="r" :value="r">{{ r }}</option>
      </select>
      <div class="row"><b>拍摄题材</b><small>多选需同时满足</small></div>
      <div class="choices">
        <button v-for="t in ['全部', ...themes]" :key="t" :aria-pressed="t === '全部' ? !filters.themes.length : filters.themes.includes(t)"
          @click="toggleTheme(t)">{{ t }}</button>
      </div>
      <label class="row" for="bortle"><b>暗夜等级上限</b><small>B{{ filters.bortle }}</small></label>
      <input id="bortle" v-model.number="filters.bortle" type="range" min="1" max="9">
      <div class="row scale"><span>1 暗</span><span>9 亮</span></div>
      <button ref="layerButton" class="row layers-head" :aria-expanded="more" @click="toggleLayers">
        <Layers />地图图层<ChevronDown :style="{transform:more ? 'rotate(180deg)' : ''}" />
      </button>
      <div v-if="more" class="layers">
        <label v-for="(name, key) in items" :key="key">
          <input type="checkbox" :checked="layers[key] && !(key === 'sight' && sightWarning)"
            :aria-describedby="key === 'sight' && sightWarning ? 'sight-reason' : undefined"
            @change="setLayer(layers, key, $event.target.checked)"
            :disabled="key === 'sight' && !!sightWarning || key === 'shadows' && !layers.light || !is3D && ['shadows','light','enhance','buildings','localOnly','daily'].includes(key)">{{ name }}
        </label>
        <small v-if="!is3D" class="imagery-info">切换到三维地形可选卫星底图。</small>
        <small v-else-if="layers.daily" class="imagery-info">{{ daily.day }} · {{ daily.satellite }}，保留当天云层，仅供区域概览。影像日期不随时间轴变化。<a href="https://worldview.earthdata.nasa.gov/" target="_blank" rel="noreferrer">{{ daily.attribution }}</a></small>
        <small v-else-if="layers.localOnly" class="imagery-info">使用本地年度合成影像，不叠加在线高清影像。</small>
        <small v-if="is3D && layers.buildings" class="building-info">放大至城区可见部分建筑。蓝灰为标注高度，米灰按每层 3 米估算。仅作示意，不参与通视判断。</small>
        <small v-if="sightWarning" id="sight-reason">{{ sightWarning }}</small>
      </div>
    </div>
  </section>
</template>

<style scoped>
input[type=search] { width:100%; margin-top:12px; font-size:13px }
.filter-body select { margin-top:8px }
.verify-filter { display:flex; align-items:center; gap:6px; color:var(--muted); margin-top:10px; font-size:12px; cursor:pointer }
.rankings .verify { color:var(--gold) }
.verify-hint { display:block; color:var(--muted); font-size:12px; margin:4px 0 }
.rankings { display:grid; gap:4px; margin-top:10px; color:var(--muted); font-size:12px }
.rankings button { display:flex; justify-content:space-between; gap:8px; color:inherit; padding:4px 0 }
.rankings button span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.rankings button b { white-space:nowrap }
.rankings button span { text-align:left }
.rankings button span small { display:block; font-size:11px; line-height:1.5 }
.rankings .score-gap, .rankings .moonless-summary { white-space:normal }
.rankings button:hover,.rankings b { color:var(--gold) }
.rankings small { color:var(--muted) }
.layers { grid-template-columns:1fr 1.1fr }
.layers label { gap:5px }
#sight-reason,.building-info,.imagery-info { grid-column:1 / -1; color:var(--muted); line-height:1.5; overflow-wrap:anywhere }
.imagery-info a { color:var(--blue) }
</style>
