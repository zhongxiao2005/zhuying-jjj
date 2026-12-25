<script setup>
import { computed, ref, watch } from 'vue'
import { ChevronDown, GitCompareArrows, Plus, X } from '@lucide/vue'
import { init, use } from 'echarts/core'
import { RadarChart } from 'echarts/charts'
import { RadarComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { request } from '../api.js'
import { isFresh, sourceLabel, weatherAt } from '../forecast.js'
import { gapLabel } from '../scoreInputs.js'
import { radarElevation, stationOf } from '../station.js'
import { accessFor, siteReview } from '../preview/fieldNotes.js'
import { beijing, hour } from '../time.js'

use([RadarChart, RadarComponent, SVGRenderer])

const props = defineProps({
  selected: { type: Array, required: true },
  spots: { type: Array, required: true },
  forecasts: { type: Map, required: true },
  ms: { type: Number, required: true },
  start: { type: Number, required: true },
  showDemo: Boolean,
})
const emit = defineEmits(['toggle', 'close'])
const colors = ['#ffb541', '#54c7ff', '#67e2b9']
const basisLabel = { dem: '地面估高', custom: '手填', archive: '档案回退', unknown: '缺测' }
const accessBasis = {guide:'攻略',custom:'自填',archive:'档案'}
const metres = value => Number.isFinite(value) ? value + ' m' : '—'
function checkLabel({ basis, delta_m }) {
  if (basis === 'archive') return '缺少地面估高，待核对'
  if (Number.isFinite(delta_m) && Math.abs(delta_m) >= 100) {
    return '比原值' + (delta_m > 0 ? '高' : '低') + '约 ' + Math.round(Math.abs(delta_m)) + ' m，待核对'
  }
  return '待核对'
}
const available = computed(() => props.spots.filter(spot =>
  !props.selected.some(item => item.id === spot.id)))

function addSpot(event) {
  const select = event.target
  const spot = available.value.find(item => String(item.id) === select.value)
  select.value = ''
  if (spot && props.selected.length < 3) emit('toggle', spot)
}

// 直接复用详情窗口。单次授权及自建机位不触发额外的气象请求。
const comparison = ref(null)
const stamp = ms => beijing(ms).slice(0, 16) + ':00+08:00'
const sourceType = source => ['open-meteo', 'cache'].includes(source) ? 'forecast' : source
const query = computed(() => {
  if (!Number.isFinite(props.start)) return ''
  const at = Math.floor(props.ms / hour) * hour
  const ids = props.selected.filter(s => {
    const f = props.forecasts.get(s.id)
    return s.is_custom === false && !s.temporary && isFresh(f) && !f.oneOff && f.hours?.has(at)
  }).map(s => s.id)
  if (ids.length < 2) return ''
  return new URLSearchParams({ ids: ids.join(','), start: stamp(props.start), at: stamp(at) }).toString()
})
watch([query, () => props.ms, () => props.selected.map(s => props.forecasts.get(s.id))], ([value], old, onCleanup) => {
  if (old[2]?.some((snapshot, i) => snapshot !== props.forecasts.get(props.selected[i]?.id))) comparison.value = null
  if (!value || value === comparison.value?.query) return
  const controller = new AbortController()
  const timer = setTimeout(async () => {
    try {
      const data = await request('/spots/compare?' + value, { signal: controller.signal })
      if (!controller.signal.aborted) {
        comparison.value = { query: value, items: new Map(data.items.map(s => [s.id, s])) }
      }
    } catch {
      if (!controller.signal.aborted) comparison.value = { query: value, failed: true }
    }
  }, 250)
  onCleanup(() => { clearTimeout(timer); controller.abort() })
}, { immediate: true })

const columns = computed(() => props.selected.map((spot, index) => {
  const color = colors[index]
  const forecast = props.forecasts.get(spot.id)
  const station = stationOf(spot, forecast)
  const info = { spot, station, color, review:siteReview(spot), access:accessFor(spot) }
  const weather = weatherAt(spot, props.ms, forecast)
  const demo = forecast?.source === 'sample' && props.showDemo
  if ((!isFresh(forecast) && !demo) || !forecast?.hours?.has(Math.floor(props.ms/hour)*hour)) {
    const source = forecast?.source ?? 'offline'
    return { ...info, weather: { source, cloud:source === 'stale' ? weather.cloud : null } }
  }
  const result = comparison.value?.query === query.value && comparison.value.items?.get(spot.id)
  // 请求途中可能发生预报更新或降级。始终以页面已显示的同批逐小时数据为准。
  const matches = result?.metrics?.length === 5 && sourceType(result.source) === sourceType(weather.source)
      && result.fetched_at === forecast?.meta?.fetched_at
      && result.score_day === weather.day && result.score_night === weather.night
      && result.metrics[3] === weather.score && Math.abs(result.metrics[1] + weather.cloud - 100) < 0.051
  const score = weather.score ?? (spot.themes?.includes('星空') ? weather.night : weather.day)
  // 目录与对比接口若处于不同的审核版本，不借用旧分数补齐。
  if (result?.access && result.access.score !== info.access.score) {
    info.access = {difficulty:'未知',basis:'unknown',score:null}
  }
  // 旧版对比接口以档案海拔计算第三轴。统一从表格的分析海拔取值，不改动接口缓存。
  const values = matches ? [...result.metrics]
    : [(10 - spot.bortle) / 9 * 100, 100 - weather.cloud, null, score]
  values[2] = radarElevation(station)
  values[4] = info.access.score
  const gap = gapLabel(matches && Array.isArray(result.missing_inputs)
    ? [...weather.missingInputs, ...result.missing_inputs] : weather.missingInputs)
  return { ...info, weather, values, gap, mismatch: !!result && !matches }
}))
const includeAccess = computed(() => columns.value.every(c => c.access.score != null))
const sources = computed(() => new Set(columns.value.map(c => sourceType(c.weather.source))))
const warning = computed(() => {
  if (sources.value.has('loading')) return '正在读取预报，暂不合并绘制雷达图。'
  if (sources.value.has('stale')) return '有预报已过期，暂停相应评分和雷达图。'
  if (columns.value.some(c => !c.values)) return '部分机位缺少有效预报，仅比较已知条件。自建机位可在详情查询附近天气。'
  if (columns.value.some(c => c.station.elevation_m == null)) return '部分机位缺少海拔，暂不绘制雷达图。'
  if (sources.value.size > 1) return '各机位预报来源不同，暂不合并绘制雷达图。自建机位可在详情查询附近天气。'
  return ''
})
const notice = computed(() => {
  if (columns.value.some(c => c.mismatch)) return '对比接口与详情数据有差异，本次沿用详情中的逐小时预报。'
  if (comparison.value?.query === query.value && comparison.value.failed) return '对比接口暂不可用，沿用详情中的逐小时数据。'
  if (sources.value.has('sample')) return '天气和评分均为示例，仅供演示。'
  return ''
})

const radar = ref(null)
// 选满两个才挂载图表。移除机位或关窗时一起释放监听和图表实例。
watch(radar, (element, _, onCleanup) => {
  if (!element) return
  const chart = init(element, null, { renderer: 'svg' })
  const stop = watch(columns, items => {
    if (items.some(item => item.values?.[2] == null)) return
    const axes = ['暗夜纯净度', '晴朗度', '海拔', '出片指数']
    if (includeAccess.value) axes.push('抵达友好度')
    chart.setOption({
      animation:false,
      radar: {
        indicator: axes.map(name => ({ name, max: 100 })),
        center: ['50%', '52%'], radius: '66%', axisNameGap: 8, splitNumber: 5,
        axisName: { color: '#c4cfdb', fontSize: 11 },
        splitArea: { areaStyle: { color: ['#ffffff04', '#ffffff09'] } },
        splitLine: { lineStyle: { color: '#ffffff22' } },
        axisLine: { lineStyle: { color: '#ffffff2d' } },
      },
      series: [{
        type: 'radar', symbol: 'circle', symbolSize: 4, silent: true,
        lineStyle: { width: 1.8 }, areaStyle: { opacity: 0.12 },
        data: items.map(item => ({
          name: item.spot.name, value: item.values.slice(0,axes.length), itemStyle: { color: item.color },
        })),
      }],
    }, {notMerge:true})
  }, { immediate: true })
  const observer = new ResizeObserver(() => chart.resize())
  observer.observe(element)
  onCleanup(() => {
    stop()
    observer.disconnect()
    chart.dispose()
  })
}, { flush: 'post' })
</script>

<template>
  <section class="glass compare" aria-label="机位对比">
    <header>
      <GitCompareArrows :size="17" color="var(--gold)" />
      <h2>机位对比</h2>
      <span class="count">{{ selected.length }} / 3</span>
      <label v-if="selected.length < 3 && available.length" class="add">
        <Plus :size="14" />添加机位<ChevronDown :size="13" />
        <select aria-label="添加对比机位" @change="addSpot">
          <option value="" disabled selected>添加机位</option>
          <option v-for="spot in available" :key="spot.id" :value="spot.id">
            {{ spot.region }} · {{ spot.name }}
          </option>
        </select>
      </label>
      <button class="close" aria-label="关闭机位对比" @click="emit('close')"><X :size="17" /></button>
    </header>

    <div v-if="selected.length < 2" class="waiting">
      <button v-if="selected.length" class="chosen" @click="emit('toggle', selected[0])">
        <span>{{ selected[0].name }}</span><X :size="14" />
      </button>
      <p>{{ selected.length ? '再添加 1 个机位即可对比' : '选择 2 至 3 个机位，对比同一时刻的拍摄条件' }}</p>
    </div>

    <template v-else>
      <p v-if="warning" class="note" role="status">{{ warning }}</p>
      <div v-else ref="radar" class="radar" aria-hidden="true"></div>
      <p v-if="!warning && notice" class="note" role="status">{{ notice }}</p>
      <table aria-label="各机位当前时刻的拍摄条件">
        <thead>
          <tr>
            <th scope="col">拍摄条件</th>
            <th v-for="item in columns" :key="item.spot.id" scope="col">
              <button class="chosen" :style="{ color: item.color }"
                :title="'移除 ' + item.spot.name" :aria-label="'移除 ' + item.spot.name"
                @click="emit('toggle', item.spot)">
                <span>{{ item.spot.name }}</span><X :size="13" />
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr><th scope="row">日景分</th><td v-for="c in columns" :key="c.spot.id">{{ c.weather.day == null ? '—' : c.weather.day + ' 分' }}</td></tr>
          <tr><th scope="row">星空分</th><td v-for="c in columns" :key="c.spot.id">{{ c.weather.night == null ? '—' : c.weather.night + ' 分' }}</td></tr>
          <tr v-if="columns.some(c => c.gap)" class="score-gap"><th scope="row">缺测未计</th>
            <td v-for="c in columns" :key="c.spot.id">
              <span v-if="c.gap" class="check">{{ c.gap }}</span>
              <template v-else>{{ c.values ? '无缺项' : '—' }}</template>
            </td>
          </tr>
          <tr><th scope="row">暗夜等级</th><td v-for="c in columns" :key="c.spot.id">B{{ c.spot.bortle }} · {{ c.spot.is_custom ? '自填' : '示意' }}</td></tr>
          <tr v-if="columns.some(c => c.spot.nightlight)">
            <th scope="row">卫星夜光<br><small>nW cm⁻² sr⁻¹</small></th>
            <td v-for="c in columns" :key="c.spot.id">
              <template v-if="Number.isFinite(c.spot.nightlight?.radiance)">
                {{ c.spot.nightlight.radiance.toFixed(2) }} · {{ c.spot.nightlight.nights }} 夜<br>
                {{ c.spot.nightlight.period }}{{ c.spot.nightlight.quality === 'low' ? '（样本少）' : '' }}
              </template>
              <template v-else>暂无观测</template>
            </td>
          </tr>
          <tr><th scope="row">总云量</th><td v-for="c in columns" :key="c.spot.id">{{ c.weather.cloud == null ? '—' : c.weather.cloud + '%' }}</td></tr>
          <tr>
            <th scope="row">原始海拔</th>
            <td v-for="c in columns" :key="c.spot.id">
              <template v-if="!c.spot.temporary && Number.isFinite(c.spot.elevation)">
                {{ c.spot.is_custom ? '手填' : '档案' }} {{ metres(c.spot.elevation) }}
              </template>
              <template v-else>—</template>
            </td>
          </tr>
          <tr>
            <th scope="row">分析海拔</th>
            <td v-for="c in columns" :key="c.spot.id">
              {{ metres(c.station.elevation_m) }}
              <small class="basis">{{ basisLabel[c.station.basis] }}</small>
              <small v-if="c.station.needs_check" class="check">{{ checkLabel(c.station) }}</small>
            </td>
          </tr>
          <tr><th scope="row">抵达难度</th><td v-for="c in columns" :key="c.spot.id">
            {{ c.access.difficulty }}<small v-if="accessBasis[c.access.basis]" class="basis">{{ accessBasis[c.access.basis] }}</small>
          </td></tr>
          <tr v-if="columns.some(c => c.review)" class="review-row"><th scope="row">站位与通行</th>
            <td v-for="c in columns" :key="c.spot.id">
              <template v-if="c.review">
                <span class="check">站位{{ c.review.status }}</span>
                {{ c.review.access_note }}<small class="basis">{{ c.review.checked }} 查证</small>
              </template>
              <template v-else>暂无核查资料</template>
            </td>
          </tr>
          <tr><th scope="row">预报来源</th><td v-for="c in columns" :key="c.spot.id">{{ c.weather.source === 'loading' ? '正在读取' : c.values || c.weather.source === 'stale' ? sourceLabel(c.weather.source) : '暂无预报' }}</td></tr>
        </tbody>
      </table>
      <p class="note">雷达图取分析海拔，0–3000 米对应 0–100 分。海拔资料未经实地核验。</p>
      <p class="note">星空题材取星空分，其余取日景分。<template v-if="!includeAccess">部分机位抵达难度未知，对比不计抵达友好度。</template><template v-else>抵达友好度按轻松、中等、硬核分别记 90、60、30 分。</template>开放情况请查当日公告。</p>
    </template>
  </section>
</template>

<style scoped>
.compare {
  position: fixed;
  z-index: 8;
  top: calc(50% - 35px);
  left: 50%;
  transform: translate(-50%, -50%);
  width: min(500px, 100vw - 640px);
  max-height: calc(100dvh - 200px);
  overflow: auto;
  overscroll-behavior: contain;
  pointer-events: auto;
  padding: 0 20px 16px;
  --heading: 54px;
  scroll-padding-top: var(--heading);
  font-variant-numeric: tabular-nums;
}
header, .add, .chosen, .close { display: flex; align-items: center; gap: 6px; }
header {
  gap: 9px; height: var(--heading); position: sticky; top: 0;
  background: #101b29; z-index: 2;
}
h2, p { margin: 0; }
h2 { font-size: 16px; font-weight: 600; }
.count, .note, .waiting, th { color: var(--muted); }
.count { margin-right: auto; font-size: 12px; }
.add, .waiting .chosen {
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid var(--line);
  color: var(--gold);
  font-size: 12px;
}
.add { position: relative; }
.add select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
  color-scheme: dark;
}
.add:focus-within { outline: 2px solid var(--blue); }
.close { justify-content: center; width: 29px; height: 29px; color: var(--muted); border-radius: 50%; }
.close:hover, .add:hover, .chosen:hover { background: #ffffff15; }
.waiting { padding: 22px 0 9px; text-align: center; font-size: 13px; }
.waiting .chosen { margin: 0 auto 12px; }
.radar { height: 182px; width: 100%; }
table { table-layout: fixed; width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
thead th {
  position:sticky; top:var(--heading); z-index:1;
  background:#101b29; box-shadow:0 1px var(--line);
}
th, td { padding: 6px 1px; border-top: 1px solid var(--line); text-align: center; }
th { font-size: 12px; font-weight: 400; }
th:first-child { text-align: left; width: 19%; }
.basis, .check { display: block; line-height: 1.45; font-size: 11px; color: var(--muted); }
.check { color: var(--gold); }
.review-row td { vertical-align:top; text-align:left; font-size:12px; line-height:1.5; overflow-wrap:anywhere; padding-inline:4px }
tbody tr:nth-child(-n+2) td { font-weight: 600; }
.chosen {
  justify-content: center;
  margin: auto;
  padding: 4px 2px;
  gap: 3px;
  max-width: 100%;
  border-radius: 6px;
  font-size: 12px;
}
.chosen svg { flex: none; }
.chosen span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.note { text-align: center; font-size: 11px; margin-top: 9px; }
@media (max-width: 1079px) {
  .compare { width: min(500px, 100vw - 24px); }
}
@media (max-width: 520px), (max-height: 650px) {
  .compare { top: 50%; max-height: calc(100dvh - 36px); padding: 0 14px 14px; --heading: 48px; }
  header { gap: 5px; }
  .radar { height: 154px; }
  th, td { padding-block: 5px; }
  th:first-child { width: 64px; }
  .add { gap: 2px; padding-inline: 6px; }
}
</style>
