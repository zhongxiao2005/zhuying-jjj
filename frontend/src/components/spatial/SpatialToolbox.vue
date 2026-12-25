<script setup>
import { computed, ref, shallowRef, watch } from 'vue'
import { Crosshair, LocateFixed, X, Trash2, Radar, Scan, Pentagon, Ruler } from '@lucide/vue'
import { regionAt } from '../../regionalLayers.js'
import { circle, unique, useNearbyDistances, validRadius, within, xy } from '../../spatial/nearby.js'
import { attach } from '../../spatial/layers.js'

import { bounds, same, parseVertices, inside, polygon, rectangle } from '../../spatial/geometry.js'

import Statistics from './Statistics.vue'
import Measurement from './Measurement.vue'

const props = defineProps({
  map:Object, spots:Array, selectedSpot:Object, comparedIds:Array, offline:Boolean,
  catalogRevision:Array, fitPadding:Object,
})
const emit = defineEmits(['busy','select','toggle-compare','close','hits'])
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
// 题材筛选可能隐藏当前机位。单独保存检索中心 ID，调整半径时按全量目录找回；
// 目录编辑后使用新坐标，删除后不沿用旧对象。
const retainedId = ref(null)
const retained = computed(() => retainedId.value == null ? null :
  props.catalogRevision?.find(s => s.id === retainedId.value))
const center = computed(() => picked.value || props.selectedSpot || retained.value)
const usingRetained = computed(() => !picked.value && !props.selectedSpot && !!retained.value)
function dropPending() {
  if (pending.value) active.value = null
}
watch(() => props.selectedSpot?.id, id => {
  if (id == null) return // 筛选隐藏当前机位不应取消已发出的检索。
  picked.value = null
  dropPending()
})
watch(radius,dropPending,{flush:'sync'})
watch(draft,tool=>{ if (tool) dropPending() })
const { pending, features } = useNearbyDistances(active, props)
const ellipsoid = computed(() => pending.value || features.value != null)
const ready = computed(() => active.value && !pending.value)
const rows = computed(() => {
  const a = active.value
  if (!ready.value || a.path) return []
  if (a.type==='all') return unique(props.spots).map(spot=>({spot}))
  if (a.vertices) return inside(props.spots,a.vertices).map(spot=>({spot}))
  return within(props.spots,a.center,a.km,features.value)
})
// 主图还有可点击的 HTML 标记，需要与分析图层共享命中集合。
watch(rows, value => emit('hits', ready.value && !active.value.path
  ? new Set(value.map(r => r.spot.id)) : null))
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
  retainedId.value = null
}
// 父页重建地图时同时中止旧查询、测量和拾点。
watch(() => props.map, clear, {flush:'sync'})
function toggle() {
  clear()
  open.value = !open.value
  if (!open.value) emit('close')
}
function search() {
  cancel()
  if (!center.value || !validRadius(radius.value)) {
    active.value = null
    error.value = '请选择中心，半径需大于 0 且不超过 1500 公里。'
    return
  }
  const a = {type:'near',center:center.value,km:Number(radius.value)}
  retainedId.value = a.center.temporary ? null : a.center.id ?? null
  active.value = a
  fit(circle(a.center,a.km,!props.offline && retainedId.value != null))
}
function fit(vertices) {
  // 分析结果和视口一同生效，避免立即切换二维/三维时中断飞行动画，停在中途的比例尺。
  props.map.fitBounds(bounds(vertices), {
    padding:props.fitPadding ?? 50, maxZoom:15, animate:false, bearing:props.map.getBearing(),
  }, {spatial:true})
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
  if (!points.value.length || (draft.value==='box' && points.value.length===2) ||
      e.originalEvent?.buttons || props.map.isMoving()) return
  hover.value = xy(e.lngLat)
}
function click(e) {
  const event = e.originalEvent
  if (!draft.value || event?.button > 0 || event?.altKey || event?.detail > 1 || props.map.isZooming()) return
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
  function clearHover() { hover.value = null }
  emit('busy',true)
  canvas.style.cursor = 'crosshair'
  map.doubleClickZoom.disable()
  map.on('click',click)
  map.on('mousemove',move)
  map.on('movestart',clearHover)
  map.on('mouseout',clearHover)
  window.addEventListener('keydown',key)
  cleanup(() => {
    window.removeEventListener('keydown',key)
    map.off('click',click)
    map.off('mousemove',move)
    map.off('movestart',clearHover)
    map.off('mouseout',clearHover)
    if (zoom) map.doubleClickZoom.enable()
    canvas.style.cursor = previous
    emit('busy',false)
  })
})
watch([()=>props.map,open], ([map,show],_,cleanup) => {
  if (!map || !show) return
  cleanup(attach(map, { active, draft, points, preview, rows, ellipsoid }))
}, {immediate:true})
</script>

