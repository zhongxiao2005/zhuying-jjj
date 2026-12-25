<script setup>
import { computed, defineAsyncComponent, nextTick, onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { BookMarked, Aperture, GitCompareArrows, Plus, MapPin, View } from '@lucide/vue'
import RegionalMap from './components/RegionalMap.vue'
import PrivateWeather from './components/PrivateWeather.vue'
import PhotoPreview from './components/PhotoPreview.vue'
import PanoramaEntry from './components/PanoramaEntry.vue'
import { extraPanoramas, hasPanorama, moveLocalPanorama, removeLocalPanorama } from './preview/panoramas.js'
import FilterPanel from './components/FilterPanel.vue'
import TimeSlider from './components/TimeSlider.vue'
import CloudWeather from './components/CloudWeather.vue'
import LiveClock from './components/LiveClock.vue'
import AddSpotModal from './components/AddSpotModal.vue'
import { spots as sampleSpots } from './demo.js'
import { beijing, bestWindow, currentMinute, datePlan } from './time.js'
import { listSpots, saveSpot, updateSpot, deleteSpot, request } from './api.js'
import { checkCatalogHealth, useCatalogRecovery } from './useCatalogRecovery.js'
import { targetProblem } from './regionalLayers.js'
import { forecastForTheme, matches, moonlessSlot, tripKind } from './catalog.js'
import { readPlan, timelineEnd, writePlan } from './planLink.js'
import { hasPhoto, clearPhotos, movePhotos } from './preview/photos.js'
import { reviewedTarget } from './preview/fieldNotes.js'
import SpotActions from './components/SpotActions.vue'
import ShootingTarget from './components/ShootingTarget.vue'
import { isFresh, sourceLabel, useForecasts } from './forecast.js'

// 图表只在需要显示相应面板时加载，不阻塞地图初始化。
const PlanBook = defineAsyncComponent(() => import('./components/PlanBook.vue'))
const SpatialToolbox = defineAsyncComponent(() => import('./components/spatial/SpatialToolbox.vue'))
const SpotDetailCard = defineAsyncComponent(() => import('./components/SpotDetailCard.vue'))
const ComparePanel = defineAsyncComponent(() => import('./components/ComparePanel.vue'))
const PanoramaViewer = defineAsyncComponent(() => import('./components/PanoramaViewer.vue'))
const SceneGallery = defineAsyncComponent(() => import('./components/SceneGallery.vue'))
const spots = ref(sampleSpots.map(spot => ({ ...spot })))
const catalog = ref('loading')
const checking = ref(false)
const current = ref(null)
const initial = readPlan()
const restored = ref(false)
const is3D = ref(initial.is3D)
const expanded = ref(false)
const defaults = { region: '全部', themes: [], text: '', bortle: 9, hideUncertain: false, media: '' }
const filters = ref({ ...defaults })
const layers = ref({ enhance: true, light: true, shadows: true, buildings: true, zones: false, nightlights: false,
  borders: true, sight: false, directions: true, localOnly: false, daily: false })
const filtered = computed(() => spots.value.filter(s => matches(s, filters.value)))
const showExtras = computed(() => ['全部','北京'].includes(filters.value.region) &&
  !filters.value.media && !filters.value.text && !filters.value.themes.length && filters.value.bortle===9 && !filters.value.hideUncertain)

const start = ref(initial.start ?? initial.ms ?? currentMinute())
const ms = ref(initial.ms ?? start.value)
const showDetail = ref(false)
const compared = ref([])
const comparedIds = computed(() => compared.value.map(s => s.id))
const comparing = ref(false)
const analysis = ref(false)
const drawing = ref(false)
const hits = ref(null)
function setAnalysis(value) {
  if (value && (adding.value || picking.value || aiming.value || library.value || scene.value)) return
  if (value) {
    comparing.value = false
    timeline.value?.pause()
    regionalMap.value?.cancelInspect()
    filterPanel.value?.collapse()
    expanded.value = false
  }
  analysis.value = value
  if (!value) {
    drawing.value = false
    hits.value = null
  }
}
function updateDrawing(value) {
  drawing.value = value
  if (value) {
    comparing.value = false
    timeline.value?.pause()
    filterPanel.value?.collapse()
  }
}
const adding = ref(false)
const editing = ref(false)
const saving = ref(false)
const saveError = ref('')
const picking = ref(false)
const aiming = ref(false)
const target = ref(null)
const height = ref(0)
const lens = ref(null)
const measurement = ref(null)
watch([target,height], () => { measurement.value = null }, {flush:'sync'})
const sector = ref(null)
const library = ref(false)
watch(target, () => { height.value = 0; lens.value = null; sector.value = null }, {flush:'sync'})
const targetWarning = ref('')
const sightSpot = computed(() => current.value && target.value
  ? { ...current.value, target_peak: target.value, target: target.value.name } : current.value)
function chooseTarget() {
  regionalMap.value?.cancelInspect()
  timeline.value?.pause()
  expanded.value = false
  targetWarning.value = ''
  aiming.value = true
}
function placePoint(point) {
  if (picking.value) return modal.value?.applyPosition(point)
  if (!aiming.value || !current.value) return
  targetWarning.value = targetProblem(current.value,point)
  if (targetWarning.value) return
  setTarget({ lng:point.lng, lat:point.lat, name:'手选目标', approximate:false })
}
function setTarget(point, initialHeight = 0) {
  if (!point) return
  target.value = point
  height.value = initialHeight
  layers.value.sight = true
  aiming.value = false
}
// 资料撤回或目标变动时，已选的核实目标也随之失效。手选目标不依赖目录。
watch(() => reviewedTarget(current.value), peak => {
  if (!target.value?.id || target.value === peak) return
  target.value = null
  layers.value.sight = false
})
const modal = ref(null)
const timeline = ref(null)
const regionalMap = ref(null)
const cloudOverlay = shallowRef(null)
const weather = ref(null)
const mapInstance = ref(0)
const recovery = ref(null)
function recreateMap(view) {
  setAnalysis(false)
  recovery.value = view
  mapInstance.value++
}
const scene = ref(null)
const spotsById = computed(() => new Map([current.value, ...compared.value]
  .filter(Boolean).map(spot => [spot.id, spot])))
const activeIds = computed(() => {
  if (catalog.value !== 'online') return []
  return comparing.value ? [...spotsById.value.keys()] : current.value ? [current.value.id] : []
})
const { forecasts, queryOnce, invalidate, forceRefresh } = useForecasts(activeIds, start, spotsById)
// 示例开关只在当前页面内有效，刷新及复制计划不保留。
const showDemo = ref(false)
const windowTheme = ref('')
const trip = ref(null)
function themeForDetail(theme) {
  trip.value = null
  windowTheme.value = theme
}
watch(start, () => { trip.value = null }, { flush:'sync' })
watch(current, (next, previous) => {
  if (previous?.temporary && previous.id !== next?.id) clearPhotos(previous.id)
  themeForDetail('')
  aiming.value = false
  if (target.value) layers.value.sight = false
  target.value = null
}, { flush: 'sync' })
const forecast = computed(() => {
  const data = forecasts.get(current.value?.id)
  if (trip.value && data?.trips && isFresh(data) && (data.anchor === start.value || trip.value.fromDetail)) {
    const option = trip.value
    const slot = data.trips[option.key]
    const best = option.moonless ? moonlessSlot(slot,option.moonless,start.value) : option.visible ? slot?.visible_window : slot
    return { ...data, best, theme:option.theme, trip:option.label, tripKey:option.key, moonless:option.moonless, visibleTrip:!!option.visible }
  }
  return forecastForTheme(data, windowTheme.value)
})
// 从详情切换窗口只移动时间轴，不重置机位、地图目标或单次预报授权。
function seekTrip(key, visible = true, moonless = 0) {
  const data = forecasts.get(current.value?.id)
  if (!isFresh(data) || !['sunrise','sunset','night'].includes(key)) return
  const slot = data.trips?.[key]
  const kind = tripKind(key === 'night' ? 'stars' : key, visible, moonless)
  const period = bestWindow(kind.moonless ? moonlessSlot(slot,moonless,start.value)
    : kind.visible ? slot?.visible_window : slot, start.value)
  if (!period) return
  trip.value = { ...kind, fromDetail:true }
  timeline.value?.seek(period.target)
}
const status = computed(() => {
  if (catalog.value === 'loading') return '正在读取机位'
  if (catalog.value === 'offline') return '机位库离线'
  if (forecast.value?.source === 'sample' && !showDemo.value) return '仅天文规划'
  if (forecast.value?.source === 'loading') return '正在读取预报'
  if (forecast.value?.source === 'offline') return '预报不可用'
  if (forecast.value) return sourceLabel(forecast.value.source)
  return '机位库 · 暗夜等级示意'
})

const pauseRecovery = computed(() => adding.value || saving.value || picking.value || aiming.value ||
  drawing.value || library.value || !!scene.value || expanded.value || (checking.value && catalog.value === 'online'))
useCatalogRecovery(catalog, pauseRecovery, loadCatalog)
// 每次打开项目仅通知一次。日期以实际北京时间为准，回放、切换图层、跨夜重连均不触发采集。
const openedDay = beijing(Date.now()).slice(0, 10)
const stopStartup = watch(catalog, state => {
  if (state !== 'online') return
  stopStartup()
  if (beijing(Date.now()).slice(0, 10) !== openedDay) return
  // 同一天多窗口和刷新由本机服务去重。写请求失去响应时只通过天气面板查询结果。
  request('/clouds/fy4b/start', { body: {} }).catch(() => {})
})
async function loadCatalog(signal) {
  if (checking.value) return
  checking.value = true
  try {
    const data = await listSpots()
    if (signal?.aborted) return
    // 重连时保留同一机位的本地全景。其它页面改过的记录必须重新取报和定位。
    const existing = new Map(spots.value.map(s => [s.id, s]))
    spots.value = data.map(s => {
      const old = existing.get(s.id)
      // 资料从独立审核目录加载，撤回资料时数据库 revision 可能没有变化。
      // 离线样例恢复为同坐标的公共机位，保留手选目标和本地照片，不重开详情或移动地图。
      if (old && (old.revision === s.revision ||
          (old.revision == null && !s.is_custom && old.lng === s.lng && old.lat === s.lat)))
        return Object.assign(old, s, {field_notes:s.field_notes, surface_reference:s.surface_reference, target_peak:s.target_peak})
      if (old) {
        moveLocalPanorama(old,s)
        invalidate(s.id)
      }
      return s
    })
    const latest = new Map(spots.value.map(s => [s.id,s]))
    for (const [id, old] of existing) {
      if (!latest.has(id)) {
        invalidate(id)
        clearPhotos(id)
        removeLocalPanorama(old)
      }
    }
    compared.value = compared.value.map(s => latest.get(s.id)).filter(Boolean)
    if (current.value && !current.value.temporary) {
      const replacement = latest.get(current.value.id)
      // 撤回外链等资料可以不改机位版本号。重连也要按当前筛选重新判断。
      if (!replacement || !filtered.value.includes(replacement)) current.value = null
      else if (current.value !== replacement) {
        if (signal) current.value = replacement
        else select(replacement)
      }
    }
    catalog.value = 'online'
  } catch {
    if (signal?.aborted) return
    catalog.value = 'offline'
  } finally {
    checking.value = false
  }
  if (!restored.value) {
    const requested = filtered.value.find(s => s.id === initial.id)
    if (requested && !current.value) select(requested)
    // 离线样例库里没有自建机位。等重连成功或用户另选机位，再重写当前链接。
    restored.value = !initial.id || !!current.value || catalog.value === 'online'
  }
}
const plan = computed(() => ({ id: current.value?.temporary ? null : current.value?.id,
  ms: ms.value, start: start.value, is3D: is3D.value }))
// 实时页刷新后继续跟随。复制计划和保存快照仍用包含确切时间的 plan。
const following = computed(() => timeline.value?.following ?? !Number.isFinite(initial.ms))
watch([plan, restored, following], () => {
  if (restored.value) writePlan(following.value ? {id:plan.value.id, is3D:plan.value.is3D} : plan.value)
})
const sceneSpots = computed(() => current.value?.temporary ? [current.value, ...spots.value] : spots.value)
const panoramaSpots = computed(() => [...sceneSpots.value.filter(hasPanorama), ...extraPanoramas])
// 浏览其他实景只切换取景器，保留地图机位、拍摄时间和手选目标。
function openScene(spot, album = false) {
  if (drawing.value || picking.value || aiming.value || adding.value || comparing.value) return
  timeline.value?.pause()
  expanded.value = false
  scene.value = { spot, album }
}

function openDetail() {
  if (matchMedia('(max-width:610px), (orientation:landscape) and (max-height:500px)').matches)
    weather.value?.collapse()
  showDetail.value = true
}
function select(spot, route) {
  restored.value = true
  current.value = spot
  trip.value = route?.kind ?? null
  if (route?.ranked) windowTheme.value = route.theme
  if (route?.kind) timeline.value?.seek(route.target)
  if (route?.ranked) nextTick(() => { if (current.value?.id === spot.id) forceRefresh(spot.id) })
  openDetail()
  if (!spot.temporary && !drawing.value) nextTick(() => regionalMap.value?.focus())
}
let nextTemporaryId = -1
function inspect(point) {
  select({ ...point, id: nextTemporaryId--, temporary: true, name: point.region + ' · 临时取景点',
    themes: ['日出','日落'], bortle: 5, target: null })
}
// 改筛选只隐藏不匹配的机位，不替用户移动视角。
watch(filters, () => {
  if (!current.value?.temporary && !filtered.value.includes(current.value)) current.value = null
}, { deep: true, flush: 'post' })
watch([showDetail, comparing, adding, current], () => {
  if (!showDetail.value || comparing.value || adding.value || !current.value) expanded.value = false
})

function toggleCompare(spot) {
  if (spot.temporary || spot.id < 1) return
  const i = compared.value.findIndex(s => s.id === spot.id)
  if (i >= 0) compared.value.splice(i, 1)
  else if (compared.value.length < 3) compared.value.push(spot)
}
async function beginAdd(edit = false) {
  if (catalog.value !== 'online' || checking.value || adding.value || drawing.value) return
  const selected = current.value
  checking.value = true
  try {
    await checkCatalogHealth()
  } catch {
    catalog.value = 'offline'
    return
  } finally {
    checking.value = false
  }
  if (selected !== current.value || scene.value || aiming.value || drawing.value) return
  setAnalysis(false)
  editing.value = edit === true && current.value?.is_custom === true
  regionalMap.value?.cancelInspect()
  comparing.value = false
  saveError.value = ''
  adding.value = true
}
async function addSpot(fields) {
  if (saving.value) return
  saving.value = true
  saveError.value = ''
  try {
    const original = current.value
    const spot = editing.value ? await updateSpot(original, fields) : await saveSpot(fields)
    if (editing.value) {
      invalidate(spot.id)
      spots.value = spots.value.map(s => s.id === spot.id ? spot : s)
      compared.value = compared.value.map(s => s.id === spot.id ? spot : s)
    } else {
      spots.value.push(spot)
      if (original?.temporary) movePhotos(original.id, spot.id)
    }
    const updated = spots.value.find(s => s.id === spot.id)
    if (editing.value || original?.temporary) moveLocalPanorama(original, updated)
    filters.value = { ...defaults }
    select(updated)
    adding.value = false
    if (catalog.value === 'offline') await loadCatalog()
  } catch (error) {
    saveError.value = error.name === 'Error' ? error.message : '未能确认保存，请检查本地服务后再试。'
  } finally {
    saving.value = false
  }
}
async function removeSpot() {
  const spot = current.value
  if (saving.value || !editing.value || !spot?.is_custom) return
  saving.value = true
  saveError.value = ''
  try {
    await deleteSpot(spot)
    invalidate(spot.id)
    compared.value = compared.value.filter(s => s.id !== spot.id)
    spots.value = spots.value.filter(s => s.id !== spot.id)
    clearPhotos(spot.id)
    removeLocalPanorama(spot)
    current.value = null
    adding.value = editing.value = showDetail.value = false
  } catch (error) {
    saveError.value = error.message || '删除失败，请检查本地服务。'
  } finally {
    saving.value = false
  }
}
const filterPanel = ref(null)
const draft = computed(() => {
  const spot = current.value
  if (!spot || spot.temporary) return null
  return {spot, ms:ms.value, start:start.value, is3D:is3D.value, showDemo:showDemo.value,
    theme:trip.value?.theme || forecast.value?.theme || windowTheme.value,
    trip:trip.value, lens:lens.value, measurement:measurement.value, height:height.value, target:target.value, compared:compared.value}
})
function seekDate(time) {
  if (time >= start.value && time <= timelineEnd(start.value)) return timeline.value?.seek(time)
  if (!Number.isFinite(time)) return
  const plan = datePlan(beijing(time).slice(0,10),time)
  if (plan) timeline.value?.restore(plan.start,plan.ms)
}
function openLibrary() {
  // 标题、快照和导出卡共用打开时的北京时间，跨分钟也不滚动。
  if (draft.value) timeline.value?.seek(ms.value)
  else timeline.value?.pause()
  regionalMap.value?.cancelInspect()
  expanded.value = false
  library.value = true
}
function visitSaved(spot) {
  setAnalysis(false)
  library.value = false
  filters.value = {...defaults}
  filterPanel.value?.collapse()
  select(spot)
}
function restorePlan(item) {
  showDemo.value = false
  is3D.value = item.is3D
  compared.value = item.compared
  timeline.value?.restore(item.start, item.ms)
  visitSaved(item.spot)
  if (item.target) setTarget(item.target)
  else {
    target.value = null
    layers.value.sight = false
  }
  height.value = item.height
  lens.value = item.lens
  themeForDetail(item.theme)
  const rule = item.trip
  if (rule) trip.value = {...tripKind(rule.key === 'night' ? 'stars' : rule.key,rule.visible,rule.moonless), fromDetail:true}
  // 不沿用上次页内授权及预报，使用恢复后的时段重新读取。
  invalidate(item.spot.id)
}
function escape(event) {
  if (event.key !== 'Escape' || saving.value) return
  if (library.value) library.value = false
  else if (scene.value) scene.value = null
  else if (aiming.value) aiming.value = false
  else if (picking.value) picking.value = false
  else if (adding.value) adding.value = false
  else if (comparing.value) comparing.value = false
  else if (expanded.value) expanded.value = false
  else if (drawing.value) return // 工具箱接收同一次 Esc，只撤销草稿。
  else if (analysis.value) setAnalysis(false)
  else if (regionalMap.value?.cancelInspect()) return
  else if (weather.value?.collapse()) return
  else showDetail.value = false
}
onMounted(loadCatalog)
onMounted(() => window.addEventListener('keydown', escape))
onBeforeUnmount(() => window.removeEventListener('keydown', escape))
</script>

<template>
  <main :class="{analyzing:analysis}">
    <RegionalMap ref="regionalMap" :key="mapInstance" :recovery="recovery" @recreate="recreateMap"
      :detail-open="showDetail && !!current && !analysis"
      :cloud-overlay="analysis || picking || aiming ? null : cloudOverlay" :online="catalog === 'online'"
      v-model:is3D="is3D" :spot="current" :spots="filtered" :ms="ms" :layers="layers" :forecast="forecast"
      :analysis="analysis" :drawing="drawing" :hits="hits" @analysis="setAnalysis"
      :show-extras="showExtras && !analysis" :panorama-open="!!scene" @panorama="openScene"
      :sight-spot="sightSpot" :sector="aiming || picking ? null : sector" :picking="picking || aiming" @select="select" @inspect="inspect" @pick="placePoint">
      <template #tools="{map,padding}">
        <SpatialToolbox v-if="analysis" class="glass spatial-panel" aria-label="空间分析工具箱"
          :map="map" :fit-padding="padding" :spots="filtered" :selected-spot="current" :catalog-revision="spots"
          :compared-ids="comparedIds" :offline="catalog !== 'online'"
          @select="select" @toggle-compare="toggleCompare" @close="setAnalysis(false)"
          @busy="updateDrawing" @hits="hits = $event" />
      </template>
    </RegionalMap>
    <div v-if="aiming" class="glass pick-hint">
      {{ targetWarning || '点选拍摄目标' }}<button class="btn" @click="aiming = false">取消选目标</button>
    </div>
    <div v-show="!picking && !aiming" class="ui">
      <div class="brand"><Aperture /><h1>逐影京津冀</h1><span>{{ status }}</span></div>
      <LiveClock />
      <div class="actions">
        <button class="glass btn library-toggle" aria-label="拍摄计划与收藏" :disabled="drawing || comparing || adding || (checking && catalog !== 'offline')"
          @click="openLibrary"><BookMarked />计划</button>
        <button class="glass btn pano-gallery" aria-label="实景地图" :disabled="drawing || comparing || adding"
          :title="hasPanorama(current) ? '进入当前机位 360° 全景' : hasPhoto(current) ? '查看当前机位实拍原片' : '浏览 360° 全景和实拍照片'"
          @click="openScene(current)">
          <View />实景<span>地图</span>
        </button>
        <button class="glass btn" :disabled="drawing" @click="comparing = !comparing" :aria-pressed="comparing">
          <GitCompareArrows />对比 {{ compared.length }}/3
        </button>
        <button v-if="catalog === 'offline'" class="glass btn" :disabled="drawing || checking" title="后台将自动重连，点击立即重试" @click="loadCatalog()">重连机位库</button>
        <button v-else class="btn primary" :disabled="drawing || checking || saving" @click="beginAdd()"><Plus />添加机位</button>
      </div>
      <FilterPanel ref="filterPanel" :disabled="drawing" v-model:filters="filters" v-model:layers="layers" :filtered="filtered" :is3D="is3D"
        :spot="sightSpot" :spots="spots" :ms="ms" :start="start"
        :online="catalog === 'online'" @reset="filters = { ...defaults }" @select="select" />
      <CloudWeather ref="weather" v-show="!analysis" :ms="ms" :spot="current" :close-view="regionalMap?.cloudClose"
        :is3D="is3D" :exaggeration="regionalMap?.exaggeration ?? 1"
        :paused="analysis || picking || aiming || !!scene" @overlay="cloudOverlay = $event"
        @now="timeline?.followNow()" @seek="seekDate" @overview="regionalMap?.overview()" />
      <SpotDetailCard v-if="showDetail && current" v-show="!analysis" :key="current.id + '/' + current.revision" :spot="current" :spots="filtered" :ms="ms" :start="start" :forecast="forecast"
        v-model:show-demo="showDemo" @theme="themeForDetail" @trip="seekTrip" @retry="forceRefresh(current.id)"
        @seek="timeline?.seek($event)" @save-spot="beginAdd()" :online="catalog === 'online'"
        :compared="compared.includes(current)" :full="compared.length === 3"
        @close="showDetail = false" @toggle="toggleCompare" @select="select">
        <SpotActions :key="current.id" :spot="current" :plan="plan" :online="catalog === 'online' && !checking" @edit="beginAdd(true)" />
        <ShootingTarget @measurement="measurement = $event" v-model:lens="lens" @sector="sector = $event" v-model:height="height" :spot="current" :target="target" :ms="ms" :start="start" :forecast="forecast"
          @seek="seekDate" @choose="chooseTarget" @use-target="setTarget" @clear="target = null; layers.sight = false" />
          <PanoramaEntry :spot="current" @open="openScene" @album="openScene(current,true)" @online="timeline?.pause()" />
        <PhotoPreview :spot="current" :ms="ms" :forecast="forecast" :show-demo="showDemo" v-model:expanded="expanded" />
        <PrivateWeather v-if="catalog === 'online' && (current.temporary || current.is_custom)"
          :key="current.id" :forecast="forecast" @query="queryOnce(current)" />
      </SpotDetailCard>
      <button v-else-if="current && !analysis" class="glass btn reopen" @click="openDetail">
        <MapPin />{{ current.name }}
      </button>
      <ComparePanel v-if="comparing" :selected="compared" :spots="spots" :ms="ms" :start="start" :forecasts="forecasts"
        :show-demo="showDemo" @toggle="toggleCompare" @close="comparing = false" />
      <TimeSlider ref="timeline" v-model="ms" v-model:start="start" :initial-time="initial.ms"
        @now="weather?.live()"
        :spot="current ?? {lng:116.4, lat:39.9}" :forecast="forecast" :show-demo="showDemo" />
    </div>
    <PlanBook v-if="library" :spots="spots" :draft="draft" :forecast="forecast" @close="library=false" @restore="restorePlan" @visit="visitSaved" />
    <AddSpotModal v-if="adding" ref="modal" v-model:picking="picking" :spot="current" :saving="saving" :error="saveError"
      :editing="editing" @remove="removeSpot" @close="adding = false" @save="addSpot" />
    <PanoramaViewer v-if="!scene?.album && hasPanorama(scene?.spot)" :spot="scene.spot" :spots="panoramaSpots"
      @select="openScene" @album="openScene(scene.spot,true)" @directory="openScene(null)" @close="scene = null" />
    <SceneGallery v-else-if="scene" :initial="scene.spot" :spots="sceneSpots" :panoramas="panoramaSpots"
      @panorama="openScene" @close="scene = null" />
  </main>
</template>
