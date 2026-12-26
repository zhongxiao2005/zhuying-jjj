<script setup>
import { computed, onMounted, onUnmounted, onBeforeUnmount, shallowRef, ref, watchEffect } from 'vue'
import { MapLibreMap, Marker, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import 'maplibre-gl/dist/maplibre-gl.css'
import { Aperture, SlidersHorizontal, Scan, MapPin } from '@lucide/vue'
import { beijingBounds } from '../beijing.js'
import { spots, districts } from '../demo.js'
import { listSpots } from '../api.js'
import { matches } from '../catalog.js'
import { feature, collection } from './layers.js'
import { xy } from './nearby.js'
import { labStyle } from './base.js'
import SpatialToolbox from '../components/spatial/SpatialToolbox.vue'
import api from '../../../api-version.json' with {type:'json'}

setWorkerUrl(workerUrl)
const host = ref(null)
const map = shallowRef(null)
const catalog = shallowRef(spots)
const selected = ref(spots[0].id)
const defaults = {region:'全部', themes:[], text:'', bortle:9, hideUncertain:false, media:''}
const filters = ref({...defaults})
const visible = computed(() => catalog.value.filter(s => matches(s,filters.value)))
// 筛选隐藏当前选择时，工具箱按全量目录保留原检索中心，仍可调整半径。
const current = computed(() => visible.value.find(s => s.id === selected.value) ?? null)
const themes = computed(() => [...new Set(catalog.value.flatMap(s => s.themes))])
const compared = ref([])
const busy = ref(false)
const status = ref('连接中')
const error = ref('')
const menu = ref(false)
let instance, marker
async function refresh() {
  status.value = '连接中'
  try {
    catalog.value = await listSpots()
    status.value = '本机数据库'
  } catch {
    status.value = '离线示例'
  }
}
function select(spot) {
  if (!spot || busy.value) return
  selected.value = spot.id
  map.value?.easeTo({center:xy(spot), zoom:Math.max(map.value.getZoom(),10), duration:350})
}
function compare(spot) {
  if (!spot || spot.temporary) return
  const ids = compared.value
  if (ids.includes(spot.id)) compared.value = ids.filter(id => id !== spot.id)
  else if (ids.length < 3 && visible.value.some(s => s.id === spot.id)) ids.push(spot.id)
}
function overview() {
  map.value.fitBounds(beijingBounds, {padding:26,duration:300})
}
onMounted(() => {
  refresh()
  try {
    instance = new MapLibreMap({container:host.value, style:labStyle(), renderWorldCopies:false,
      center:[116.4,40.2], zoom:7, minZoom:3, maxZoom:17, attributionControl:{compact:true}})
    instance.addControl(new NavigationControl(), 'top-right')
    instance.addControl(new ScaleControl())
    instance.on('error', e => { error.value = e.error.message })
    instance.once('load', () => {
      const label = document.createElement('span')
      label.className = 'place'
      marker = new Marker({element:label, anchor:'bottom',offset:[0,-11]})
      map.value = instance
      overview()
      instance.on('click', 'stations', e => {
        if (!busy.value) select(visible.value.find(s => s.id === e.features[0].properties.id))
      })
    })
  } catch { error.value = '地图启动失败，请启用 WebGL 2 后刷新。' }
})
watchEffect(() => {
  if (!map.value) return
  map.value.getSource('stations').setData(collection(visible.value.map(s => feature('Point',xy(s),{id:s.id}))))
  if (current.value) {
    marker.getElement().textContent = current.value.name
    marker.setLngLat(xy(current.value)).addTo(map.value)
  } else marker.remove()
})
onBeforeUnmount(() => { marker?.remove() })
onUnmounted(() => instance?.remove())
</script>

<template>
  <main class="lab">
    <header>
      <Aperture :size="26" color="#72eed2"/><strong>逐影北京</strong>
      <span class="ver">空间分析 · V{{api.major}}</span>
      <small>{{status}} · {{visible.length}} / {{catalog.length}}</small>
      <button v-if="status === '离线示例'" @click="refresh">重试</button>
      <button @click="menu=!menu"><SlidersHorizontal :size="15"/>筛选{{filters.themes.length || ''}}</button>
    </header>
    <section v-if="menu" class="menu">
      地区 <select v-model="filters.region" aria-label="地区"><option v-for="r in ['全部', ...districts]" :key="r">{{r}}</option></select>
      暗夜上限 <select v-model="filters.bortle" aria-label="暗夜上限"><option v-for="b in 9" :key="b" :value="b">B{{b}}</option></select>
      <p>同时包含以下题材</p>
      <label v-for="t in themes" :key="t"><input type="checkbox" v-model="filters.themes" :value="t">{{t}}</label>
      <div><button @click="filters={...defaults}">重置</button> <button @click="menu=false">完成筛选</button></div>
    </section>
    <section class="atlas">
      <div ref="host" class="map"></div>
      <div class="dock">
        <MapPin :size="16"/>
        <select aria-label="当前机位" :value="current?.id ?? ''" :disabled="busy"
          @change="select(visible.find(s=>s.id===Number($event.target.value)))">
          <option v-if="!current" value="" disabled>请选择可见机位</option>
          <option v-for="s in visible" :key="s.id" :value="s.id">#{{s.id}} {{s.name}}</option>
        </select>
        <button :disabled="!current || current.temporary || (compared.length>=3 && !compared.includes(selected))" @click="compare(current)">
          {{current && compared.includes(selected)?'移除':'对比'}} {{compared.length}}/3</button>
        <button v-if="map" aria-label="全域" @click="overview"><Scan :size="16"/></button>
      </div>
      <div v-if="compared.length" class="compare"><button v-for="s in catalog.filter(s=>compared.includes(s.id))"
        :key="s.id" @click="compare(s)">{{s.name}} ×</button></div>
      <div v-if="error" class="error">{{error}}</div>
      <div class="legend"><i/>可见 <i/>命中 <i/>中心 / 顶点　·　WGS84</div>
    </section>
    <SpatialToolbox v-if="map" :map="map" :spots="visible" :selected-spot="current" :catalog-revision="catalog"
      :offline="status!=='本机数据库'" :compared-ids="compared" @select="select" @toggle-compare="compare" @busy="busy=$event"/>
    <aside v-else>正在加载地图…</aside>
  </main>
</template>

<style scoped>
.lab{height:100dvh;display:grid;grid-template-columns:minmax(0,1fr) 398px;grid-template-rows:60px minmax(0,1fr);font:14px/1.5 "Microsoft YaHei",sans-serif;color:#16353a;background:#f6f8f8}
header,.dock,.compare,.legend,.lab button{display:flex;align-items:center;gap:8px}
header{grid-column:1/-1;padding:0 20px;background:#0d2831;color:white;gap:12px}
strong{font-size:18px;letter-spacing:2px}.ver{border-left:1px solid #48616a;padding-left:14px;color:#c3d7de}
small{margin-left:auto;color:#97ecd8}
.lab button,.lab select{cursor:pointer;border:none;border-radius:7px;background:#eef4f4;padding:8px;color:inherit;font:inherit}
header button{background:#23434d!important}.atlas{position:relative;min-height:0}.map{height:100%;width:100%}
.dock,.compare,.legend,.error,.menu{position:absolute;background:#fffffff5;box-shadow:0 4px 20px #001f3330;left:16px;border-radius:10px;padding:7px;top:14px}
.dock select{max-width:200px;background:transparent}.compare{top:74px;flex-wrap:wrap;max-width:80%}
.legend{top:auto;bottom:50px;font-size:12px;padding:8px 12px;background:#102631e6;color:white}
i{width:9px;height:9px;border-radius:50%;background:white}i:nth-child(2){background:#53f1cc}i:nth-child(3){background:#ffc164}
.map :deep(.place){pointer-events:none;color:white;background:#0b2832ed;padding:4px 9px;border-radius:5px;font-weight:bold}
.menu{left:auto;right:12px;top:55px;z-index:5;width:min(350px,82vw);padding:20px}
.menu label{display:inline-block;width:25%;margin-bottom:12px}.menu div{text-align:right}
.error{top:40%;max-width:80%;color:#a43413}
@media(max-width:780px){
.lab{grid-template-columns:minmax(0,1fr);grid-template-rows:48px 41dvh minmax(0,1fr)}
header{gap:5px;padding:0 8px}strong{font-size:14px;letter-spacing:0}.ver,.legend{display:none}
.dock{left:6px;top:7px;gap:3px;padding:4px;max-width:calc(100% - 65px);font-size:12px}
.dock select{max-width:40vw;min-width:0}.dock button{white-space:nowrap}.compare{top:56px;font-size:11px}
}
</style>
