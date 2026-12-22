<script setup>
import { computed, ref, shallowRef, watch, watchEffect } from 'vue'
import { Crosshair, LocateFixed, X, Trash2, Radar, Scan, Pentagon, Ruler } from '@lucide/vue'
import { regionAt } from '../../regionalLayers.js'
import { circle, unique, lookup, validRadius, within, xy } from '../../spatial/nearby.js'
import { feature, attach } from '../../spatial/layers.js'

import { bounds, same, parseVertices, inside, polygon, rectangle } from '../../spatial/geometry.js'

import Statistics from './Statistics.vue'
import Measurement from './Measurement.vue'

const props = defineProps({ map:Object, spots:Array, selectedSpot:Object, comparedIds:Array, offline:Boolean })
const emit = defineEmits(['busy','select','toggle-compare'])
const open = ref(true)
const stats = ref(false)
const mode = ref('near')
const draft = ref('')
const error = ref('')
const points = ref([])
const hover = ref(null)
const manual = ref('')
const labels = {box:'矩形',poly:'多边形',line:'测距',area:'测面'}
const preview = computed(() => {
  if (!points.value.length) return []
  const p = hover.value && (draft.value!=='box' || points.value.length<2)
    ? [...points.value,hover.value] : points.value
  return draft.value==='box' && p.length===2 ? rectangle(p) : p
})
const radius = ref(20)
const picked = ref(null)
const active = shallowRef(null)
const pending = ref(false)
const features = shallowRef(null)
const center = computed(() => picked.value || props.selectedSpot)
function dropPending() {
  if (pending.value) active.value = null
}
watch(() => props.selectedSpot?.id, () => {
  picked.value = null
  dropPending()
})
watch(radius,dropPending,{flush:'sync'})
watch(draft,tool=>{ if (tool) dropPending() })
const ready = computed(() => active.value && !pending.value)
const rows = computed(() => {
  const a = active.value
  if (!ready.value || a.path) return []
  if (a.type==='all') return unique(props.spots).map(spot=>({spot}))
  if (a.vertices) return inside(props.spots,a.vertices).map(spot=>({spot}))
  return within(props.spots,a.center,a.km,features.value)
})
const source = computed(() => active.value?.type==='all' ? '全部可见' : labels[active.value?.type] || (features.value ? 'PostGIS 椭球' : '球面估算'))

