<script setup>
import { computed, onMounted, onBeforeUnmount, onUnmounted, ref, shallowRef, watch } from 'vue'
import { MapLibreMap, Marker, ScaleControl, setWorkerUrl } from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import 'maplibre-gl/dist/maplibre-gl.css'
import { ScanSearch, Camera, Crosshair, MapPinned, Minus, Plus, Map as MapIcon, Mountain, Ruler } from '@lucide/vue'
import { addNightlights, initRegionalLayers, refreshZones, syncDaily, syncRegionalLayers, syncSector, regionAt, sightReason } from '../regionalLayers.js'
import daily from '../preview/daily.json'
import { extraPanoramas, hasPanorama } from '../preview/panoramas.js'
import { eoxCredit, imageryEvents, retrySatellite } from '../clippedTiles.js'
import { skyRays } from '../directions.js'
import { sunlight } from '../solar.js'
import { labelScheduler, overviewCamera, rim, terrainAngle } from '../terrainView.js'
import { placeMarkers } from '../markerLayout.js'
import { applyTerrainScale, detailOpacity, detailZoom, hillshadeZoom, regionalLight, reliefScale, satelliteRequests } from '../terrainScale.js'
import { cloudLayer, cloudZoomLimit } from '../cloudLayer.js'
import { cloudVolume, volumeFade } from '../cloudVolume.js'
import { volumeColumn } from '../cloudVolumeData.js'
import { clock } from '../time.js'
import { sampleCloud, sampleInfrared } from '../cloudFrames.js'
import { sampleFy, fyReading } from '../fy4b.js'
import { bands, heights } from '../cloudStyle.js'
import { grid } from '../terrainGrid.js'
import { addTerrainEdge } from '../terrainEdge.js'
import { addVectorMaps, syncBase, syncBuildings } from '../vectorBasemap.js'
import { terrainLight } from '../terrainLight.js'
import OrbitControl from './OrbitControl.vue'

setWorkerUrl(workerUrl)
const props = defineProps({
  spot: Object, spots: Array, ms: Number, layers: Object, picking: Boolean, panoramaOpen: Boolean, forecast: Object,
  sightSpot: Object, sector: Object, recovery: Object, showExtras: Boolean,
  analysis: Boolean, drawing: Boolean, hits: Set, cloudOverlay: Object, online: Boolean, detailOpen: Boolean,
})
const emit = defineEmits(['select', 'inspect', 'pick', 'panorama', 'recreate', 'analysis'])
const container = ref(null)
const is3D = defineModel('is3D', { default: true })
const ready = ref(false)
const nightInfo = ref(null)
const compactLegend = ref(window.innerWidth <= 610)
const zoneStats = ref([])
const zoneError = ref('')
const nightError = ref('')
const nightScale = computed(() => {
  const stops = Object.entries(nightInfo.value.overlay.ramp).sort(([a], [b]) => a - b)
  const max = Math.log1p(stops.at(-1)[0])
  const colors = stops.map(([value, rgba]) =>
    `rgb(${rgba.slice(0, 3).join(' ')}) ${100 * Math.log1p(value) / max}%`)
  return `linear-gradient(to right, ${colors.join(',')})`
})
const warning = ref('')
const busy = ref(true)
const orbiting = ref(false)
const touchOnly = window.matchMedia('(hover:none) and (pointer:coarse)').matches
const auxiliaryLight = ref(false)
const localTerrain = ref(false)
const interrupted = ref(false)
const detailMissing = ref(false)
const closeView = ref(false)
const hdActive = ref(false)
const hdRequests = satelliteRequests()
let hdTimer
const streetError = ref(false)
const buildingError = ref(false)
const cityView = ref(false)
const showDaily = computed(() => is3D.value && props.layers.daily)
const offlineBase = computed(() => props.layers.daily || props.layers.localOnly)
const allowDetails = computed(() => is3D.value && !offlineBase.value)
const dailyState = ref('')
const base = computed(() => !is3D.value ? (streetError.value ? '路网分块读取失败 · 可刷新重试' : '普通地图 · 道路与水系') :
  showDaily.value ? dailyState.value : !hdActive.value ? '本地卫星底图 · 2025' :
  detailMissing.value ? '部分高清影像未载入' : '卫星底图 · ArcGIS 细节')
