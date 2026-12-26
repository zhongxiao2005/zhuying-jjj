<script setup>
import { districtOf, sourceOf } from '../demo.js'
import { computed, ref, watch } from 'vue'
import { Sunrise, Sunset, Moon, X } from '@lucide/vue'
import { init, use } from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { request } from '../api.js'
import { isFresh, sourceLabel, weatherAt } from '../forecast.js'
import { gapLabel, penaltyText } from '../scoreInputs.js'
import { nightlightReference } from '../catalog.js'
import { regionWarning } from '../preview/fieldNotes.js'
import { moonlessDurations, moonlessSlot, moonlessWeather } from '../moonless.js'
import { stationOf } from '../station.js'
import { beijing, bestWindow, clock, dateLabel, hour, sunAt } from '../time.js'
import { directionAt } from '../solar.js'
import TerrainWindow from './TerrainWindow.vue'
import MoonWindow from './MoonWindow.vue'
import ShootingGuide from './ShootingGuide.vue'
import SiteReview from './SiteReview.vue'
import { terrainAt } from '../horizon.js'

use([LineChart, GridComponent, TooltipComponent, SVGRenderer])
const props = defineProps({
  spot: { type: Object, required: true },
  spots: { type: Array, required: true },
  ms: { type: Number, required: true },
  start: { type: Number, required: true },
  forecast: Object,
  online: Boolean,
  compared: Boolean,
  full: Boolean,
})
const emit = defineEmits(['close', 'toggle', 'select', 'seek', 'save-spot', 'theme', 'retry', 'trip'])
const weather = computed(() => weatherAt(props.spot, props.ms, props.forecast))
const showDemo = defineModel('showDemo', { type:Boolean, default:false })
const source = computed(() => props.forecast?.source ?? (props.online ? 'loading' : 'offline'))
const demo = computed(() => source.value === 'sample' && showDemo.value)
const forecastReady = computed(() => isFresh(props.forecast) && props.forecast.hours?.has(Math.floor(props.ms/hour)*hour))
const showScores = computed(() => forecastReady.value || demo.value)
const showWeather = computed(() => showScores.value || source.value === 'stale')
const sun = computed(() => sunAt(props.spot, props.ms, props.forecast))
const day = computed(() => props.forecast?.days?.get(beijing(props.ms).slice(0, 10)))
const best = computed(() => bestWindow(props.forecast?.best, props.start))
const solarTrip = computed(() => ['sunrise', 'sunset'].includes(props.forecast?.tripKey)
  ? props.forecast.trips?.[props.forecast.tripKey] : null)
const alternative = computed(() => bestWindow(solarTrip.value?.visible_window, props.start))
const nightTrip = computed(() => forecastReady.value && props.forecast.trips?.night)
const moonlessChoices = computed(() => moonlessDurations.map(minutes => ({
  minutes, slot:moonlessSlot(nightTrip.value, minutes, props.start),
})))
// 跟随“现在”可能裁短同一小时内缓存的推荐。只在用户点击时重查公开机位。
const clippedNight = computed(() => Object.values(nightTrip.value?.moonless_windows ?? {})
  .some(slot => Date.parse(slot?.start) < props.start))
const themes = computed(() => {
  const list = Object.keys(props.forecast?.options ?? {})
  const chosen = props.forecast?.theme
  return chosen && !list.includes(chosen) ? [chosen,...list] : list
})
const theme = computed(() => props.forecast?.theme ?? themes.value.find(key => {
  const period = props.forecast.options[key]
  return period && period.start === props.forecast.best?.start && period.end === props.forecast.best?.end
}))
const obscured = computed(() => best.value && ['日出', '日落'].includes(theme.value)
  && terrainAt(best.value.target, props.forecast)?.blocked)