function cancel() {
  points.value = []
  hover.value = null
  manual.value = ''
  draft.value = ''
  error.value = ''
}
function all() {
  cancel()
  mode.value = 'all'
  active.value = {type:'all'}
  stats.value = true
  if (props.spots.length) fit(props.spots.map(xy))
}
function clear() {
  mode.value = 'near'
  stats.value = false
  cancel()
  active.value = null
  picked.value = null
}
// 父页重建地图时同时中止旧查询、测量和拾点。
watch(() => props.map, clear, {flush:'sync'})
function toggle() {
  clear()
  open.value = !open.value
}
function search() {
  cancel()
  if (!center.value || !validRadius(radius.value)) {
    active.value = null
    error.value = '请选择中心，半径需大于 0 且不超过 1500 公里。'
    return
  }
  const a = {type:'near',center:center.value,km:Number(radius.value)}
  active.value = a
  fit(circle(a.center,a.km))
}
watch([active,()=>props.offline], async ([a,offline],_,cleanup) => {
  pending.value = false
  features.value = null
  if (a?.type !== 'near' || offline || a.center.id == null || a.center.temporary) return
  const controller = new AbortController()
  const signal = controller.signal
  cleanup(() => controller.abort())
  pending.value = true
  try {
    const result = await lookup(a.center,a.km,signal)
    if (!signal.aborted) features.value = result
  } catch (err) {
    if (!signal.aborted) error.value = err.message
  } finally {
    if (!signal.aborted) pending.value = false
  }
})
function fit(vertices) {
  props.map.fitBounds(bounds(vertices), {padding:50,maxZoom:15,duration:300})
}
function start(tool) {
  cancel()
  mode.value = tool
  stats.value = false
  if (labels[tool]) draft.value = tool
}
function undo() {
  points.value.pop()
  hover.value = null
  error.value = ''
}
function finish() {
  const type = draft.value
  try {
    const p = points.value
    if (type==='line' || type==='area') {
      if (p.length<2) throw Error('请至少选择两个点。')
      const path = type==='area' ? polygon(p) : p.slice()
      active.value = {type,path}
      cancel()
      fit(path)
      return
    }
    if (type==='box' && p.length!==2) throw Error('请点两个对角。')
    const vertices = polygon(type==='box' ? rectangle(p) : p)
    active.value = {type,vertices}
    cancel()
    fit(vertices)
  } catch (err) { error.value = err.message }
}
function loadPoints() {
  try {
    const p = parseVertices(manual.value)
    if (draft.value==='box' && p.length!==2) throw Error('请录入两个对角。')
    points.value = draft.value==='line' ? p : p.filter((v,i)=>!same(p[i-1],v))
    hover.value = null
    error.value = ''
    if (p.length>1) fit(p)
  } catch (err) { error.value = err.message }
}
function move(e) {
  if (draft.value!=='center') hover.value = xy(e.lngLat)
}
function click(e) {
  if (e.originalEvent?.button > 0) return
  if (draft.value!=='center') {
    const point = xy(e.lngLat)
    if (draft.value==='box' && points.value.length===2) {
      error.value = '两个对角已选，请完成或撤销。'
      return
    }
    if (draft.value==='line' || !same(points.value.at(-1),point)) points.value.push(point)
    hover.value = null
    error.value = ''
    return
  }
  const {lng,lat} = e.lngLat
  if (!regionAt(lng,lat)) {
    error.value = '请在京津冀范围内重新选中心。'
    return
  }
  picked.value = {lng,lat}
  search()
}
watch([()=>props.map,draft], ([map,tool],_,cleanup) => {
  if (!tool || !map) return
  const zoom = map.doubleClickZoom.isEnabled()
  const canvas = map.getCanvas()
  const previous = canvas.style.cursor
  function key(e) { if (e.key === 'Escape') cancel() }
  emit('busy',true)
  canvas.style.cursor = 'crosshair'
  map.doubleClickZoom.disable()
  map.on('click',click)
  map.on('mousemove',move)
  window.addEventListener('keydown',key)
  cleanup(() => {
    window.removeEventListener('keydown',key)
    map.off('click',click)
    map.off('mousemove',move)
    if (zoom) map.doubleClickZoom.enable()
    canvas.style.cursor = previous
    emit('busy',false)
  })
})
watch([()=>props.map,open], ([map,show],_,cleanup) => {
  if (!map || !show) return
  const layers = attach(map)
  const stop = watchEffect(() => {
    const a = active.value
    const ring = a?.path || a?.vertices || (a?.center ? circle(a.center,a.km).slice(0,-1) : [])
    const trace = (p,type) => type!=='line' && p.length>=3 ? [feature('Polygon',[[...p,p[0]]])] :
      p.length>=2 ? [feature('LineString',p)] : []
    layers.draw({
      area:trace(ring,a?.type),
      draft:trace(preview.value,draft.value),
      pins:[...(a?.center ? [xy(a.center)] : a?.path || []),...points.value].map(v=>feature('Point',v)),
      hits:rows.value.map(r=>feature('Point',xy(r.spot))),
    })
  })
  cleanup(() => { stop(); layers.remove() })
}, {immediate:true})
</script>