const missing = new Map()
const exaggeration = ref(1)
const center = { lng: 116.6, lat: 39.4 }
const dem = {
  type: 'raster-dem', encoding: 'terrarium', tileSize: 256, maxzoom: 14,
  bounds: [113, 36, 120, 43],
  tiles: ['jjj-dem://{z}/{x}/{y}'],
  attribution: '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md">Mapzen · USGS · NOAA</a>',
}
const relief = terrainLight()
const clouds = cloudLayer(rim, notify)
const projectColumn = shallowRef(null)
const volume = cloudVolume(rim, notify, project => { projectColumn.value = project })
const flatClose = ref(false)
const volumeClose = ref(false)
const cloudClose = computed(() => props.cloudOverlay?.layer === 'volume' ? volumeClose.value : flatClose.value)
const cities = [
  ['北京',116.4,39.904], ['天津',117.2,39.12], ['石家庄',114.51,38.04],
  ['承德',117.95,40.96], ['张家口',114.88,40.81], ['秦皇岛',119.59,39.94],
  ['唐山',118.18,39.63], ['廊坊',116.68,39.53], ['保定',115.47,38.87],
  ['沧州',116.84,38.30], ['衡水',115.67,37.74], ['邢台',114.5,37.07], ['邯郸',114.49,36.61],
]
let map, timer, observer, terrainErrors = 0, lastView
let atHome = true, overviewZoom = 0, angle = terrainAngle()
let pendingPoint, pendingFocus = false
let focusedId = null
const inspecting = ref(false)
// 以实际视口留出右侧分析栏或手机底部面板。只影响这次取景，不设置全局 padding。
const toolPadding = ref(null)
function measurePadding() {
  const {clientWidth:w,clientHeight:h} = container.value
  compactLegend.value = w <= 610 || h <= 500
  const narrow = w <= 920
  if (narrow && w >= 568 && h <= 500) {
    // 与横屏靠右的分析面板保持一致，范围查询和定位都要避开面板。
    toolPadding.value = { left:16, right:Math.min(340,w-270)+24, top:142, bottom:94 }
    return
  }
  toolPadding.value = {
    left: 32, right: narrow ? 32 : 425,
    top: Math.min(narrow ? 128 : 100, Math.floor(h * 0.24)),
    bottom: Math.min(narrow ? Math.round(h * 0.46) + 64 : 215, Math.floor(h * 0.56)),
  }
}
function toggleInspect() {
  if (props.drawing) return
  if (props.analysis) emit('analysis',false)
  if (!cancelInspect()) inspecting.value = true
}
const directions = ref([])
function cancelInspect() {
  if (!inspecting.value) return false
  inspecting.value = false
  clearTimeout(pendingPoint)
  return true
}
function syncDirections() {
  if (!ready.value) return
  const rays = props.layers.directions ? skyRays(props.spot, props.ms, props.forecast, map.getZoom()) : []
  if (!rays.length && !directions.value.length) return
  directions.value = rays.map(ray => ray.properties)
  map.getSource('sky-directions').setData({ type: 'FeatureCollection', features: rays })
}
function orbitStart() { atHome = false; focusedId = null }
const pins = []
const labels = []
const labelLayout = labelScheduler(showNames)
const cloudVisible = computed(() => props.cloudOverlay?.opacity > 0 && !cloudClose.value)
let cloudPeak
function updatePeak() {
  const peak = cloudVisible.value && props.cloudOverlay.peak
  if (!peak) {
    if (!cloudPeak) return false
    cloudPeak?.remove()
    cloudPeak = null
    return true
  }
  const old = cloudPeak?.getLngLat()
  const moved = !old || old.lng !== peak.point[0] || old.lat !== peak.point[1]
  if (!cloudPeak) {
    const element = document.createElement('div')
    element.className = 'cloud-peak'
    cloudPeak = new Marker({element}).setLngLat(peak.point).addTo(map)
  } else if (moved) cloudPeak.setLngLat(peak.point)
  cloudPeak.getElement().dataset.label = peak.label
  return moved
}
const pointer = ref(null)
const sampleTime = computed(() => {
  const overlay = props.cloudOverlay
  return overlay?.layer === 'volume' && overlay.mix ? clock(overlay.profile.t) : ''
})
const activeProfile = computed(() => props.cloudOverlay?.layer === 'volume' ? props.cloudOverlay.profile : null)
const activeBand = computed(() => props.cloudOverlay?.band)
const column = computed(() => {
  if (!cloudVisible.value || !activeProfile.value || inspecting.value || orbiting.value) return null
  return volumeColumn(activeProfile.value, activeBand.value, pointer.value)
})
const stem = computed(() => column.value?.samples.length && projectColumn.value?.(column.value))
const probe = computed(() => {
  if (column.value) {
    const {lng,lat,samples} = column.value
    const observation = props.cloudOverlay.fusion?.frame
    const top = stem.value?.top
    if (!pointer.value) {
      if (!top || top.x < 0 || top.x > container.value.clientWidth || top.y < 0 ||
          top.y > container.value.clientHeight) return null
      return { x:Math.min(top.x+10,container.value.clientWidth-184),y:Math.max(0,top.y-12),
        reading:(sampleTime.value ? sampleTime.value + ' ' : '') + (observation ? '预报 · ' : '') + '零星含云格点 · ' + samples.at(-1).height + ' 米' }
    }
    const {x,y} = pointer.value
    return { x, y:Math.max(12, y - samples.length * 15),
      reading:(observation ? '预报 ' : '') + (sampleTime.value ? sampleTime.value + ' ' : '') +
        (samples.length ? '含云高度 · 云水与云冰之和' : '所选高度未检出云水或云冰'),
      satellite:observation && clock(observation.t) + ' 卫星 · ' + fyReading(sampleFy(observation,pointer.value.lng,pointer.value.lat)),
      samples:samples.slice().reverse(), location:lng.toFixed(3) + '°E  ' + lat.toFixed(3) + '°N' }
  }
  if (!cloudVisible.value || !pointer.value || inspecting.value || orbiting.value) return null
  const { lng, lat, x, y } = pointer.value
  const overlay = props.cloudOverlay
  let reading
  if (overlay.layer === 'fyMask' || overlay.layer === 'fyTop') {
    const observation = sampleFy(overlay.a, lng, lat)
    if (!observation) return null
    reading = fyReading(observation)
    return { x, y, reading, satellite:clock(overlay.a.t) + ' · 风云四号 B 星最近像元' }
  } else if (overlay.layer === 'ir') {
    const value = sampleInfrared(overlay, lng, lat)
    if (value == null) return null
    reading = '红外强度 ' + value + ' / 255'
  } else {
    const grid = sampleCloud(overlay, lng, lat)
    if (!grid) return null
    reading = (overlay.layer === 'layers' ? heights : [overlay.layer])
      .map(key => bands[key] + ' ' + grid[key] + '%').join(' · ')
  }
  return { x, y, reading, location:lng.toFixed(2) + '°E  ' + lat.toFixed(2) + '°N' }
})
function probeCloud({ point, lngLat }) {
  if (!cloudVisible.value || map.isMoving() || touchOnly) return
  const { lng, lat } = lngLat
  const left = props.cloudOverlay.layer === 'volume' && container.value.clientWidth > 610 ? 275 : 0
  pointer.value = regionAt(lng, lat) ? { lng, lat, x:Math.max(left,Math.min(point.x + 15, container.value.clientWidth - 232)),
    y:point.y < 80 ? point.y + 16 : point.y - 68 } : null
}
function clearProbe() { pointer.value = null }
function updateCityReadings() {
  const overlay = props.cloudOverlay
  const key = cloudVisible.value && !['ir','volume','fyMask','fyTop'].includes(overlay.layer) ? overlay.layer : null
  let resized = false
  // 地名旁标最近的预报格点。叠加的颜色来自三层，地名统一标独立的总云量。
  for (const label of labels) {
    const el = label.getElement()
    const { lng, lat } = label.getLngLat()
    const grid = key ? sampleCloud(overlay, lng, lat) : null
    const value = grid ? grid[key === 'layers' ? 'total' : key] + '%' : undefined
    if (value === el.dataset.cloud) continue
    if (!value || !el.dataset.cloud) resized = true
    if (value) el.dataset.cloud = value
    else delete el.dataset.cloud
  }
  return resized
}
function notify(message) {
  warning.value = message
  clearTimeout(timer)
  timer = setTimeout(() => { warning.value = '' }, 4000)
}
function fit(duration = 450) {
  if (!ready.value) return
  focusedId = null
  atHome = true
  const camera = overviewCamera(map, is3D.value)
  if (is3D.value) overviewZoom = camera.zoom
  map.setMinZoom(Math.max(2, camera.zoom - 0.95))
  if (duration && Math.abs(camera.zoom-map.getZoom()) < 4) map.easeTo({ ...camera, duration })
  else map.jumpTo(camera)
}
// 手机竖屏的详情卡占据下半部，定位时把选中点留在工具与详情之间的空白处。
// 只调整这一次取景，关闭详情后点击定位仍会回到画布中心。
function focusOffset(w, h) {
  const {left,right,top,bottom} = toolPadding.value
  if (props.analysis) return [(left-right)/2,(top-bottom)/2]
  const root = container.value.parentElement
  const detail = root.querySelector('.ui .detail')
  if (w > 610 || w > h || !props.detailOpen) return [0,0]
  // 直达机位链接时详情是异步组件，首帧尚未挂载也要留出卡片高度。
  if (!detail) return [0,Math.round(h*0.29)-h/2]
  const above = root.querySelector('.weather')?.getBoundingClientRect().bottom || 110
  const below = detail.getBoundingClientRect().top
  // 上方还需为名称留出空间。
  return [0, Math.min(0, (above + below - h)/2 + 10)]
}
function focusedView() {
  if (!props.spot || focusedId !== props.spot.id || props.analysis || props.picking) return
  const {clientWidth:w,clientHeight:h} = container.value
  return {center:[props.spot.lng,props.spot.lat],offset:focusOffset(w,h)}
}
function revealCoveredPin() {
  if (!ready.value || !props.detailOpen || !props.spot || props.picking || inspecting.value) return
  const {clientWidth:w,clientHeight:h} = container.value
  if (w > 610 || w > h) return
  const {x,y} = map.project([props.spot.lng,props.spot.lat])
  const detail = container.value.parentElement.querySelector('.ui .detail')
  // 仅在打开卡片后把被遮住的中心机位上移，保留手动平移、缩放和视角。
  if (!detail || Math.abs(x-w/2)>40 || Math.abs(y-h/2)>50 || y+14<detail.getBoundingClientRect().top) return
  const offset = focusOffset(w,h)
  if (offset[1]) {
    atHome = false
    focusedId = props.spot.id
    map.easeTo({center:[props.spot.lng,props.spot.lat],offset,duration:180})
  }
}
watch([() => props.detailOpen, () => props.spot?.id], revealCoveredPin, { flush:'post' })
function focus() {
  if (!props.spot) return
  if (!ready.value) { pendingFocus = true; return }
  pendingFocus = false
  cancelInspect()
  atHome = false
  focusedId = props.spot.id
  const z = map.getZoom()
  const target = map.project([props.spot.lng,props.spot.lat])
  const {clientWidth:w,clientHeight:h} = container.value
  // 跨区域定位直接到达，避免为沿途数百公里的不可见中间帧解码瓦片。
  const near = z>=10 && Math.hypot(target.x-w/2,target.y-h/2) < Math.max(w,h)*1.5
  if (!near) pauseDetails()
  const urban = is3D.value && props.spot.themes?.includes('都市')
  map.easeTo({ center: [props.spot.lng, props.spot.lat], zoom: Math.max(urban ? 14 : 12.5,z),
    offset: focusOffset(w,h),
    pitch: is3D.value ? 60 : 0, duration: near ? 360 : 0 })
}
function zoom(by) {
  atHome = false
  focusedId = null
  map.zoomTo(map.getZoom() + by)
}
defineExpose({ focus, overview: fit, cancelInspect, cloudClose, exaggeration })