<template>
  <aside class="tools">
    <div class="line tool-head">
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
          <button :class="{on:!picked}" @click="picked=null;cancel()">{{!selectedSpot && retained ? '保留中心' : '当前机位'}}</button>
          <button :class="{on:picked || draft}" @click="cancel();draft='center'"><Crosshair :size="15"/>地图选中心</button>
        </div>
        <p>{{draft?'单击地图设置中心，Esc 取消':picked?xy(picked).map(n=>n.toFixed(5)).join(', '):center?.name || '请先选机位'}}
          <small v-if="!draft && usingRetained"> · 沿用上次检索中心</small>
        </p>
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
.tools {
  container-type:inline-size; box-sizing:border-box; min-width:0; min-height:0;
  overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; overflow-wrap:anywhere;
  font-variant-numeric:tabular-nums; padding:var(--tool-pad,20px)
}
.tools:not(.spatial-panel) { background:white; color:#18363e; font:14px/1.55 "Microsoft YaHei",sans-serif }
.tools.spatial-panel {
  --tool-pad:14px; --tool-control:#ffffff0e; --tool-pane:#ffffff08; --tool-field:#182431;
  --tool-choice:#D4A57421; --tool-primary-ink:#1b1c1e; --tool-warning:#ffc487;
  --tool-primary-hover:#e8c9a0; font-size:13px; scroll-padding-top:60px
}
.tools h2 { font-size:17px; margin:0 auto 0 0; white-space:nowrap }
.line,nav,.result,.tools button { display:flex; align-items:center; gap:6px }
.line { margin:10px 0 }
.line:first-child { margin-top:0 }
.line b { margin-right:auto }
.tool-head { flex-wrap:wrap }
.spatial-panel .tool-head {
  position:sticky; top:calc(-1 * var(--tool-pad)); z-index:1;
  margin:calc(-1 * var(--tool-pad)) calc(-1 * var(--tool-pad)) 0;
  padding:10px var(--tool-pad); border-bottom:1px solid var(--line); background:#0e1a29
}
.tools button,.tools input,.tools textarea {
  box-sizing:border-box; color:inherit; font:inherit; cursor:pointer; border:none;
  background:var(--tool-control,#eff4f5); border-radius:8px; padding:8px 10px; justify-content:center
}
.tools button { min-height:34px; white-space:nowrap }
.tools button:disabled { opacity:0.45; cursor:default }
.tools button:hover:enabled,.tools button.on { background:var(--tool-choice,#d7f5ed); color:var(--gold,#046a5a) }
.spatial-panel button.on { box-shadow:inset 0 0 0 1px #D4A57466 }
.tools button.primary { background:var(--gold,#007766); color:var(--tool-primary-ink,white); flex:1; font-weight:600 }
.tools button.primary:hover:enabled { background:var(--tool-primary-hover,#035c50); color:var(--tool-primary-ink,white) }
.tools input,.tools textarea { cursor:text; background:var(--tool-field,white); border:1px solid var(--line,#ccd9db); min-width:0; width:45% }
.tools summary { cursor:pointer; color:var(--blue,#156957) }
.tools textarea { width:100%; resize:vertical; margin:8px 0 }
.tools nav { margin:14px 0 }
.tools nav button { flex:1; flex-direction:column; font-size:13px; padding:8px 3px }
.tools section { background:var(--tool-pane,#f7f9fa); padding:12px; border:1px solid var(--line,#dfe8ea); border-radius:13px; margin-bottom:14px }
.tools section p { margin:9px 0 }
.tools section > :last-child,.tools form > :last-child { margin-bottom:0 }
.tools form .line:first-child { white-space:nowrap }
.tools form button[type=button] { flex:1; padding-inline:4px }
.tools small,.muted { color:var(--muted,#526d73); font-size:12px }
.muted { text-align:center; padding:14px 4px }
.tools [role=alert] { margin:10px 0; padding:10px; background:var(--tool-choice,#fff2dd); color:var(--tool-warning,#8d4219); border-radius:7px }
.result { padding:7px 0; border-bottom:1px solid var(--line,#e1e9eb); font-size:13px }
.result small { white-space:nowrap }
.result .locate { background:none; justify-content:flex-start; padding-left:0; min-width:0; flex:1; text-align:left; font-weight:600; white-space:normal }
.result .locate svg { flex:none }
@media (max-width:780px) { .tools,.tools.spatial-panel { --tool-pad:10px } }
@container (max-width:310px) {
  .tools h2 { font-size:14px }
  .line,.result,.tools nav { gap:4px }
  .tools button { padding:7px; font-size:12px }
  .tools nav { margin:9px 0 }
  .tools nav button { padding:7px 2px; font-size:12px; gap:3px }
  .tools section { padding:9px }
}
@container (max-width:275px) {
  .tool-head button { padding-inline:5px }
  .tool-head button:not(:last-child) svg { display:none }
}
</style>
