<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { MapLibreMap, Marker, ScaleControl, setWorkerUrl } from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import 'maplibre-gl/dist/maplibre-gl.css'
import { ScanSearch, Camera, Crosshair, MapPinned, Minus, Plus, Map as MapIcon, Mountain } from '@lucide/vue'
import { addNightlights, initRegionalLayers, syncRegionalLayers, syncSector, regionAt, sightReason } from '../regionalLayers.js'
import { extraPanoramas, hasPanorama } from '../preview/panoramas.js'
import { imageryEvents, retrySatellite } from '../clippedTiles.js'
import daily from '../preview/daily.json'
import { skyRays } from '../directions.js'
import { sunlight } from '../solar.js'
import { overviewCamera, reliefScale } from '../terrainView.js'
import { grid } from '../terrainGrid.js'
import { addTerrainEdge } from '../terrainEdge.js'
import { terrainLight } from '../terrainLight.js'
import OrbitControl from './OrbitControl.vue'

setWorkerUrl(workerUrl)
const props = defineProps({
  spot: Object, spots: Array, ms: Number, layers: Object, picking: Boolean, panoramaOpen: Boolean, forecast: Object,
  sightSpot: Object, sector: Object, recovery: Object, showExtras: Boolean,
})
const emit = defineEmits(['select', 'inspect', 'pick', 'panorama', 'recreate'])
const container = ref(null)
const is3D = defineModel('is3D', { default: true })
const ready = ref(false)
const nightInfo = ref(null)
const zoneStats = ref([])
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
let hdTimer
const dailyState = ref('')
const offlineBase = computed(() => props.layers.localOnly || props.layers.daily)
const base = computed(() => props.layers.daily ? dailyState.value : !closeView.value ? '本地卫星底图 · 2025' :
  !hdActive.value ? '本地卫星底图 · 2025' : detailMissing.value ? '部分高清影像未载入' : '卫星底图 · ArcGIS 细节')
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
const cities = [
  ['北京',116.4,39.904], ['天津',117.2,39.12], ['石家庄',114.51,38.04],
  ['承德',117.95,40.96], ['张家口',114.88,40.81], ['秦皇岛',119.59,39.94],
  ['唐山',118.18,39.63], ['廊坊',116.68,39.53], ['保定',115.47,38.87],
  ['沧州',116.84,38.30], ['衡水',115.67,37.74], ['邢台',114.5,37.07], ['邯郸',114.49,36.61],
]
let map, timer, observer, terrainErrors = 0, lastView
let atHome = true, overviewZoom = 0, angle = { bearing: 0, pitch: 46 }
let pendingPoint, pendingFocus = false
const inspecting = ref(false)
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
function orbitStart() { atHome = false }
const pins = []
const labels = []
function notify(message) {
  warning.value = message
  clearTimeout(timer)
  timer = setTimeout(() => { warning.value = '' }, 4000)
}
function fit(duration = 450) {
  if (!ready.value) return
  atHome = true
  const camera = overviewCamera(map, is3D.value)
  if (is3D.value) overviewZoom = camera.zoom
  map.setMinZoom(Math.max(2, camera.zoom - 0.95))
  if (duration && Math.abs(camera.zoom-map.getZoom()) < 4) map.easeTo({ ...camera, duration })
  else map.jumpTo(camera)
}
function focus() {
  if (!props.spot) return
  if (!ready.value) { pendingFocus = true; return }
  pendingFocus = false
  cancelInspect()
  atHome = false
  const z = map.getZoom()
  const target = map.project([props.spot.lng,props.spot.lat])
  const {clientWidth:w,clientHeight:h} = container.value
  // 跨区域定位直接到达，避免为沿途数百公里的不可见中间帧解码瓦片。
  const near = z>=10 && Math.hypot(target.x-w/2,target.y-h/2) < Math.max(w,h)*1.5
  if (!near) pauseDetails()
  map.easeTo({ center: [props.spot.lng, props.spot.lat], zoom: Math.max(12.5,z),
    pitch: is3D.value ? 60 : 0, duration: near ? 360 : 0 })
}
function zoom(by) {
  atHome = false
  map.zoomTo(map.getZoom() + by)
}
defineExpose({ focus, overview: fit, cancelInspect })