function enterPanorama(spot) {
  if (props.drawing || props.picking || props.panoramaOpen || !hasPanorama(spot)) return
  clearTimeout(pendingPoint)
  cancelInspect()
  emit('panorama', spot)
}

// 常规浏览时，空白处单击和双击均不改变已选机位。探查模式选中一次即退出。
function selectPoint(e) {
  clearTimeout(pendingPoint)
  if (props.drawing) return
  if (!props.picking && !inspecting.value) return
  if (e.originalEvent.target.closest('.maplibregl-marker') || e.originalEvent.detail > 1) return
  pendingPoint = setTimeout(() => {
    if (props.picking || inspecting.value) inspectPoint(e)
  }, 260)
}
function inspectPoint(e) {
  const lng = +e.lngLat.lng.toFixed(5)
  const lat = +e.lngLat.lat.toFixed(5)
  const region = regionAt(lng, lat)
  if (!region) return notify('请在京津冀行政边界内选点')
  const height = map.queryTerrainElevation([lng, lat])
  const elevation = height == null ? 0 : Math.round(height / (map.getTerrain()?.exaggeration || 1))
  cancelInspect()
  emit(props.picking ? 'pick' : 'inspect', { lng, lat, region, elevation })
}

// 标记错开后用细线指向原坐标，分析、目标线和保存的坐标均保持原样。
function spreadPins() {
  const dots = placeMarkers(pins.map(({spot,pano}) => {
    const {x,y} = map.project([spot.lng,spot.lat])
    return {x,y,pano,selected:spot.id === props.spot?.id}
  }))
  for (const [i,{marker,el}] of pins.entries()) {
    const {dx,dy} = dots[i]
    const old = marker.getOffset()
    if (old.x !== dx || old.y !== dy) {
      marker.setOffset([dx,dy])
      el.style.setProperty('--leader', Math.hypot(dx,dy) + 'px')
      el.style.setProperty('--angle', Math.atan2(-dy,-dx) + 'rad')
    }
  }
  return dots
}
function showNames() {
  if (!ready.value) return
  // 仅在操作结束时做标签避让，移动中由地图引擎更新标记位置。
  const dots = spreadPins()
  const used = []
  for (const label of labels) {
    const {x,y} = map.project(label.getLngLat())
    const el = label.getElement()
    const measured = !!el.dataset.cloud
    const offsets = measured
      ? [[0,0],[0,-18],[0,18],[0,-28],[0,28],[28,-18],[-28,-18],[28,18],[-28,18],
        [44,0],[-44,0],[44,-26],[-44,-26],[44,26],[-44,26],[0,-44],[0,44],[58,0],[-58,0],
        [58,-28],[-58,-28],[58,28],[-58,28],[0,-58],[0,58]]
      : [[0,16],[0,-17],[0,28],[32,0],[-32,0],[0,-28],
        [36,-18],[-36,-18],[36,18],[-36,18],[48,0],[-48,0],[0,43],[0,-43],[40,32],[-40,-32]]
    const halfWidth = el.textContent.length * 7 + (measured ? 20 : 0)
    const [dx,dy] = offsets.find(([u,v]) =>
      !dots.some((p,i) => Math.abs(p.x-x-u) < halfWidth+(pins[i].pano ? 20 : 10) &&
        Math.abs(p.y-y-v) < (pins[i].pano ? 25 : 15)) &&
      !used.some(p => Math.abs(p.x-x-u) < (measured ? halfWidth+p.halfWidth+4 : 38) &&
        Math.abs(p.y-y-v) < (measured ? 22 : 16))) ?? (measured ? [0,-18] : offsets[0])
    const old = label.getOffset()
    if (dx !== old.x || dy !== old.y) label.setOffset([dx,dy])
    used.push({x:x+dx, y:y+dy, halfWidth})
  }
  for (const [i,{ spot, el }] of pins.entries()) {
    const p = dots[i]
    const close = used.some(q => Math.abs(p.x - q.x) < 99 && Math.abs(p.y - q.y) < 38)
    const hide = spot.id !== props.spot?.id && (close || atHome || map.getZoom() < 7)
    el.classList.toggle('dot-only', hide)
    // 标签没有压住其他按钮时仍可点击名称选点。
    const half = spot.name.length * 7 + 23
    el.classList.toggle('over-pin', dots.some(q => q !== p &&
      Math.abs(p.x-q.x) < half && p.y-q.y > 0 && p.y-q.y < 58))
    if (!hide) used.push(p)
  }
  if (cloudPeak) {
    // 地形旋转后重新避让机位和市名。密集区域只留下定位环，不挡住已有标记。
    const {x,y} = map.project(cloudPeak.getLngLat())
    const offsets = [[0,-25],[0,25],[65,0],[-65,0],[55,-24],[-55,-24],[55,24],[-55,24]]
    const place = offsets.find(([u,v]) => x+u > 55 && x+u < container.value.clientWidth-55 &&
      y+v > 65 && y+v < container.value.clientHeight-40 &&
      !dots.some(p => Math.abs(p.x-x-u) < 64 && Math.abs(p.y-y-v) < 24) &&
      !used.some(p => Math.abs(p.x-x-u) < 92 && Math.abs(p.y-y-v) < 24))
    const el = cloudPeak.getElement()
    el.classList.toggle('with-label', !!place)
    if (place) {
      el.style.setProperty('--dx', place[0] + 'px')
      el.style.setProperty('--dy', place[1] + 'px')
    }
  }
}
function syncSpots() {
  if (!ready.value) return
  clearTimeout(pendingPoint)
  const previous = new Map(pins.map(pin => [pin.spot, pin]))
  pins.length = 0
  const items = props.spot?.temporary ? [props.spot, ...props.spots] : [...props.spots]
  // 独立街景点在城区级别展开，全貌只展示正式机位，避免遮住北京和附近机位。
  if (!props.picking && props.showExtras && closeView.value) items.push(...extraPanoramas)
  for (const spot of items) {
    const pin = previous.get(spot)
    const pano = hasPanorama(spot)
    if (pin && pin.pano === pano && pin.el.querySelector('span').textContent === spot.name) {
      previous.delete(spot)
      pin.el.classList.toggle('selected', spot.id === props.spot?.id)
      const location = pin.marker.getLngLat()
      if (location.lng !== spot.lng || location.lat !== spot.lat) pin.marker.setLngLat([spot.lng,spot.lat])
      pins.push(pin)
      continue
    }
    const el = document.createElement('button')
    el.className = 'marker' + (spot.id === props.spot?.id ? ' selected' : '')
    el.classList.toggle('pano-pin', pano)
    el.title = spot.name + (pano ? ' · 可进入 360° 摄影师视角' : '')
    el.setAttribute('aria-label', '查看' + el.title)
    const label = document.createElement('span')
    label.textContent = spot.name
    const icon = document.createElement('i')
    if (pano) icon.textContent = '360°'
    el.append(icon, label)
    el.onclick = e => {
      e.stopPropagation()
      if (props.drawing) return
      cancelInspect()
      if (props.picking) emit('pick', { lng:spot.lng, lat:spot.lat, elevation:spot.elevation, region:spot.region })
      else if (extraPanoramas.includes(spot)) enterPanorama(spot)
      else emit('select', spot)
    }
    const marker = new Marker({ element: el }).setLngLat([spot.lng,spot.lat]).addTo(map)
    pins.push({ marker, el, spot, pano })
  }
  for (const {marker} of previous.values()) marker.remove()
  syncHits()
  showNames()
}
function syncHits() {
  for (const {spot, el} of pins) el.classList.toggle('spatial-hit', !!props.hits?.has(spot.id))
}
watch(() => props.hits, syncHits)
// 立体云不在城市标签上显示数值，时间轴插值时无需反复投影并重排整张地图的标注。
watch([ready, cloudVisible, () => props.cloudOverlay?.layer === 'volume' ? 'volume' : props.cloudOverlay], ([loaded, visible]) => {
  if (!visible) clearProbe()
  if (!loaded) return
  // 城市数字占用固定宽度，仅在标签增减或峰值移动时重新计算避让。
  const resized = updateCityReadings()
  if (updatePeak() || resized) showNames()
})
watch([ready, () => props.cloudOverlay, is3D], ([loaded, value, terrain]) => {
  if (!loaded) return
  const spatial = value?.layer === 'volume'
  const active = !value ? null : spatial ? (terrain ? volume : null) : clouds
  for (const layer of [clouds, volume]) {
    if (layer !== active && map.getLayer(layer.id)) map.removeLayer(layer.id)
  }
  if (!active) return
  // 剖面必须在地形完成后绘制。平面观测与预报仍写入地形瓦片。
  if (!map.getLayer(active.id)) map.addLayer(active, spatial ? 'aim' : 'zones')
  active.update(value)
})
let buildingLight, reliefLight, brightness, hillshadeDirection, hillshadeIntensity, hillshadeVisible
function blendRelief(z) {
  if (!reliefLight) return
  const {on, sunAz, sunAlt, scale} = reliefLight
  const weight = localTerrain.value ? 1 : Math.round(regionalLight(z)*40)/40
  relief.update(on && weight > 0, sunAz, sunAlt, scale, weight)
}
function syncLight() {
  if (!ready.value) return
  const { sunAz, sunAlt } = sunlight(props.spot ?? center, props.ms, props.forecast)
  const light = is3D.value && props.layers.light
  const intensity = Math.max(0, Math.min(1, (sunAlt + 7) / 20))
  const z = map.getZoom()
  auxiliaryLight.value = light && sunAlt < 0 && (props.layers.shadows || (props.layers.buildings && z >= 12))
  // 概览光照给出连续的山脊明暗，逐步混入近景晕渲，降低高倍缩放时的条纹感。
  const scale = localTerrain.value ? exaggeration.value : reliefScale(0, props.layers.enhance)
  reliefLight = {on:light && props.layers.shadows, sunAz, sunAlt, scale}
  blendRelief(z)
  // 楼体受光相对地理北方向固定，旋转相机不会带动光源。夜间仅作辨形辅助。
  if (is3D.value && z >= 12 && props.layers.buildings) {
    const daylight = light && sunAlt >= 0
    const az = daylight ? Math.round(sunAz) : 239
    const polar = daylight ? 90 - Math.round(sunAlt) : 62
    const key = [az,polar,light,daylight].join('/')
    if (buildingLight !== key) {
      buildingLight = key
      map.setLight({anchor:'map', position:[1, az, polar], intensity:light ? 0.55 : 0.32,
        color:daylight && sunAlt < 15 ? '#ffddb0' : '#ffffff',
        'ambient-color':light ? '#dce8ff' : '#ffffff', 'ambient-intensity':light ? 0.58 : 0.68})
    }
  }
  // 时间轴逐分钟播放，避免反复写入相同样式、使地图重新计算地形瓦片。
  const nextBrightness = light ? 0.90 + intensity * 0.1 : 1
  if (nextBrightness !== brightness) {
    brightness = nextBrightness
    for (const layer of ['image','online-image']) {
      if (map.getLayer(layer)) map.setPaintProperty(layer,'raster-brightness-max', brightness)
    }
  }
  if (map.getLayer('relief')) {
    const hillshade = light && props.layers.shadows && !localTerrain.value
    if (hillshade !== hillshadeVisible) {
      hillshadeVisible = hillshade
      map.setLayoutProperty('relief', 'visibility', hillshade ? 'visible' : 'none')
    }
    if (!hillshade) return
    const direction = sunAlt < 0 ? 239 : Math.round(sunAz) % 360
    if (direction !== hillshadeDirection) {
      hillshadeDirection = direction
      map.setPaintProperty('relief', 'hillshade-illumination-direction', direction)
    }
    if (hillshadeIntensity === intensity) return
    hillshadeIntensity = intensity
    map.setPaintProperty('relief', 'hillshade-exaggeration',
      ['interpolate',['linear'],['zoom'],hillshadeZoom,0,10,0.32 + intensity * 0.05,12,0.34,14,0.28])
  }
}
function syncTerrain(moving = false) {
  if (!is3D.value || !map.getSource('dem')) return
  const z = map.getZoom()
  const scale = reliefScale(z, props.layers.enhance)
  const source = localTerrain.value ? 'overview-dem' : 'dem'
  if (applyTerrainScale(map, source, scale, moving)) exaggeration.value = scale
  volumeClose.value = volumeFade(map) <= 0
  if (moving) blendRelief(z)
}
function addTerrainSources() {
  // 先注册本地影像、地形、坡面，再注册联网高清层。MapLibre 共享请求队列，
  // 若高清层排在前面，慢网下本地高程也会被网络请求堵住。
  // 网格和地形纹理必须按同一默认 LOD 寻找父瓦片，否则远端网格会降为海平面，标记却仍在山顶。
  map.addSource('dem', { ...dem, tileSize:160 })
  // 让晕渲选择较粗一级的父块，避免重复请求比地形网格更细的瓦片。
  map.addSource('shade-dem', { ...dem, tileSize:512, maxzoom:12 })
  map.addLayer({ id: 'relief', type: 'hillshade', source: 'shade-dem', minzoom:hillshadeZoom, layout:{visibility:'none'},
    paint: { 'hillshade-illumination-anchor':'map', 'hillshade-shadow-color':'#04112c',
      'hillshade-highlight-color':'#ffe0a6', 'hillshade-accent-color':'#132639' } }, 'zones')
}
function syncMode(initial = false) {
  if (!ready.value) return
  map.stop()
  pauseDetails()
  syncBase(map, is3D.value, props.layers.buildings)
  const view = { center: map.getCenter(), zoom: map.getZoom() }
  if (is3D.value) {
    if (!map.getLayer('sun-relief')) {
      map.addLayer(relief, 'zones')
      addTerrainEdge(map)
    }
    terrainErrors = 0
    localTerrain.value = false
    map.setMaxPitch(72)
    map.touchZoomRotate.enableRotation()
    map.touchPitch.enable()
    syncTerrain()
  } else {
    if (!initial) angle = terrainAngle(map)
    map.setTerrain(null)
    map.dragRotate.disable()
    map.touchZoomRotate.disableRotation()
    map.touchPitch.disable()
    map.setMaxPitch(0)
  }
  if (map.getLayer(clouds.id)) map.moveLayer(clouds.id, 'zones')
  // 旋转后也可能仍在看整片区域。俯视时须按二维留白重新取景，局部分析保持原位置。
  if (atHome || (!initial && !props.analysis && view.zoom <= overviewZoom+0.03 && !is3D.value)) fit(initial ? 0 : 340)
  else map.easeTo({ ...view, ...focusedView(), ...(is3D.value ? angle : { pitch: 0, bearing: 0 }), duration: 340 })
  syncLight()
}
watch(is3D, () => syncMode())
watch(() => props.layers.buildings, v => {
  if (!ready.value) return
  syncBuildings(map,is3D.value,v)
  syncLight()
})
watch(() => props.layers.enhance, () => { if (ready.value) { syncTerrain(); syncLight() } })
// 同时跟踪对象和坐标，确保编辑机位后标记、光照和各条视线一起更新。
const selectedPosition = () => [props.spot, props.spot?.lng, props.spot?.lat]
watch(() => [props.ms, props.forecast, props.layers.light, props.layers.shadows, ...selectedPosition()], syncLight)
watch(() => [props.picking, props.showExtras, closeView.value, props.spots, ...selectedPosition(), hasPanorama(props.spot),
  ...props.spots.flatMap(s => [s.lng, s.lat, s.name, hasPanorama(s)])], syncSpots)