<template>
  <aside class="tools">
    <div class="line">
      <h2>空间分析工具箱</h2>
      <button v-if="open" @click="all">全部可见</button>
      <button v-if="open" @click="clear"><Trash2 :size="14"/>清除</button>
      <button @click="toggle" :aria-label="open?'关闭工具箱':'打开工具箱'"><X v-if="open" :size="17"/><template v-else>打开工具箱</template></button>
    </div>
    <template v-if="open">
      <nav><button :class="{on:mode==='near'}" @click="start('near')"><Radar :size="16"/>周边</button>
        <button v-for="(label,key) in labels" :key="key" :class="{on:mode===key}" @click="start(key)">
          <Scan v-if="key==='box'" :size="16"/><Pentagon v-else-if="key==='poly'" :size="16"/><Ruler v-else :size="16"/>{{label}}
        </button>
      </nav>
      <section v-if="mode==='near'">
        <div class="line">
          <button :class="{on:!picked}" @click="picked=null;cancel()">当前机位</button>
          <button :class="{on:picked || draft}" @click="cancel();draft='center'"><Crosshair :size="15"/>地图选中心</button>
        </div>
        <p>{{draft?'单击地图设置中心，Esc 取消':picked?xy(picked).map(n=>n.toFixed(5)).join(', '):center?.name || '请先选机位'}}</p>
        <button v-if="draft" @click="cancel">取消</button>
        <form v-else @submit.prevent="search" novalidate>
          <div class="line">
            <button type="button" v-for="n in [5,10,20,50,100]" :key="n" :class="{on:Number(radius)===n}" @click="radius=n;search()">{{n}}</button>
            公里
          </div>
          <div class="line">
            <input aria-label="自定义半径" type="number" step="any" placeholder="自定义半径" v-model="radius">
            <button class="primary">检索周边</button>
          </div>
        </form>
      </section>
      <section v-else-if="draft">
        <b>{{draft==='box'?'点选两个对角':draft==='line'?'沿路线依次点选':'沿边界依次点选'}} · 已选 {{points.length}} 点</b>
        <div class="line">
          <button :disabled="!points.length" @click="undo">撤销</button>
          <button @click="cancel">取消</button>
          <button class="primary" @click="finish">完成</button>
        </div>
        <details>
          <summary>坐标录入 · 每行一对经度,纬度</summary>
          <textarea v-model="manual" aria-label="坐标" rows="3"></textarea>
          <button @click="loadPoints">替换草稿</button>
        </details>
      </section>
      <button v-else-if="mode!=='all'" @click="start(mode)">重新绘制{{labels[mode]}}</button>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="pending">正在检索…</p>
      <p v-else-if="!active" class="muted">尚未分析 · 请先选择范围</p>
      <Measurement v-else-if="active.path" :path="active.path" :closed="active.type==='area'"/>
      <template v-else>
        <div class="line" aria-live="polite"><b>命中 {{rows.length}} 个机位</b><small>{{source}}</small></div>
        <small v-if="active.center">{{active.center.name || '地图中心'}} · {{active.km}} 公里</small>
        <p v-if="!rows.length" class="muted">范围内没有符合筛选条件的机位。</p>
        <div class="line">
          <button :class="{on:!stats}" @click="stats=false">机位清单</button>
          <button :class="{on:stats}" @click="stats=true">统计与导出</button>
        </div>
        <Statistics v-if="stats" :rows="rows" :offline="offline"/>
        <template v-else>
          <div class="result" v-for="{spot,km} in rows" :key="spot.id">
            <button class="locate" :disabled="!!draft" @click="emit('select',spot)">
              <LocateFixed :size="16"/>#{{spot.id}} {{spot.name}}
            </button>
            <small v-if="km!=null">{{km.toFixed(1)}} km</small>
            <button :disabled="spot.temporary || (comparedIds.length>=3 && !comparedIds.includes(spot.id))"
              @click="emit('toggle-compare',spot)">{{comparedIds.includes(spot.id)?'移除':'对比'}}</button>
          </div>
        </template>
      </template>
    </template>
  </aside>
</template>

<style scoped>
.tools{background:white;color:#18363e;box-sizing:border-box;padding:20px;overflow:auto;font:14px/1.55 "Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
.tools h2{font-size:18px;margin:0 auto 0 0}
.line,nav,.result,.tools button{display:flex;align-items:center;gap:6px}
.line{margin:10px 0}.line:first-child{margin-top:0}.line b{margin-right:auto}
.tools button,.tools input,.tools textarea{color:inherit;font:inherit;cursor:pointer;border:none;background:#eff4f5;border-radius:8px;padding:8px 11px;justify-content:center}
.tools button:disabled{opacity:0.45;cursor:default}.tools button:hover:enabled,.tools button.on{background:#d7f5ed;color:#046a5a}
.tools button.primary{background:#007766;color:white;flex:1}.tools button.primary:hover{background:#035c50}
.tools input,.tools textarea{cursor:text;background:white;border:1px solid #ccd9db;min-width:0;width:45%}
.tools summary{cursor:pointer;color:#156957}.tools textarea{box-sizing:border-box;width:100%;resize:vertical}
nav{margin:18px 0}nav button{flex:1;white-space:nowrap;flex-direction:column;font-size:13px!important;padding:8px 4px!important}
.tools section{background:#f7f9fa;padding:14px;border:1px solid #dfe8ea;border-radius:13px;margin-bottom:20px}
.tools section :last-child{margin-bottom:0}
.tools small,.muted{color:#526d73}.muted{text-align:center;padding:16px}
.tools [role=alert]{padding:10px;background:#fff2dd;color:#8d4219;border-radius:7px}
.result{padding:10px 0;border-bottom:1px solid #e1e9eb;font-size:13px}
.result .locate{background:none;justify-content:flex-start;padding-left:0;flex:1;text-align:left;font-weight:600}
@media(max-width:780px){.tools{padding:12px}.tools h2{font-size:16px}.tools button{padding:8px}.tools section{padding:10px}nav{margin:10px 0}}
</style>