function enterPanorama(spot) {
  if (props.picking || props.panoramaOpen || !hasPanorama(spot)) return
  clearTimeout(pendingPoint)
  cancelInspect()
  emit('panorama', spot)
}

// 常规浏览时，空白处单击和双击均不改变已选机位。探查模式选中一次即退出。
function selectPoint(e) {
  clearTimeout(pendingPoint)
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

// 北京城区几个机位在全貌下几乎重叠。只挪开全景徽标，用细线指回真实坐标。
function spreadPanoramas(dots) {
  const occupied = dots.filter((_, i) => !pins[i].pano)
  const offsets = [[0,0],[-30,0],[30,0],[0,30],[0,-30],[-24,24],[24,24],[-24,-24],[24,-24],
    [-44,0],[44,0],[0,44],[0,-44],[-36,36],[36,36],[-36,-36],[36,-36]]
  for (const [i, { pano, marker, el }] of pins.entries()) {
    if (!pano) continue
    const { x, y } = dots[i]
    const [dx, dy] = offsets.find(([u,v]) =>
      occupied.every(p => Math.hypot(x+u-p.x, y+v-p.y) >= 27)) ?? offsets[0]
    const old = marker.getOffset()
    if (old.x !== dx || old.y !== dy) {
      marker.setOffset([dx,dy])
      el.style.setProperty('--leader', Math.hypot(dx,dy) + 'px')
      el.style.setProperty('--angle', Math.atan2(-dy,-dx) + 'rad')
    }
    dots[i] = { x:x+dx, y:y+dy }
    occupied.push(dots[i])
  }
}
function showNames() {
  if (!ready.value) return
  // 仅在操作结束时做标签避让，移动中由地图引擎更新标记位置。
  const dots = pins.map(({spot}) => map.project([spot.lng,spot.lat]))
  spreadPanoramas(dots)
  const used = []
  for (const label of labels) {
    const {x,y} = map.project(label.getLngLat())
    const offsets = [[0,16],[0,-17],[0,28],[32,0],[-32,0],[0,-28]]
    const [dx,dy] = offsets.find(([u,v]) =>
      !dots.some(p => Math.abs(p.x-x-u) < 29 && Math.abs(p.y-y-v) < 14) &&
      !used.some(p => Math.abs(p.x-x-u) < 38 && Math.abs(p.y-y-v) < 16)) ?? offsets[0]
    const old = label.getOffset()
    if (dx !== old.x || dy !== old.y) label.setOffset([dx,dy])
    used.push({x:x+dx, y:y+dy})
  }
  for (const [i,{ spot, el }] of pins.entries()) {
    const p = dots[i]
    const close = used.some(q => Math.abs(p.x - q.x) < 99 && Math.abs(p.y - q.y) < 38)
    const hide = spot.id !== props.spot?.id && (close || atHome || map.getZoom() < 7)
    el.classList.toggle('dot-only', hide)
    if (!hide) used.push(p)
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
      cancelInspect()
      if (props.picking) emit('pick', { lng:spot.lng, lat:spot.lat, elevation:spot.elevation, region:spot.region })
      else if (extraPanoramas.includes(spot)) enterPanorama(spot)
      else emit('select', spot)
    }
    const marker = new Marker({ element: el }).setLngLat([spot.lng,spot.lat]).addTo(map)
    pins.push({ marker, el, spot, pano })
  }
  for (const {marker} of previous.values()) marker.remove()
  showNames()
}
function syncLight() {
  if (!ready.value) return
  const { sunAz, sunAlt } = sunlight(props.spot ?? center, props.ms, props.forecast)
  const light = is3D.value && props.layers.light
  const intensity = Math.max(0, Math.min(1, (sunAlt + 7) / 20))
  const regional = localTerrain.value || map.getZoom() < 9.4
  auxiliaryLight.value = light && props.layers.shadows && sunAlt < 0
  relief.update(light && props.layers.shadows && regional, sunAz, sunAlt, exaggeration.value)
  for (const layer of ['image','online-image']) {
    if (map.getLayer(layer)) map.setPaintProperty(layer,'raster-brightness-max', light ? 0.90 + intensity * 0.1 : 1)
  }
  if (map.getLayer('relief')) {
    const hillshade = light && props.layers.shadows && !regional
    map.setLayoutProperty('relief', 'visibility', hillshade ? 'visible' : 'none')
    if (!hillshade) return
    map.setPaintProperty('relief', 'hillshade-illumination-direction', sunAlt < 0 ? 315 : Math.round(sunAz) % 360)
    map.setPaintProperty('relief', 'hillshade-exaggeration',
      ['interpolate',['linear'],['zoom'],7,0.92 + intensity * 0.08,11,0.53,14,0.36])
  }
}
// 只在缩放结束时调整夸张倍数。连续滚轮操作期间不重建地形。
function syncTerrain() {
  if (!is3D.value || !map.getSource('dem')) return
  const z = map.getZoom()
  // 大屏全景可能超过 7.5 级。只改变朝向或切换二维再返回时，保持相同的起伏。
  const overview = atHome || z <= overviewZoom + 0.01
  exaggeration.value = props.layers.enhance ? reliefScale(z, overview) : 1
  const source = localTerrain.value ? 'overview-dem' : 'dem'
  const terrain = map.getTerrain()
  if (terrain?.source !== source || terrain.exaggeration !== exaggeration.value) {
    map.setTerrain({ source, exaggeration: exaggeration.value })
  }
}
function addTerrainSources() {
  // 先注册本地影像、地形、坡面，再注册联网高清层。MapLibre 共享请求队列，
  // 若高清层排在前面，慢网下本地高程也会被网络请求堵住。
  map.addSource('dem', { ...dem, tileSize:192 })
  map.setSourceTileLodParams(4, 1.45, 'dem')
  map.addSource('shade-dem', { ...dem, maxzoom: 12 })
  map.setSourceTileLodParams(4, 1.6, 'shade-dem')
  map.addLayer({ id: 'relief', type: 'hillshade', source: 'shade-dem', layout:{visibility:'none'},
    paint: { 'hillshade-illumination-anchor':'map', 'hillshade-shadow-color':'#04112c',
      'hillshade-highlight-color':'#ffe0a6', 'hillshade-accent-color':'#132639' } }, 'zones')
}
function syncMode(initial = false) {
  if (!ready.value) return
  map.stop()
  const view = { center: map.getCenter(), zoom: map.getZoom() }
  if (is3D.value) {
    terrainErrors = 0
    localTerrain.value = false
    map.setMaxPitch(72)
    map.touchZoomRotate.enableRotation()
    map.touchPitch.enable()
    syncTerrain()
  } else {
    angle = { pitch: map.getPitch() || 46, bearing: map.getBearing() }
    map.setTerrain(null)
    map.dragRotate.disable()
    map.touchZoomRotate.disableRotation()
    map.touchPitch.disable()
    map.setMaxPitch(0)
  }
  if (atHome) fit(initial ? 0 : 340)
  else map.easeTo({ ...view, ...(is3D.value ? angle : { pitch: 0, bearing: 0 }), duration: 340 })
  syncLight()
}
watch(is3D, () => syncMode())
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
  props.sightSpot?.target_peak?.approximate], () => {
  if (ready.value) syncRegionalLayers(map, props.layers, props.sightSpot)
})
watch([ready, () => props.layers.nightlights], async ([loaded, show], _, cleanup) => {
  if (!loaded || !show || nightInfo.value) return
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

watch([ready, () => props.layers.daily], async ([loaded, show], _, cleanup) => {
  if (!loaded) return
  const label = daily.satellite + ' 真彩色 · ' + daily.day
  if (map.getLayer('daily')) {
    map.setLayoutProperty('daily', 'visibility', show ? 'visible' : 'none')
    dailyState.value = label
    return
  }
  if (!show) return
  dailyState.value = '正在读取单日影像'
  const controller = new AbortController()
  cleanup(() => controller.abort())
  let image
  try {
    const response = await fetch(daily.url, {signal:AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])})
    if (!response.ok) throw new Error('影像缺失')
    image = await createImageBitmap(await response.blob())
    if (controller.signal.aborted) return image.close()
    if (image.width !== daily.width || image.height !== daily.height) throw new Error('影像尺寸异常')
    map.addSource('daily', {type:'image', coordinates:daily.coordinates})
    map.getSource('daily').updateImage({ image })
    map.addLayer({id:'daily', type:'raster', source:'daily', paint:{'raster-fade-duration':0}}, 'relief')
    dailyState.value = label
  } catch (err) {
    if (controller.signal.aborted) return
    console.warn('单日影像', err)
    if (map.getLayer('daily')) map.removeLayer('daily')
    if (map.getSource('daily')) map.removeSource('daily')
    image?.close()
    dailyState.value = '单日影像加载失败，显示 2025 底图'
  }
})