watch(() => [props.picking, props.panoramaOpen], () => { cancelInspect(); clearTimeout(pendingPoint) })
watch(() => [props.layers.directions, props.ms, props.forecast, ...selectedPosition()], syncDirections)
watch(() => [props.sector, ...selectedPosition()], () => {
  if (ready.value) syncSector(map, props.spot, props.sector)
})
watch(() => [props.layers.borders, props.layers.sight, props.layers.zones, props.layers.nightlights,
  ...selectedPosition(), props.sightSpot?.target_peak?.lng, props.sightSpot?.target_peak?.lat,
  props.sightSpot?.target_peak?.approximate, props.sightSpot?.target_peak?.status, props.sightSpot?.target_peak?.reference], () => {
  if (ready.value) syncRegionalLayers(map, props.layers, props.sightSpot)
})
watch([ready, () => props.online, () => props.layers.zones], async ([loaded, online, show], _, cleanup) => {
  zoneStats.value = []
  zoneError.value = ''
  if (!loaded || !show || !online) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const rows = await refreshZones(map, controller.signal)
    if (controller.signal.aborted) return
    zoneStats.value = rows
    if (rows.length) return
  } catch {
    if (controller.signal.aborted) return
  }
  zoneError.value = '分区夜光暂不可用，重新开启图层可重试'
})
watch([ready, () => props.layers.nightlights, () => props.online], async ([loaded, show, online], _, cleanup) => {
  if (!loaded || !show || nightInfo.value) return
  if (!online) {
    nightError.value = '等待机位库连接后读取卫星夜光'
    return
  }
  const controller = new AbortController()
  cleanup(() => controller.abort())
  nightError.value = ''
  try {
    const info = await addNightlights(map, controller.signal)
    if (!controller.signal.aborted) nightInfo.value = info
  } catch {
    if (!controller.signal.aborted) nightError.value = '卫星夜光暂不可用，关闭图层后重新开启可重试'
  }
})