const directions = computed(() => [
  ['太阳', directionAt('sun', props.ms, props.forecast)],
  ['月亮', directionAt('moon', props.ms, props.forecast)],
].filter(([, value]) => value))
const meta = computed(() => props.forecast?.meta)
const glow = computed(() => props.forecast?.nightlight ?? props.spot.nightlight)
const surface = computed(() => props.spot.surface_reference)
const landmark = computed(() => props.spot.target_peak?.reference)
const nightlight = computed(() => nightlightReference(glow.value))
const station = computed(() => stationOf(props.spot,props.forecast))
const regionNote = computed(() => regionWarning(props.spot))
const fetchedAt = computed(() => Date.parse(meta.value?.fetched_at))
const expires = computed(() => Date.parse(meta.value?.expires_at))
const retryAt = computed(() => Date.parse(meta.value?.retry_at))
const retryable = computed(() => props.online && props.spot.is_custom === false && !props.spot.temporary
  && !props.forecast?.oneOff && !props.forecast?.reloading && source.value !== 'loading'
  && (source.value === 'stale' || source.value === 'offline' || props.forecast?.notice
    || (source.value === 'sample' && meta.value?.retryable !== false)))
const warning = computed(() => {
  if (source.value === 'loading') return '正在读取预报和天文数据…'
  if (source.value === 'offline') return '本地服务不可用，日出落为近似值。'
  if (source.value === 'sample' && props.forecast?.notice) return props.forecast.notice + (demo.value ? '分数与云量仅供演示。' : '')
  if (source.value === 'sample') return demo.value ? '当前页已开启示例天气。分数与云量仅供演示。'
    : (meta.value?.reason?.replace(/，使用示例天气$/, '') || '该时段暂无有效预报') + '。可继续查看日月和地形。'
  if (source.value === 'stale') return '预报已过期，暂停评分和时段推荐。' + (props.forecast?.reloading
    ? '正在更新…' : props.forecast?.notice || (props.forecast?.oneOff ? '需要重新允许本次查询。' : '保留上次天气供参考。'))
  return props.forecast?.notice || ''
})
const readings = computed(() => {
  const w = weather.value
  return [
    ['温度', w.temperature, '°C'], ['风速', w.wind, 'km/h'],
    ['阵风', w.gusts, 'km/h'], ['能见度', w.visibility, 'km'],
    ['相对湿度', w.humidity, '%'], ['降水概率', w.rainChance, '%'],
    ['小时降水量', w.precipitation, 'mm'], ['总云量', w.cloud, '%'],
  ]
})
const isNight = computed(() => theme.value ? theme.value === '星空' : props.spot.themes?.includes('星空'))
const score = computed(() => isNight.value ? weather.value.night : weather.value.day)
const rating = computed(() => (isNight.value ? weather.value.nightRating : weather.value.dayRating) ?? weather.value.rating)
const factors = computed(() => weather.value.factors)
const scoreGap = computed(() => gapLabel(weather.value.missingInputs))
const windowGap = computed(() => best.value && gapLabel(props.forecast.best.missing_inputs))
const reason = computed(() => {
  const w = weather.value
  const byTheme = isNight.value ? w.nightReason : w.dayReason
  if (byTheme) return byTheme
  if (w.reason) return w.reason
  if (isNight.value) {
    if (w.cloud > 40) return `总云量 ${w.cloud}%，建议等云层散开再拍星空。`
    if (w.moon > 60) return `月面照明 ${w.moon}%，拍星空可避开月亮方向。`
    return `总云量 ${w.cloud}%，可在入夜后尝试星野摄影。`
  }
  if (w.low > 30) return `低云量 ${w.low}%，远景易受遮挡，可尝试近景。`
  return `能见度 ${w.visibility} km，日出或日落时可尝试远景。`
})

// 接口返回按测地距离排序的机位。切换机位时取消旧请求，避免覆盖新结果。
const distances = ref(null)
watch(() => props.forecast && !props.spot.temporary ? props.spot.id : null, async (id, _, onCleanup) => {
  distances.value = null
  if (!id) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  try {
    const data = await request('/spots/' + id + '/nearby?radius_km=500', { signal: controller.signal })
    if (!controller.signal.aborted) distances.value = data.features.map(f => f.properties)
  } catch { /* 临时选点和服务断开时按经纬度粗估距离 */ }
}, { immediate: true })
const nearby = computed(() => {
  if (distances.value) {
    const visible = new Map(props.spots.map(s => [s.id, s]))
    return distances.value.filter(s => visible.has(s.id)).slice(0, 2)
      .map(s => ({ spot: visible.get(s.id), km: s.distance_km }))
  }
  const { id, lng, lat } = props.spot
  return props.spots.filter(s => s.id !== id).map(s => {
    const dx = (s.lng - lng) * Math.cos((s.lat + lat) * Math.PI / 360)
    return { spot: s, km: 111.2 * Math.hypot(dx, s.lat - lat) }
  }).sort((a, b) => a.km - b.km).slice(0, 2)
})