function addSatellite() {
  const common = { type:'raster', tileSize:256, bounds:[113.4,36,119.95,42.7] }
  map.addSource('local-image', {
    ...common, maxzoom:12, tiles:['jjj://local/{z}/{x}/{y}'],
    attribution:'<a href="https://cloudless.eox.at/">EOxCloudless</a> by <a href="https://maps.eox.at/">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2025) · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a>',
  })
  map.addLayer({id:'image',type:'raster',source:'local-image',paint:{'raster-fade-duration':0}})
  initRegionalLayers(map, rows => { zoneStats.value = rows })
  addTerrainSources()
  map.addSource('satellite', {
    ...common, maxzoom:18, tiles:['jjj://arcgis/{z}/{x}/{y}'], attribution:'Esri World Imagery',
  })
  map.setSourceTileLodParams(4,1.45,'satellite')
  map.addLayer({id:'online-image',type:'raster',source:'satellite',minzoom:8,
    layout:{visibility:'none'},paint:{'raster-fade-duration':70}},'relief')
}

// 连续缩放期间只调度本地底图和地形。拖动同一比例尺时保留已经清晰的图块。
// 首个本地帧稳定后加载高清；个别地形块迟迟未就绪也不能卡住整个视图。
function pauseDetails() {
  clearTimeout(hdTimer)
  if (!ready.value || !hdActive.value) return
  hdActive.value = false
  map.setLayoutProperty('online-image','visibility','none')
}
function resumeDetails() {
  if (!ready.value || hdActive.value || !closeView.value || offlineBase.value || map.isMoving()) return false
  clearTimeout(hdTimer)
  hdActive.value = true
  busy.value = true
  map.setLayoutProperty('online-image','visibility','visible')
  return true
}
watch(offlineBase, local => {
  if (local) pauseDetails()
  else resumeDetails()
})
function missingInView() {
  if (!ready.value || !missing.size || !closeView.value) return []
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
  if (!detail.ok) detailMissing.value = true
}
let retryOnIdle = false
function retryImages() {
  retrySatellite()
  if (!ready.value || offlineBase.value || !missing.size) return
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
      map.addSource('overview-dem', { ...dem, tileSize:192, maxzoom:grid.zoom })
    }
    syncTerrain()
    syncLight()
  } else if (event.sourceId === 'local-image') {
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
      style: { version: 8, sources: {}, layers: [{id:'ground', type:'background', paint:{'background-color':'#081321'}}] },
      attributionControl: { compact: true, customAttribution:'<a href="https://worldview.earthdata.nasa.gov/">单日影像 · NASA EOSDIS GIBS / VIIRS</a>' },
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
    interrupted.value = true
    ready.value = false
    clearTimeout(hdTimer)
    clearTimeout(pendingPoint)
    observer?.disconnect()
  })
  map.on('webglcontextrestored', () => emit('recreate',lastView))
  imageryEvents.addEventListener('tile',tileResult)
  window.addEventListener('online',retryImages)
  map.on('load', () => {
    ready.value = true
    map.setVerticalFieldOfView(29)
    map.touchZoomRotate.disableRotation()
    map.keyboard.disableRotation()
    addSatellite()
    map.addLayer(relief, 'zones')
    addTerrainEdge(map)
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
    map.on('movestart', e => {
      clearTimeout(pendingPoint)
      if (e.originalEvent) atHome = false
    })
    map.on('zoomstart', pauseDetails)
    map.on('zoomend', () => { syncTerrain(); syncLight(); syncDirections() })
    function remember() {
      closeView.value = map.getZoom() >= 8
      if (!hdActive.value && closeView.value) {
        clearTimeout(hdTimer)
        hdTimer = setTimeout(resumeDetails, 350)
      }
      lastView = { center:map.getCenter().toArray(), zoom:map.getZoom(), pitch:map.getPitch(),
        bearing:map.getBearing(), atHome }
    }
    map.on('moveend', event => {
      if (!ready.value) return
      remember()
      if (event.orbit) return
      showNames()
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
      if (atHome) fit(0)
    })
    observer.observe(container.value)
  })
})
onBeforeUnmount(() => {
  ready.value = false
  clearTimeout(hdTimer)
  imageryEvents.removeEventListener('tile',tileResult)
  window.removeEventListener('online',retryImages)
  observer?.disconnect()
  clearTimeout(timer)
  clearTimeout(pendingPoint)
  map?.remove()
})
</script>