watch([ready, showDaily], async ([loaded, show], _, cleanup) => {
  if (!loaded) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  dailyState.value = show ? '正在读取单日影像' : ''
  try {
    await syncDaily(map, show, controller.signal)
    if (show && !controller.signal.aborted) dailyState.value = daily.satellite + ' 真彩色 · ' + daily.day
  } catch {
    if (!controller.signal.aborted) dailyState.value = '单日影像加载失败，显示 2025 底图'
  }
})

function addSatellite() {
  const common = { type:'raster', tileSize:256, bounds:[113.4,36,119.95,42.7] }
  map.addSource('local-image', {
    ...common, maxzoom:12, tiles:['jjj://local/{z}/{x}/{y}'],
    attribution:eoxCredit,
  })
  map.addLayer({id:'image',type:'raster',source:'local-image',layout:{visibility:'none'},paint:{'raster-fade-duration':0}})
  initRegionalLayers(map)
  addTerrainSources()
  map.addSource('satellite', {
    ...common, maxzoom:18, tiles:['jjj://arcgis/{z}/{x}/{y}'], attribution:'Esri World Imagery',
  })
  map.setSourceTileLodParams(4,1.45,'satellite')
  map.addLayer({id:'online-image',type:'raster',source:'satellite',minzoom:detailZoom,
    layout:{visibility:'none'},paint:{'raster-opacity':detailOpacity,'raster-fade-duration':300}},'relief')
}

// 连续缩放期间只调度本地底图和地形。拖动同一比例尺时保留已经清晰的图块。
// 首个本地帧稳定后加载高清；个别地形块迟迟未就绪也不能卡住整个视图。
function pauseDetails() {
  clearTimeout(hdTimer)
  hdRequests.resume()
  if (!ready.value || !hdActive.value) return
  hdActive.value = false
  detailMissing.value = false
  map.setLayoutProperty('online-image','visibility','none')
}
function resumeDetails() {
  if (!ready.value || !allowDetails.value || hdActive.value || map.getZoom() <= detailZoom || map.isMoving()) return false
  clearTimeout(hdTimer)
  hdActive.value = true
  busy.value = true
  map.setLayoutProperty('online-image','visibility','visible')
  return true
}
// 模式切换仍由 syncMode 等待本地帧稳定后再放行高清请求。
watch(offlineBase, local => {
  if (local) pauseDetails()
  else resumeDetails()
})
function missingInView() {
  if (!ready.value || !allowDetails.value || !missing.size || !hdActive.value) return []
  // 用与影像源相同的细节级别判断可见块，避免不同缩放级别的旧错误一直触发重试。
  const { tileSize, minzoom, maxzoom, roundZoom, calculateTileZoom } = map.getSource('satellite')
  return map.coveringTiles({tileSize, minzoom, maxzoom, roundZoom, calculateTileZoom, terrain:map.terrain})
    .map(({canonical:{z,x,y}}) => missing.get([z,x,y].join('/'))).filter(Boolean)
}
function tileResult({detail}) {
  const key = [detail.z,detail.x,detail.y].join('/')
  if (detail.ok) missing.delete(key)
  else {
    if (missing.size>=1024 && !missing.has(key)) missing.delete(missing.keys().next().value)
    missing.set(key,detail)
  }
  if (!detail.ok && hdActive.value) detailMissing.value = true
}
let retryOnIdle = false
function retryImages() {
  retrySatellite()
  if (!ready.value || !allowDetails.value || !missing.size) return
  if (busy.value || map.isMoving()) { retryOnIdle = true; return }
  const visible = missingInView()
  if (visible.length) {
    busy.value = true
    map.refreshTiles('satellite',visible)
  }
}

function loadError(event) {
  if (event.error?.name === 'AbortError' || event.tile?.aborted || /abort|cancel/i.test(event.error?.message)) return
  if (is3D.value && event.sourceId === (localTerrain.value ? 'overview-dem' : 'dem') && ++terrainErrors === 4) {
    if (localTerrain.value) {
      notify('地形加载失败，已返回二维地图')
      is3D.value = false
      return
    }
    // 大屏全景也可能请求更高层级。在线瓦片失败时复用本地网格，保留相机位置和朝向。
    terrainErrors = 0
    localTerrain.value = true
    if (!map.getSource('overview-dem')) {
      map.addSource('overview-dem', { ...dem, tileSize:160, maxzoom:grid.zoom })
    }
    syncTerrain()
    syncLight()
  } else if (event.sourceId === 'streets') {
    streetError.value = true
  } else if (event.sourceId === 'buildings') {
    buildingError.value = true
  } else if (event.sourceId === 'local-image' && is3D.value) {
    notify('本地卫星底图读取失败，保留行政区轮廓')
  } else if (!event.sourceId) console.warn('地图资源', event.error)
}