const layers = [
  { key: 'low', name: '低云', color: '#54c7ff' },
  { key: 'mid', name: '中云', color: '#67e2b9' },
  { key: 'high', name: '高云', color: '#ffb541' },
]
const plot = ref(null)
let chart
function updateChart() {
  if (!chart) return
  // 从当前选中的时刻起，逐小时画出未来 12 小时的变化。
  const base = props.forecast?.hours ? Math.floor(props.ms / hour) * hour : props.ms
  const times = Array.from({ length: 13 }, (_, i) => base + i * hour)
  const samples = times.map(ms => props.forecast?.hours && !props.forecast.hours.has(ms)
    ? null : weatherAt(props.spot, ms, props.forecast))
  chart.setOption({
    animation: false,
    grid: { left: 34, top: 9, right: 15, bottom: 22 },
    tooltip: { trigger: 'axis', confine: true, valueFormatter: value => value + '%', textStyle: { fontSize: 11 } },
    xAxis: {
      type: 'category', data: times.map(clock), boundaryGap: false, axisTick: { show: false },
      axisLabel: { color: '#a9b7c8', fontSize: 10, interval: 2 },
    },
    yAxis: {
      type: 'value', min: 0, max: 100, interval: 50,
      axisLabel: { formatter: '{value}%', fontSize: 10, color: '#a9b7c8' },
      splitLine: { lineStyle: { color: 'rgba(255,255,255,.13)' } },
    },
    series: layers.map(layer => ({
      name: layer.name, type: 'line', color: layer.color, showSymbol: false,
      data: samples.map(item => item?.[layer.key] ?? null),
    })),
  })
}
watch(plot, (node, _, cleanup) => {
  if (!node) return
  chart = init(node, null, { renderer: 'svg' })
  updateChart()
  const observer = new ResizeObserver(() => chart?.resize())
  observer.observe(node)
  cleanup(() => {
    observer.disconnect()
    chart.dispose()
    chart = null
  })
}, {flush:'post'})
watch([() => props.spot, () => props.forecast,
  () => props.forecast?.hours ? Math.floor(props.ms / hour) : props.ms], updateChart)
</script>