<template>
  <div ref="container" class="globe region-map" :class="{picking: picking || inspecting}"></div>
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
  <div v-if="layers.nightlights && !picking && !inspecting" class="glass night-key" role="status" aria-label="卫星夜光图例">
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
  <details v-if="layers.zones && !picking && !inspecting && zoneStats.length" class="glass night-key zone-stats">
    <summary>分区夜光 · {{ zoneStats[0].observation.period }}</summary>
    <p>示意范围内的像元中位数 · {{ zoneStats[0].observation.units }}</p>
    <div v-for="z in zoneStats" :key="z.id">
      <span>{{ z.name }}</span>
      <b>{{ z.observation.median?.toFixed(2) ?? '缺测' }}</b>
      <span>{{ Math.round(100*z.observation.usable/z.observation.cells) }}%</span>
    </div>
    <p>右列为至少 3 夜有效的像元占比。<br>12 月 5–31 日 · VIIRS，非地面暗夜等级。</p>
    <a href="https://registry.opendata.aws/wb-light-every-night/" target="_blank" rel="noreferrer">World Bank · NOAA · 密歇根大学</a>
  </details>
  <div class="map-status" role="status">
    {{ warning || [base, is3D && localTerrain && '本地概览地形', is3D && '高程 ×' + exaggeration, auxiliaryLight && '夜间辅助光', is3D && !picking && (touchOnly ? '双指旋转和俯仰' : orbiting ? '左键横拖旋转 · 竖拖俯仰 · Esc 退出' : 'Alt + 左键旋转'), busy && '加载中',
      sector && '镜头水平视角 ' + sector.fov.toFixed(2) + '°',
      layers.zones && '红色城市亮区，橙色过渡区，蓝色暗夜区',
      layers.sight && !sightReason(sightSpot) && '目标方向 → ' + (sightSpot.target_peak.name || sightSpot.target || '地标')].filter(Boolean).join(' · ') }}
  </div>
  <div v-if="directions.length && !picking && !inspecting" class="glass ray-key" aria-label="日月方位图例">
    <span v-for="line in directions" :key="line.label" :style="{ color: line.color }"
      :title="line.below ? '位于地平线下' : '方位角自正北顺时针计算'">
      <i :class="{ below: line.below }"></i>{{ line.label }} {{ Math.round(line.az) % 360 }}°
    </span>
    <small v-if="directions.some(d => d.below)">虚线在地平线下</small>
  </div>
  <div class="glass map-tools" v-if="ready">
    <button v-if="!picking" title="地图探查" aria-label="地图探查" class="inspect-tool"
      :aria-pressed="inspecting" @click="inspecting ? cancelInspect() : inspecting = true">
      <ScanSearch />探查
    </button>
    <button class="tool-named" title="回到京津冀全貌" aria-label="京津冀全貌" @click="fit()"><MapPinned /><span>全貌</span></button>
    <button class="tool-named" :title="spot ? '回到选中机位' : '先选择一个机位'" aria-label="定位当前机位" :disabled="!spot" @click="focus"><Crosshair /><span>定位</span></button>
    <button title="放大" aria-label="放大" @click="zoom(1)"><Plus /></button>
    <button title="缩小" aria-label="缩小" @click="zoom(-1)"><Minus /></button>
    <OrbitControl v-if="is3D && !picking && !touchOnly && !panoramaOpen" :map="map" @start="orbitStart" @change="orbiting = $event" />
    <button v-if="!picking && !panoramaOpen && hasPanorama(spot)" class="pano-tool"
      title="进入 360° 摄影师视角" @click="enterPanorama(spot)"><Camera />摄影师视角</button>
  </div>
  <button v-if="ready && !picking && closeView && !offlineBase && detailMissing" class="glass retry-images"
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
.night-key div { display:grid; grid-template-columns:24% 36% auto max-content }
.night-key a { color:var(--muted) }
.zone-stats { max-height:38vh; overflow:auto; pointer-events:auto }
.zone-stats summary { cursor:pointer }
.zone-stats div { grid-template-columns:1fr 44px 40px; line-height:1.85 }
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
.mode-switch { position:absolute; top:var(--gap); left:50%; transform:translateX(-50%); border-radius:12px; display:flex; padding:4px; z-index:3 }
.mode-switch button { display:flex; align-items:center; gap:7px; border-radius:8px; padding:6px 13px; white-space:nowrap }
.mode-switch [aria-pressed=true] { color:#15191e; background:var(--gold) }
.mode-switch button:not(:disabled):hover { color:var(--blue) }
.mode-switch button[aria-pressed=true]:hover { color:#15191e }
.region-map .marker { position:absolute; margin:0 }
.region-map .marker span { bottom:27px }
.region-map .marker i { width:10px; height:10px; border:1.5px solid white; box-shadow:0 1px 5px #000,0 0 0 3px #2487aa45 }
.region-map .marker.selected i { width:15px; height:15px; box-shadow:0 0 0 5px #ffb54182 }
.region-map .marker.pano-pin i {
  display:grid; place-items:center; width:24px; height:24px; position:relative;
  font:bold 9px Arial,sans-serif; color:#a0ffe6; background:#082c32; border:2px solid #6aebc7;
  box-shadow:0 1px 5px #000,0 0 0 2px #14282d9e
}
.region-map .pano-pin::before {
  content:''; position:absolute; top:50%; left:50%; width:var(--leader,0); height:1px; background:#95f7d8;
  box-shadow:0 0 2px #000; transform-origin:left; transform:rotate(var(--angle,0rad)); pointer-events:none
}
.region-map .marker.pano-pin:is(.selected,:hover,:focus-visible) i { background:var(--gold); color:#111e24; border-color:#fff5cc }
.region-map .marker.pano-pin span { pointer-events:none }
.map-tools .pano-tool { display:flex; align-items:center; justify-content:center; gap:5px; width:108px; font-size:13px; color:#a0ffe6 }
.region-map .city-label { color:white; text-shadow:0 1px 3px #000,0 0 4px #000,0 0 8px #000; font-weight:bold; font-size:13px; pointer-events:none }
.region-map .maplibregl-ctrl-scale { background:#111d29ba; color:white; border-color:white }
.region-map .maplibregl-ctrl-attrib { max-width:min(60vw,790px); margin:0 6px 3px 0; font-size:10px; line-height:12px; color:#d1dee9; background:#071421db }
.region-map .maplibregl-ctrl-attrib .maplibregl-ctrl-attrib-button { filter:invert(1) }
.region-map .maplibregl-ctrl-attrib a { color:inherit }
.region-map ~ .map-status { left:112px; right:auto; bottom:4px; max-width:calc(100vw - 920px) }
@media(max-width:1250px) {
  .region-map ~ .map-status { left:auto; right:var(--gap); bottom:var(--bottom); max-width:calc(100vw - 268px) }
  .region-map ~ .map-status:has(+ .map-tools .pano-tool) { max-width:calc(100vw - 386px) }
}
@media(max-width:610px) {
  .region-map ~ .map-status:has(+ .map-tools .pano-tool) { bottom:3px; right:44px; max-width:calc(100vw - 152px) }
}
@media(max-width:365px) {
  .map-tools:has(.pano-tool) button:not(.orbit,.pano-tool) { width:31px }
  .map-tools .pano-tool { width:88px }
  .map-tools .pano-tool svg { display:none }
}
@media(max-width:920px) {
  .inspect-tip { top:calc(var(--top) + 47px) }
  .mode-switch { top:var(--top); right:var(--gap); left:auto; transform:none }
  .mode-switch button { font-size:12px; padding:5px 7px }
  .mode-switch svg { display:none }
  .ui .reopen,.ui .detail { top:calc(var(--top) + 48px) }
  .map-status { font-size:9px; max-width:55vw; line-height:12px; bottom:2px }
}
</style>