onMounted(() => {
  try {
    map = new MapLibreMap({
      container: container.value, center: [center.lng,center.lat], zoom: 6, maxZoom: 18,
      renderWorldCopies: false, maxPitch: 0, dragRotate: false, touchPitch: false,
      pixelRatio: Math.min(props.recovery ? 1 : 1.25, devicePixelRatio), fadeDuration: 0,
      maxCanvasSize: props.recovery ? [2048,1536] : [3072,2160],
      maxTileCacheSize:64, maxTileCacheZoomLevels:2, cancelPendingTileRequestsWhileZooming:true,
      transformRequest:hdRequests.transform,
      style: { version: 8, sources: {}, layers: [{id:'ground', type:'background', paint:{'background-color':'#081321'}}] },
      attributionControl: { compact: true },
    })
  } catch (e) {
    warning.value = '地图需要浏览器开启 WebGL 2 硬件加速'
    console.error(e)
    return
  }
  map.on('error', loadError)
  // MapLibre 还原样式时不会恢复自定义地形裁剪、光照和侧面缓冲区。
  // 仅重建地图子组件，保留原规划、机位和所有本页导入的素材。
  map.on('webglcontextlost', () => {
    emit('analysis', false)
    interrupted.value = true
    ready.value = false
    labelLayout.cancel()
    clearTimeout(hdTimer)
    hdRequests.resume()
    clearTimeout(pendingPoint)
    observer?.disconnect()
  })
  map.on('webglcontextrestored', () => emit('recreate',lastView))
  imageryEvents.addEventListener('tile',tileResult)
  window.addEventListener('online',retryImages)
  map.on('load', () => {
    measurePadding()
    ready.value = true
    map.setVerticalFieldOfView(29)
    map.touchZoomRotate.disableRotation()
    map.keyboard.disableRotation()
    addSatellite()
    addVectorMaps(map)
    syncRegionalLayers(map, props.layers, props.sightSpot)
    if (props.sector) syncSector(map, props.spot, props.sector)
    for (const [name,lng,lat] of cities) {
      const el = document.createElement('span')
      el.textContent = name
      el.className = 'city-label'
      labels.push(new Marker({ element:el, offset:[0,16] }).setLngLat([lng,lat]).addTo(map))
    }
    syncMode(true)
    syncSpots()
    map.addControl(new ScaleControl({maxWidth:95}), 'bottom-left')
    map.on('click', selectPoint)
    map.on('mousemove', probeCloud)
    map.on('mouseout', clearProbe)
    map.on('movestart', e => {
      labelLayout.cancel()
      clearProbe()
      clearTimeout(pendingPoint)
      if (e.originalEvent || e.spatial) { atHome = false; focusedId = null }
    })
    map.on('zoomstart', () => {
      clearTimeout(hdTimer)
      if (hdActive.value) hdRequests.pause()
    })
    map.on('zoom', () => {
      syncTerrain(true)
      if (props.cloudOverlay && props.cloudOverlay.layer !== 'volume') clouds.zoom(map.getZoom())
    })
    map.on('zoomend', () => {
      hdRequests.resume()
      syncTerrain(); syncLight(); syncDirections()
    })
    function remember() {
      closeView.value = map.getZoom() >= 8
      flatClose.value = map.getZoom() >= cloudZoomLimit
      volumeClose.value = volumeFade(map) <= 0
      cityView.value = map.getZoom() >= 12
      if (map.getZoom() <= detailZoom) pauseDetails()
      else if (allowDetails.value && !hdActive.value) {
        clearTimeout(hdTimer)
        hdTimer = setTimeout(resumeDetails, 350)
      }
      lastView = { center:map.getCenter().toArray(), zoom:map.getZoom(), ...terrainAngle(map), atHome }
    }
    map.on('moveend', event => {
      if (!ready.value) return
      remember()
      labelLayout.moveEnd(event)
      if (event.orbit) return
      const {lng,lat} = map.getCenter()
      const x = Math.min(120, Math.max(113.3, lng)), y = Math.min(42.85, Math.max(35.9, lat))
      if (Math.abs(lng-x) + Math.abs(lat-y) > 0.0001) map.easeTo({center:[x,y],duration:220})
    })
    if (pendingFocus) focus()
    else if (props.recovery && !props.recovery.atHome) {
      atHome = false
      map.jumpTo({ ...props.recovery, ...(!is3D.value && {pitch:0,bearing:0}) })
    }
    syncDirections()
    remember()
    map.on('sourcedataloading', () => { busy.value = true })
    map.on('idle', () => {
      if (!ready.value || resumeDetails()) return
      // 云层插值也触发 idle，此时镜头与底图均未变化。
      if (!busy.value && !retryOnIdle) return
      busy.value = false
      terrainErrors = 0
      detailMissing.value = missingInView().length>0
      if (retryOnIdle) { retryOnIdle = false; retryImages() }
      showNames()
    })
    let lastWidth = container.value.clientWidth, lastHeight = container.value.clientHeight
    observer = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = container.value
      if (!w || !h || (w === lastWidth && h === lastHeight)) return
      lastWidth = w
      lastHeight = h
      measurePadding()
      if (atHome) fit(0)
      else {
        const view = focusedView()
        if (view) map.easeTo({...view,duration:0})
      }
    })
    observer.observe(container.value)
  })
})
onBeforeUnmount(() => {
  ready.value = false
  labelLayout.cancel()
  clearTimeout(hdTimer)
  hdRequests.resume()
  imageryEvents.removeEventListener('tile',tileResult)
  window.removeEventListener('online',retryImages)
  observer?.disconnect()
  clearTimeout(timer)
  clearTimeout(pendingPoint)
})
// 先让插槽内的空间分析组件释放事件、图层和数据源。
onUnmounted(() => map?.remove())
</script>