<template>
  <aside class="glass detail" aria-label="机位详情">
    <header>
      <h2>{{ spot.name }}</h2>
      <button aria-label="关闭机位详情" @click="emit('close')"><X :size="18" /></button>
    </header>
    <div class="meta">
      <p v-if="spot.temporary">临时选点 · 暗夜等级为示意值</p>
      <p v-else>{{ districtOf(spot) || spot.region }} · 暗夜 B{{ spot.bortle }}{{ spot.is_custom ? '（自填）' : '（示意）' }} · {{ spot.themes?.join(' / ') }}</p>
      <p v-if="sourceOf(spot)" class="hint">{{ sourceOf(spot).status }} · <a :href="sourceOf(spot).url" target="_blank" rel="noopener noreferrer">{{ sourceOf(spot).source }}</a></p>
      <p v-if="regionNote" class="location-warning">{{ regionNote }}</p>
      <p class="station">
        <template v-if="station.basis === 'dem'">地面估高 {{ station.elevation_m }} m<template v-if="!spot.temporary"> · 档案海拔 {{ spot.elevation }} m</template></template>
        <template v-else-if="station.basis === 'custom'">自建机位海拔 {{ station.elevation_m }} m</template>
        <template v-else-if="station.basis === 'archive'">档案海拔 {{ spot.elevation }} m · 无匹配地形</template>
        <template v-else>{{ source === 'loading' ? '正在查询地面高程' : '地面高程缺测' }}</template>
        <span v-if="station.needs_check && source !== 'loading'"> · 核对站位</span>
      </p>
      <p v-if="station.basis === 'dem' && station.needs_check" class="location-warning"><template v-if="Number.isFinite(station.delta_m)">地面估高与档案相差约 {{ Math.round(Math.abs(station.delta_m)) }} 米。</template>日照按地图坐标计算，请核对实际取景位置。</p>
      <SiteReview :key="'site-' + spot.id" :spot="spot" />
      <p class="coordinates">{{ spot.lng.toFixed(6) }}°E　{{ spot.lat.toFixed(6) }}°N</p>
      <details v-if="surface || landmark || spot.target_peak?.status" :key="'gis-' + spot.id" class="more gis-source">
        <summary>地表与目标坐标来源</summary>
        <template v-if="surface">
          <p><b>机位</b> · 地表高程对照 {{ surface.meters }} m · {{ surface.vertical }}。约 30 米的栅格可能包含建筑和树冠，日照计算仍沿用原地形数据。</p>
          <a :href="surface.source" target="_blank" rel="noopener noreferrer">{{ surface.product }}</a>
          <small>{{ surface.attribution }}</small>
        </template>
        <template v-if="landmark">
          <p><b>目标参考点</b> · {{ landmark.label }} · {{ landmark.lng }}°E，{{ landmark.lat }}°N。{{ landmark.note }}。</p>
          <p v-if="Number.isFinite(landmark.surface_m)">参考点地表 {{ landmark.surface_m }} m · {{ landmark.vertical }}，不能据此确定峰顶或建筑顶部高度。</p>
          <p>位置待核实，仅供对照，不参与方向线和通视计算。</p>
          <a :href="landmark.url" target="_blank" rel="noopener noreferrer">{{ landmark.credit }}</a>
          <a v-if="landmark.credit.includes('OpenStreetMap')" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer"> · 数据许可</a>
        </template>
        <p v-else-if="spot.target_peak?.status">{{ spot.target_peak.name }} · 位置待核实</p>
      </details>
      <details v-if="glow" class="more nightlight">
        <summary>卫星夜光 · {{ glow.period }}
          <template v-if="Number.isFinite(glow.radiance)"> · {{ glow.radiance.toFixed(2) }} {{ glow.units }}{{ glow.quality === 'low' ? '（样本少）' : '' }}</template>
          <template v-else> · 暂无有效观测</template>
        </summary>
        <p v-if="glow.nights">VIIRS 在该像元有 {{ glow.nights }} 晚有效观测，取各夜平均辐亮度的中位数。按机位坐标读取原始像元，坐标小数位数不代表实测精度。</p>
        <p><template v-if="glow.period === '2025-12'">12 月 1–4 日缺档，仅合成 5–31 日的有效观测。</template>数值越高，向上发出的光越强。月合成仅供选址参考，不能代表当晚天空亮度或换算为暗夜等级。</p>
        <a href="https://registry.opendata.aws/wb-light-every-night/" target="_blank" rel="noreferrer">数据来源 · World Bank Light Every Night</a>
      </details>
      <ShootingGuide v-if="!spot.temporary" :key="spot.id" :spot="spot" :ms="ms" :forecast="forecast" />
    </div>
    <slot />

    <div class="card">
      <p class="hint source">
        <b v-if="source === 'sample' && !demo">仅天文规划</b>
        <template v-else-if="!['loading','offline'].includes(source)">{{ sourceLabel(source) }}</template>
        <template v-if="Number.isFinite(fetchedAt)"> · {{ dateLabel(fetchedAt) }} {{ clock(fetchedAt) }} 获取</template>
        <template v-if="forecastReady && Number.isFinite(expires)"> · {{ Number.isFinite(fetchedAt) && dateLabel(expires) === dateLabel(fetchedAt) ? '' : dateLabel(expires) + ' ' }}{{ clock(expires) }} 到期</template>
        <span v-if="warning">{{ warning }}</span>
        <span v-if="Number.isFinite(retryAt) && source === 'sample' && !forecast?.oneOff">
          预报最早查询日期为 {{ beijing(retryAt).slice(0,10) }}，届时重新查询。
        </span>
      </p>
      <div v-if="retryable" class="theme-options">
        <button type="button" @click="emit('retry')">重新获取预报</button>
      </div>
      <div class="theme-options" v-if="source === 'sample'">
        <button type="button" :aria-pressed="showDemo" @click="showDemo = !showDemo">{{ demo ? '关闭示例天气' : '查看示例天气' }}</button>
        <span>仅本页有效</span>
      </div>
      <template v-if="showScores">
      <div class="scores">
        <strong>{{ score }}</strong>
        <span>{{ demo ? '示例指数' : '出片指数' }}<em>{{ isNight ? '星空' : '日景' }}{{ !demo && rating ? ' · ' + rating : '题材' }}</em></span>
        <span>日景分<b>{{ weather.day }}</b></span>
        <span>星空分<b>{{ weather.night }}</b></span>
      </div>
      <p v-if="scoreGap" class="hint score-gap">整点评分 · {{ scoreGap }}缺测，缺项未计分。</p>
      <p class="reason" v-if="!demo">{{ reason }}</p>
      <details v-if="factors" class="more">
        <summary>评分依据 · {{ clock(Math.floor(ms / hour) * hour) }} 整点</summary>
        <p>日景基础 {{ factors.base_day }} 分，日光系数 {{ factors.day_light_pct }}%</p>
        <p>星空基础 {{ factors.base_night }} 分，暗度系数 {{ factors.night_dark_pct }}%</p>
        <p>{{ penaltyText(factors, weather.missingInputs) }}</p>
        <p>{{ forecast.explanation }}</p>
        <p>{{ forecast.scoreVersion }} · 经验规则，未按实拍样本校准。未计入局部遮挡。</p>
      </details>
      <div v-if="forecast?.trip" class="theme-options">
        {{ forecast.trip }} · 按详情预报复核
        <button @click="emit('theme','')">返回机位题材</button>
      </div>
      <div class="theme-options" v-else-if="themes.length > 1" role="group" aria-label="推荐时段题材">
        推荐时段
        <button v-for="item in themes" :key="item" type="button" :aria-pressed="item === theme"
          @click="emit('theme', item)">{{ item }}</button>
      </div>
      <button v-if="best" class="best" title="时间轴跳至该窗口中间" @click="emit('seek', best.target)">
        <span>{{ theme }}{{ demo ? '示例窗口' : '最佳窗口' }} · {{ best.score }} 分</span>
        <span>{{ best.label }}　›</span>
      </button>
      <p v-else-if="forecast?.visibleTrip" class="hint">最新预报中没有可确认太阳上缘可见的{{ theme }}窗口。</p>
      <p v-else-if="forecast?.moonless" class="hint">最新预报中没有可确认的连续 {{ forecast.moonless }} 分钟无月黑夜窗口。</p>
      <p v-else-if="theme" class="hint">当前时间轴没有可用的{{ theme }}窗口。</p>
      <p v-if="windowGap" class="hint window-gap">推荐时段 · {{ windowGap }}有缺测，缺项未计分。</p>
      <p v-if="obscured" class="hint">窗口中点预计有山体遮日，可参考下方地形首露与末见时刻。</p>
      <div v-if="solarTrip && Object.hasOwn(solarTrip,'visible_window')" class="theme-options sun-choice">
        <template v-if="forecast.visibleTrip">
          <span v-if="best">连续 {{ best.visibleMinutes }} 个整分钟太阳上缘可能可见。仅考虑地形，未计云、建筑与树木。</span>
          <button type="button" @click="emit('trip',forecast.tripKey,false)">查看原推荐时段</button>
        </template>
        <button v-else-if="alternative" type="button" @click="emit('trip',forecast.tripKey,true)">转到地形可见时段 · {{ alternative.visibleMinutes }} 分钟</button>
        <span v-else>本次黄金时段内暂无地形可见分钟，可能被遮挡或缺少地形数据。</span>
      </div>
      <div v-if="nightTrip?.moonless_windows && !solarTrip" class="theme-options moonless-choice" role="group" aria-label="当晚连续无月黑夜">
        <span>当晚连续无月黑夜 · 含次日凌晨</span>
        <button v-for="{minutes,slot} in moonlessChoices" :key="minutes" type="button"
          :disabled="!slot" :aria-pressed="forecast.moonless === minutes"
          :title="slot ? '跳至该时段中点' : '无符合时长的有效预报窗口'"
          @click="emit('trip','night',false,minutes)">{{ minutes }} 分钟</button>
        <template v-if="clippedNight">
          <span>时间轴已越过部分窗口起点，已隐藏不足时长的推荐。</span>
          <button v-if="online && !forecast.oneOff && spot.is_custom === false && !spot.temporary"
            type="button" @click="emit('retry')">按当前起点重选</button>
        </template>
        <span v-else-if="!moonlessChoices.some(item => item.slot)">暂无满足时长的有效窗口。</span>
        <span v-if="forecast.moonless && best" class="moonless-summary">
          {{ moonlessWeather(forecast.best) }}<br>
          卫星夜光 · {{ nightlight.label }}<template v-if="nightlight.light != null"> {{ glow.units }}（{{ glow.period }}）</template>，仅供选址参考。<br>
          太阳高度 ≤ −18° 且月心在地平线下。按各小时覆盖分钟加权评分，结束时刻不计入。
        </span>
        <button v-if="forecast.moonless" type="button" @click="emit('trip','night',false,0)">查看原推荐时段</button>
      </div>
      </template>
    </div>

    <div class="card">
      <div class="times">
        <span><Sunrise :size="15" />日出<b>{{ clock(sun.sunrise) }}</b></span>
        <span><Sunset :size="15" />日落<b>{{ clock(sun.sunset) }}</b></span>
        <span><Moon :size="15" color="var(--blue)" />晚蓝调<b>{{ clock(sun.evening) }}</b></span>
      </div>
      <TerrainWindow :spot="spot" :ms="ms" :start="start" :forecast="forecast" @seek="emit('seek', $event)" @trip="emit('trip',$event,true)" />
      <MoonWindow v-if="forecast?.moonTrack" :ms="ms" :start="start" :forecast="forecast" @seek="emit('seek', $event)" />
      <details v-if="day" class="more">
        <summary>天文详情 · {{ day.moon.phase_name }} · 月面照明 {{ weather.moon }}%</summary>
        <p>日出方位 {{ day.sun.sunrise_azimuth }}° · 日落方位 {{ day.sun.sunset_azimuth }}°</p>
        <p>晨间黄金 {{ day.sun.golden_hour_morning.join('–') }} · 蓝调 {{ day.sun.blue_hour_morning.join('–') }}</p>
        <p>晚间黄金 {{ day.sun.golden_hour_evening.join('–') }} · 蓝调 {{ day.sun.blue_hour_evening.join('–') }}</p>
        <p v-for="[name, dir] in directions" :key="name">{{ name }}高度 {{ dir.elevation.toFixed(1) }}° · 方位 {{ dir.azimuth.toFixed(1) }}°</p>
        <p>{{ clock(ms) }} · 太阳{{ forecast.sunTrack ? '按分钟计算' : '按小时插值' }}，月亮按{{ forecast.moonTrack ? '五分钟' : '小时' }}轨迹插值。方位从正北顺时针计算。日出落按{{ forecast.observerBasis === 'terrain' ? '坐标处地形高程加 1.65 米' : '机位海拔' }}计算，未计山脊与建筑遮挡。</p>
      </details>
    </div>

    <div class="card" v-if="showWeather">
      <p class="summary">{{ demo ? '示例 · ' : source === 'stale' ? '已过期 · ' : '' }}{{ dateLabel(ms) }} {{ clock(Math.floor(ms / hour) * hour) }} 起 · 未来 12 小时云量</p>
      <div class="legend">
        <span v-for="layer in layers" :key="layer.key" :style="{ color: layer.color }">
          {{ layer.name }} {{ weather[layer.key] }}%
        </span>
      </div>
      <div ref="plot" class="plot" aria-label="分层云量折线图"></div>
      <details class="more">
        <summary>逐小时天气 · {{ Number.isFinite(weather.temperature) ? weather.temperature + '°C' : '温度缺测' }} · 风速 {{ weather.wind }} km/h</summary>
        <p>{{ sourceLabel(weather.source) }} · {{ forecast?.hours ? '按整点计分' : '时刻和评分为示例' }}</p>
        <p v-for="[name, value, unit] in readings" :key="name" class="reading">
          {{ name }}<span>{{ Number.isFinite(value) ? value + ' ' + unit : '暂无数据' }}</span>
        </p>
        <p v-if="Number.isFinite(meta?.grid_location?.lng) && Number.isFinite(meta.grid_location.lat)">预报网格 {{ meta.grid_location.lng.toFixed(3) }}°E　{{ meta.grid_location.lat.toFixed(3) }}°N</p>
      </details>
    </div>

    <template v-if="spot.temporary">
      <button class="btn primary" :disabled="!online" @click="emit('save-spot')">保存为正式机位</button>
      <p v-if="!online" class="hint">请先启动本地后端，再保存该取景点。</p>
    </template>
    <button v-else class="switch" role="switch" :aria-checked="compared" :disabled="full && !compared"
      @click="emit('toggle', spot)">
      {{ full && !compared ? '对比已满 3 个' : '加入机位对比' }}<i></i>
    </button>
    <div v-if="nearby.length" class="nearby">
      <span>周边</span>
      <button v-for="item in nearby" :key="item.spot.id" :title="item.spot.name"
        @click="emit('select', item.spot)">
        <b>{{ item.spot.name }}</b>约 {{ item.km.toFixed(1) }} km
      </button>
    </div>
  </aside>