<template>
  <div ref="container" class="globe region-map" :class="{'street-map':!is3D, picking: picking || inspecting, inspecting, drawing, 'has-hits':hits?.size}"></div>
  <svg v-if="stem" class="cloud-stem" aria-hidden="true">
    <line :x1="stem.base.x" :y1="stem.base.y" :x2="stem.top.x" :y2="stem.top.y" stroke="#fff" stroke-width="1.5" stroke-dasharray="3 2"/>
    <circle :cx="stem.base.x" :cy="stem.base.y" r="4" fill="#071422" stroke="#fff"/>
    <circle v-for="(dot,i) in stem.dots" :key="i" :cx="dot.x" :cy="dot.y" r="3" fill="#62f4ff" stroke="#052438"/>
  </svg>
  <div v-if="probe" class="cloud-probe" :style="{left:probe.x+'px',top:probe.y+'px'}">
    <strong>{{ probe.reading }}</strong>
    <div v-for="sample of probe.samples" :key="sample.height" class="cloud-level">
      <span>{{ sample.height }} 米</span><span>{{ sample.water }} mg/kg</span>
    </div>
    <small v-if="probe.location">{{ probe.location }} · 最近格点</small>
    <small v-if="probe.satellite">{{ probe.satellite }}</small>
  </div>
  <slot v-if="ready && analysis" name="tools" :map="map" :padding="toolPadding" />
  <div v-if="interrupted" class="glass map-recovery" role="alert">
    地图渲染中断，正在等待显卡恢复
    <button @click="is3D = false; emit('recreate',lastView)">切换二维重试</button>
  </div>
  <div v-if="!picking" class="glass mode-switch" aria-label="地图模式">
    <button :aria-pressed="!is3D" :disabled="!ready" @click="is3D = false"><MapIcon />二维地图</button>
    <button :aria-pressed="is3D" :disabled="!ready" @click="is3D = true"><Mountain />三维地形</button>
  </div>
  <div v-if="inspecting" class="glass inspect-tip">
    在京津冀范围内单击探查 <button @click="cancelInspect">取消</button>
  </div>
  <details v-if="layers.nightlights && !picking && !inspecting" class="glass night-key" :open="!compactLegend" aria-label="卫星夜光图例">
    <summary v-show="compactLegend">卫星夜光图例</summary>
    <div class="night-legend" role="status">
    <template v-if="nightInfo">
      <span :title="nightInfo.limitations">VIIRS {{ nightInfo.period }} 中位数 · {{ nightInfo.units }}</span>
      <i :style="{ background: nightScale }" :title="nightInfo.overlay.notes"></i>
      <div><span>0</span><span>2</span><span>15</span><span>100+</span></div>
      <p>{{ nightInfo.period === '2025-12' ? '5–31 日观测 · 1–4 日缺档' : '色带为概览，读数按原始像元' }}</p>
      <a href="https://registry.opendata.aws/wb-light-every-night/" target="_blank" rel="noopener noreferrer"
        :title="nightInfo.attribution">World Bank · NOAA · 密歇根大学</a>
    </template>
    <span v-else>{{ nightError || '正在读取卫星夜光…' }}</span>
    </div>
  </details>
  <template v-if="layers.zones && !picking && !inspecting">
    <details v-if="zoneStats.length" class="glass night-key zone-stats">
      <summary>分区夜光 · {{ zoneStats[0].observation.period }}</summary>
      <p>示意范围内的像元中位数 · {{ zoneStats[0].observation.units }}</p>
      <div v-for="z in zoneStats" :key="z.id">
        <span>{{ z.name }}</span>
        <b>{{ z.observation.median?.toFixed(2) ?? '缺测' }}</b>
        <span :title="z.observation.usable + ' / ' + z.observation.cells + ' 个像元'">{{ Number((100*z.observation.usable/z.observation.cells).toFixed(2)) }}%</span>
      </div>
      <p>右列为至少 3 夜有效的像元占比。<br><template v-if="zoneStats[0].observation.period === '2025-12'">12 月 5–31 日 · </template>VIIRS 观测不能换算暗夜等级。</p>
      <a href="https://registry.opendata.aws/wb-light-every-night/" target="_blank" rel="noreferrer">World Bank · NOAA · 密歇根大学</a>
    </details>
    <span v-else class="glass night-key" role="status">{{ !online ? '仅显示示意区，等待机位库连接' : zoneError || '正在读取分区夜光…' }}</span>
  </template>
  <div class="map-status" role="status">
    {{ warning || [cloudOverlay && cloudClose && '云图仅供区域判断 · 缩小地图查看', base, is3D && localTerrain && '本地概览地形', is3D && '高程 ×' + exaggeration, auxiliaryLight && '夜间辅助光',
      cityView && (is3D ? layers.buildings : true) && (buildingError ? '建筑分块未载入' : is3D && '部分建筑按层数估高'), is3D && !picking && (touchOnly ? '双指旋转和俯仰' : orbiting ? '左键横拖旋转 · 竖拖俯仰 · Esc 退出' : 'Alt + 左键旋转'), busy && '加载中',
      sector && '镜头水平视角 ' + sector.fov.toFixed(2) + '°',
      layers.zones && '红色城市亮区，橙色过渡区，蓝色暗夜区',
      layers.sight && !sightReason(sightSpot) && '目标方向 → ' + (sightSpot.target_peak.name || sightSpot.target || '地标')].filter(Boolean).join(' · ') }}
  </div>
  <div v-if="directions.length && !picking && !inspecting && !analysis" class="glass ray-key" aria-label="日月方位图例">
    <span v-for="line in directions" :key="line.label" :style="{ color: line.color }"
      :title="line.below ? '位于地平线下' : '方位角自正北顺时针计算'">
      <i :class="{ below: line.below }"></i>{{ line.label }} {{ Math.round(line.az) % 360 }}°
    </span>
    <small v-if="directions.some(d => d.below)">虚线在地平线下</small>
  </div>
  <div class="glass map-tools" v-if="ready">
    <button v-if="!picking" title="周边检索、圈选、测量与统计导出" aria-label="空间分析" class="spatial-tool"
      :aria-pressed="analysis" @click="emit('analysis',!analysis)"><Ruler /><span>空间分析</span></button>
    <button v-if="!picking" title="地图探查" aria-label="地图探查" class="inspect-tool" :disabled="drawing"
      :aria-pressed="inspecting" @click="toggleInspect">
      <ScanSearch />探查
    </button>
    <button class="tool-named" title="回到京津冀全貌" aria-label="京津冀全貌" @click="fit()"><MapPinned /><span>全貌</span></button>
    <button class="tool-named" :title="spot ? '回到选中机位' : '先选择一个机位'" aria-label="定位当前机位" :disabled="!spot" @click="focus"><Crosshair /><span>定位</span></button>
    <button title="放大" aria-label="放大" @click="zoom(1)"><Plus /></button>
    <button title="缩小" aria-label="缩小" @click="zoom(-1)"><Minus /></button>
    <OrbitControl v-if="is3D && !picking && !touchOnly && !panoramaOpen" :map="map" :disabled="drawing" @start="orbitStart" @change="orbiting = $event" />
    <button v-if="!picking && !panoramaOpen && !analysis && hasPanorama(spot)" class="pano-tool"
      title="进入 360° 摄影师视角" @click="enterPanorama(spot)"><Camera />摄影师视角</button>
  </div>
  <button v-if="ready && allowDetails && !picking && closeView && detailMissing" class="glass retry-images"
    :disabled="busy" @click="retryImages">重试高清影像</button>
</template>