</template>

<style scoped>
.nightlight a, .gis-source a { color: var(--blue); }
.gis-source { overflow-wrap:anywhere }
.gis-source small { display:block; color:var(--muted); margin-top:4px; line-height:1.45 }
.theme-options { display:flex; align-items:center; flex-wrap:wrap; gap:6px; font-size:12px; color:var(--muted); }
.theme-options button { padding:4px 8px; border:1px solid var(--line); border-radius:6px; }
.theme-options [aria-pressed=true] { color:var(--gold); border-color:currentColor; }
.moonless-choice span { flex-basis:100%; line-height:1.5 }
.moonless-choice button:disabled { opacity:.55; cursor:not-allowed }
.detail {
  padding: 16px;
  font-variant-numeric: tabular-nums;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
h2 {
  font-size: 20px;
  font-weight: 700;
  margin: 0;
  overflow-wrap: anywhere;
  flex: 1;
}
header button {
  padding: 4px;
  flex-shrink: 0;
}

.meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}
.meta p {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}
.meta .station span, .meta .location-warning { color:var(--gold) }

.card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.04);
}

.scores {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
strong {
  color: var(--gold);
  font-size: 48px;
  font-weight: 700;
  line-height: 1;
  margin-right: auto;
}
.scores span {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--muted);
  min-width: 50px;
}
.scores span em {
  font-style: normal;
  color: white;
  font-size: 12px;
  font-weight: 500;
}
.scores b {
  display: block;
  color: white;
  font-weight: 600;
  font-size: 20px;
  text-align: center;
}

.reason {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: rgba(255, 255, 255, 0.85);
}

.times {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.times span {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.times svg {
  color: var(--gold);
  flex-shrink: 0;
}
.times b {
  display: block;
  color: white;
  font-weight: 600;
  font-size: 16px;
  text-align: center;
  min-width: 60px;
  margin-left: auto;
}

.summary {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.legend {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}
.legend span {
  color: white;
  font-weight: 500;
  display: flex;
  justify-content: space-between;
}
.plot {
  height: 110px;
  width: 100%;
}
.hint {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}
.detail > * { flex-shrink: 0; }
.more { font-size: 12px; color: var(--muted); }
.more summary { cursor: pointer; color: var(--blue); }
.more p { margin-top: 5px; overflow-wrap: anywhere; }
.reading, .best { display: flex; justify-content: space-between; }
.reading span { color: white; }
.best {
  text-align: left;
  color: var(--gold);
  font-size: 12px;
  flex-wrap: wrap;
  gap: 2px 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.best:hover { text-decoration: underline; }
.source span { display: block; color: var(--gold); }
.score-gap, .window-gap { color:var(--gold); line-height:1.5 }

.switch {
  width: 100%;
  padding: 10px 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.switch i {
  width: 36px;
  height: 20px;
  border-radius: 11px;
  background: #536071;
  padding: 3px;
  display: block;
  flex-shrink: 0;
}
.switch i::after {
  display: block;
  content: '';
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: white;
  transition: margin-left 0.2s;
}
.switch[aria-checked="true"] i {
  background: var(--gold);
}
.switch[aria-checked="true"] i::after {
  margin-left: auto;
}
.switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.nearby {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.nearby > span {
  font-size: 12px;
  color: var(--muted);
  font-weight: 500;
}
.nearby button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  font-size: 12px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.04);
  transition: all 0.2s;
}
.nearby button:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: var(--gold);
}
.nearby b {
  color: white;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  width: 100%;
}
</style>