<style>
.map-recovery { position:absolute; top:45%; left:50%; transform:translate(-50%,-50%); padding:16px; border-radius:14px; z-index:5 }
.map-recovery button,.retry-images { color:var(--gold); padding:8px }
.retry-images { position:absolute; left:var(--gap); bottom:calc(var(--bottom) + 44px); border-radius:8px; font-size:12px }
.map-tools button.tool-named { display:flex; justify-content:center; align-items:center; gap:5px; width:68px; font-size:12px }
@media(max-width:1220px) {
  .map-tools button.tool-named { width:38px }
  .map-tools .tool-named span { display:none }
}
.map-tools button.inspect-tool { display:flex; align-items:center; justify-content:center; width:70px; gap:5px; font-size:12px }
.map-tools .inspect-tool[aria-pressed=true],.inspect-tip button { color:var(--gold) }
.inspect-tip { position:absolute; left:50%; top:var(--top); transform:translateX(-50%); border-radius:12px; padding:9px 14px; font-size:13px; z-index:4; white-space:nowrap }
.night-key { position:absolute; top:var(--top); left:calc(var(--gap) + 260px); border-radius:10px; padding:7px 11px; font-size:11px; width:max-content; max-width:260px }
.night-key i { display:block; margin:5px 0 2px; height:6px; border-radius:3px }
.night-legend div { display:grid; grid-template-columns:24% 36% auto max-content }
.night-key summary { cursor:pointer }
.night-key:not(.zone-stats) > summary { list-style-position:inside }
.night-key a { color:var(--muted) }
.zone-stats { max-height:38vh; overflow:auto; pointer-events:auto }
.zone-stats div { display:grid; grid-template-columns:1fr 44px 48px; line-height:1.85; font-variant-numeric:tabular-nums }
.zone-stats b,.zone-stats div span:last-child { text-align:right }
.zone-stats p { color:var(--muted); margin:5px 0 }
@media(max-width:920px) { .night-key { top:auto; left:var(--gap); bottom:calc(var(--bottom) + 50px) } }
.ray-key { position:absolute; left:50%; bottom:calc(var(--bottom) + 4px); transform:translateX(-50%); padding:8px 12px; border-radius:10px; font-size:12px; display:flex; gap:10px; align-items:center; pointer-events:none; white-space:nowrap }
.ray-key span { display:flex; align-items:center; gap:4px }
.ray-key i { width:14px; border-top:2px solid }
.ray-key i.below { border-top-style:dashed }
@media(max-width:1540px) { .ray-key { bottom:calc(var(--bottom) + 48px); flex-wrap:wrap; justify-content:center; max-width:45vw } }
@media(max-width:920px) { .ray-key { display:none } }
@media(max-width:470px) { .map-tools button.inspect-tool { width:40px; font-size:0; gap:0 } }
.region-map { background:#081321 }
.mode-switch { position:absolute; top:var(--gap); left:50%; transform:translateX(-50%); border-radius:12px; display:flex; padding:4px; z-index:2 }
.mode-switch button { display:flex; align-items:center; gap:7px; border-radius:8px; padding:6px 13px; white-space:nowrap }
.mode-switch [aria-pressed=true] { color:#15191e; background:var(--gold) }
.mode-switch button:not(:disabled):hover { color:var(--blue) }
.mode-switch button[aria-pressed=true]:hover { color:#15191e }
.region-map .marker { position:absolute; margin:0 }
.region-map .marker span { bottom:27px }
.region-map .marker.over-pin span { pointer-events:none }
.region-map .marker i { position:relative; width:10px; height:10px; border:1.5px solid white; box-shadow:0 1px 5px #000,0 0 0 3px #2487aa45 }
.region-map .marker.selected i { width:15px; height:15px; box-shadow:0 0 0 5px #ffb54182 }
.region-map .marker.pano-pin i {
  display:grid; place-items:center; width:24px; height:24px; position:relative;
  font:bold 9px Arial,sans-serif; color:#a0ffe6; background:#082c32; border:2px solid #6aebc7;
  box-shadow:0 1px 5px #000,0 0 0 2px #14282d9e
}
.region-map .marker::before {
  content:''; position:absolute; top:50%; left:50%; width:var(--leader,0); height:1px; background:var(--blue);
  box-shadow:0 0 2px #000; transform-origin:left; transform:rotate(var(--angle,0rad)); pointer-events:none
}
.region-map .marker.pano-pin:is(.selected,:hover,:focus-visible) i { background:var(--gold); color:#111e24; border-color:#fff5cc }
.region-map .marker.pano-pin::before { background:#95f7d8 }
.map-tools .pano-tool { display:flex; align-items:center; justify-content:center; gap:5px; width:108px; font-size:13px; color:#a0ffe6 }
.region-map .city-label { color:white; text-shadow:0 1px 3px #000,0 0 4px #000,0 0 8px #000; font-weight:bold; font-size:13px; pointer-events:none }
.region-map.street-map::after { content:""; position:absolute; inset:0 auto auto 0; width:min(390px,100%); height:124px;
  background:radial-gradient(ellipse 100% 100% at 8% 0%,#081321ed 0%,#081321bb 50%,transparent 100%); pointer-events:none }
.street-map .city-label { color:#172e45; text-shadow:0 0 2px #fff,0 0 3px #fff,1px 1px 2px #fff,-1px -1px 2px #fff }
.region-map .city-label[data-cloud] { white-space:nowrap; color:#fff; text-shadow:none; background:#071422dc;
  font-size:12px; line-height:20px; padding:0 5px; border-radius:5px; box-shadow:0 1px 3px #0004 }
.region-map .city-label[data-cloud]::after { content:attr(data-cloud); margin-left:4px; color:#a1f6ff; font-variant-numeric:tabular-nums }
.region-map .cloud-peak { width:16px; height:16px; border:2px solid #fff; border-radius:50%;
  box-shadow:0 0 0 2px #08182a99, inset 0 0 0 1px #08182a99; pointer-events:none }
.cloud-peak.with-label::after { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%) translate(var(--dx),var(--dy));
  content:attr(data-label); color:white; font-weight:600; font-size:12px; line-height:20px; border-radius:5px;
  background:#071321ee; border:1px solid #c4efff88; padding:0 6px; white-space:nowrap }
.cloud-probe { position:fixed; z-index:3; pointer-events:none; color:#fff; background:#081628f2; padding:7px 10px;
  border:1px solid #a4ebff66; border-radius:8px; font-size:12px; white-space:nowrap; font-variant-numeric:tabular-nums }
.cloud-probe small { display:block; color:#b1c9df; margin-top:2px }
.cloud-stem { position:fixed; inset:0; width:100%; height:100%; z-index:1; pointer-events:none; filter:drop-shadow(0 1px 1px #001123) }
.cloud-level { display:flex; justify-content:space-between; color:#a1f6ff; line-height:16px }
.street-map .marker:not(.pano-pin,.selected) i { background:#1486bc; box-shadow:0 0 0 1px #004f7c80,0 1px 3px #24415c66 }
.region-map .maplibregl-ctrl-scale { background:#111d29ba; color:white; border-color:white }
.region-map .maplibregl-ctrl-attrib { max-width:min(60vw,790px); margin:0 6px 3px 0; font-size:10px; line-height:12px; color:#d1dee9; background:#071421db }
.region-map .maplibregl-ctrl-attrib .maplibregl-ctrl-attrib-button { filter:invert(1) }
.region-map .maplibregl-ctrl-attrib a { color:inherit }
.region-map ~ .map-status { left:112px; right:auto; bottom:4px; max-width:calc(100vw - 920px) }
/* 笔记本宽度下，影像年份和分区说明会把底部状态挤到时间轴背后。 */
@media(max-width:1540px) {
  .region-map ~ .map-status {
    left:var(--gap); bottom:auto; top:calc(100dvh - var(--bottom) + 4px);
    max-width:calc(100vw - 2 * var(--gap)); line-height:13px
  }
}
@media(min-width:921px) and (max-width:1220px) {
  main:has(.detail) .ray-key {
    left:calc(50% - 45px); max-width:calc(100vw - 600px)
  }
}
@media(max-width:365px) {
  .map-tools:has(.pano-tool) button:not(.orbit,.pano-tool) { width:31px }
  .map-tools .pano-tool { width:74px; font-size:12px }
  .map-tools .pano-tool svg { display:none }
}
@media(max-width:920px) {
  .inspect-tip { top:calc(var(--top) + 47px) }
  .mode-switch { top:var(--top); right:var(--gap); left:auto; transform:none }
  .mode-switch button { font-size:12px; padding:5px 7px }
  .mode-switch svg { display:none }
  .ui .reopen,.ui .detail { top:calc(var(--top) + var(--detail-offset,48px)) }
  .ui .detail { max-height:calc(100dvh - var(--top) - var(--detail-offset,48px) - var(--bottom) - var(--tool-clearance,48px)) }
  .region-map ~ .map-status { font-size:10px; line-height:12px }
}
@media(max-width:610px), (max-height:500px) {
  /* 图例和天气各占一侧。只有打开的图例才覆盖下方地图，收起后让出机位中心。 */
  .night-key {
    top:calc(var(--top) + 47px); right:var(--gap); left:auto; bottom:auto;
    padding:8px 9px; max-height:38dvh; overflow:auto; border-radius:12px; z-index:1
  }
  .night-key:not([open]) { max-width:calc(100vw - 200px) }
  .night-key[open] { width:254px; z-index:3 }
  .night-key[open] summary { margin-bottom:6px }
  main:has(.filter-body,.weather.expanded,.compare) .night-key { display:none }
  .inspect-tip ~ .ui :is(.detail,.reopen,.weather) { visibility:hidden }
  .region-map.inspecting .marker { pointer-events:none }
}
@media(max-width:610px) and (orientation:portrait) {
  .ui .detail {
    top:auto; bottom:calc(var(--bottom) + var(--tool-clearance,48px));
    max-height:min(33dvh,100dvh - var(--top) - var(--bottom) - var(--tool-clearance,48px) - 151px);
    width:calc(100% - 2 * var(--gap))
  }
  .ui .reopen { top:calc(var(--top) + 100px) }
  main:has(.filter-body) .mode-switch { visibility:hidden }
}
@media(max-width:410px) {
  .mode-switch button { padding-inline:5px }
  .night-key:not([open]) summary { white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
}
@media (orientation:landscape) and (max-height:500px) {
  .mode-switch { top:var(--top); left:188px; right:auto; transform:none }
  .analyzing .mode-switch { top:calc(var(--top) + 43px); left:var(--gap) }
  .mode-switch button { font-size:12px; padding:5px 7px }
  .mode-switch svg,.map-tools .pano-tool svg,.ray-key { display:none }
  main:has(.filter-body,.weather.expanded) .mode-switch { visibility:hidden }
  .ui .reopen,.ui .detail { top:var(--top); max-height:calc(100dvh - var(--top) - var(--bottom)) }
  .ui .detail { width:min(300px,100vw - 332px); padding:10px }
  .map-tools button.tool-named { width:34px }
  .map-tools button.inspect-tool,.glass.map-tools button.orbit { width:34px; font-size:0; gap:0 }
  .map-tools .pano-tool { width:68px; font-size:12px }
  .retry-images,.night-key { left:188px; top:calc(var(--top) + 43px); bottom:auto; right:auto }
  main:has(.night-key,.weather.expanded,.filter-body,.inspect-tip) .retry-images { visibility:hidden }
  .inspect-tip { top:calc(var(--top) + 43px) }
}
</style>
