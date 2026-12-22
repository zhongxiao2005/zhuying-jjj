<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, Minus, Plus, RotateCcw, View } from '@lucide/vue'
import { panoramaFor } from '../preview/panoramas.js'
import { hasPhoto } from '../preview/photos.js'
import { panoramaRenderer } from '../preview/panoramaRenderer.js'

const props = defineProps({ spot:Object, spots:Array })
const emit = defineEmits(['close','select','directory','album'])
const dialog = ref(null), canvas = ref(null)
const photo = computed(() => panoramaFor(props.spot))
const ready = ref(false), error = ref(''), contextLost = ref(false)
const yaw = ref(0), pitch = ref(0), zoom = ref(1)
const wrap = angle => (angle % 360 + 360) % 360
const initial = computed(() => wrap(((photo.value.u ?? 0.5) - 0.5) * 360))
const heading = computed(() => {
  const north = photo.value.heading
  const angle = north == null ? yaw.value - initial.value : yaw.value + north
  return (north == null ? '相对转角 ' : '方位 ') + wrap(Math.round(angle)) + '°'
})
let renderer, request, observer, frame = 0
function redraw() {
  if (!ready.value || frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    if (ready.value) renderer.draw(yaw.value,pitch.value,zoom.value)
  })
}
function reset() {
  yaw.value = initial.value
  pitch.value = photo.value.pitch ?? 0
  zoom.value = 1
  redraw()
}
function turn(dx,dy) {
  yaw.value = wrap(yaw.value + dx)
  pitch.value = Math.min(89.9,Math.max(-89.9,pitch.value + dy))
  redraw()
}
function magnify(ratio) {
  zoom.value = Math.min(5,Math.max(0.75,zoom.value * ratio))
  redraw()
}
function wheel(event) {
  const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16)
  magnify(Math.exp(-Math.max(-240,Math.min(240,delta)) * 0.0018))
}
function key(event) {
  if (event.target.tagName === 'SELECT' || event.ctrlKey || event.metaKey || event.altKey) return
  const step = (event.shiftKey ? 15 : 5) / zoom.value
  switch (event.key) {
    case 'ArrowRight': turn(step,0); break
    case 'ArrowLeft': turn(-step,0); break
    case 'ArrowUp': turn(0,step); break
    case 'ArrowDown': turn(0,-step); break
    case '+': case '=': magnify(1.2); break
    case '-': magnify(1/1.2); break
    case 'Home': reset(); break
    default: return
  }
  event.preventDefault()
}

const fingers = new Map()
function begin(e) {
  if (e.button !== 0 || fingers.size >= 2 || !ready.value) return
  canvas.value.focus({preventScroll:true})
  canvas.value.setPointerCapture(e.pointerId)
  fingers.set(e.pointerId, e)
}
function move(e) {
  const old = fingers.get(e.pointerId)
  if (!old) return
  fingers.set(e.pointerId,e)
  if (fingers.size === 2) {
    const other = [...fingers.values()].find(p => p.pointerId !== e.pointerId)
    const distance = p => Math.hypot(p.clientX - other.clientX,p.clientY - other.clientY)
    if (distance(old) > 2 && distance(e) > 2) magnify(distance(e) / distance(old))
  } else {
    const diagonal = Math.hypot(canvas.value.clientWidth, canvas.value.clientHeight)
    const degrees = 2.3 * 180 / (Math.PI * diagonal * zoom.value)
    turn((old.clientX - e.clientX)*degrees, (e.clientY - old.clientY)*degrees)
  }
}
function end(e) { fingers.delete(e.pointerId) }
function change(event) {
  const next = props.spots.find(s => String(s.id) === event.target.value)
  if (next) emit('select',next)
  canvas.value.focus()
}
function loseContext() {
  request?.abort()
  ready.value = false
  fingers.clear()
  contextLost.value = true
  // 恢复后原着色器、缓冲区和纹理均已失效，需重新初始化。
  renderer = null
}
async function load() {
  if (contextLost.value) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  fingers.clear()
  ready.value = false
  error.value = ''
  reset()
  try {
    renderer ??= panoramaRenderer(canvas.value)
    await renderer.load(photo.value,controller.signal)
    if (controller.signal.aborted) return
    ready.value = true
    redraw()
  } catch (e) {
    if (!controller.signal.aborted) error.value = '全景加载失败，' + e.message
  }
}
watch(photo,load)
onMounted(() => {
  dialog.value.showModal()
  canvas.value.focus()
  observer = new ResizeObserver(redraw)
  observer.observe(canvas.value)
  load()
})
onBeforeUnmount(() => {
  request?.abort()
  cancelAnimationFrame(frame)
  observer?.disconnect()
  renderer?.dispose()
  dialog.value.close()
})
</script>

<template>
  <dialog ref="dialog" aria-label="摄影师全景取景器" @cancel.prevent="emit('close')" @keydown="key">
    <canvas ref="canvas" tabindex="0" aria-label="360° 实景，方向键环视，加减键变焦，Home 复位"
      :class="{ready}" @pointerdown="begin" @pointermove="move" @pointerup="end"
      @webglcontextlost.prevent="loseContext" @webglcontextrestored="contextLost = false; load()"
      @pointercancel="end" @lostpointercapture="end" @wheel.prevent="wheel" @dblclick="reset" />
    <header>
      <button class="glass back" @click="emit('close')" title="Esc 返回地图"><ArrowLeft />返回地图</button>
      <button class="glass back directory" @click="emit('directory')">实景目录</button>
      <div class="glass location">
        <View /><select aria-label="切换全景机位" :value="spot.id" @change="change">
          <option v-for="s in spots" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </div>
    </header>
    <div v-if="contextLost" class="state" role="status">全景显示中断，等待浏览器恢复。也可返回地图重新进入。</div>
    <div v-else-if="!ready" class="state" role="status">
      {{ error || '正在加载实拍全景…' }}
      <button v-if="error" class="btn" @click="load">重新加载</button>
    </div>
    <footer>
      <button v-if="hasPhoto(spot)" class="glass photos" @click="emit('album')">查看本机位照片</button>
      <div class="glass tools">
        <span>{{ heading }}</span>
        <button aria-label="全景缩小" :disabled="zoom<=0.75" @click="magnify(1/1.25)"><Minus /></button>
        <b>{{ +zoom.toFixed(2) }}×</b>
        <button aria-label="全景放大" :disabled="zoom>=5" @click="magnify(1.25)"><Plus /></button>
        <button aria-label="全景复位" title="回到初始构图" @click="reset"><RotateCcw /></button>
      </div>
      <p v-if="typeof spot.id === 'string'">独立全景 · 位置由原作者标注，能否抵达请另行核实</p>
      <p><span class="tips">拖动环视 · 滚轮或双指变焦 · </span>原地实拍 · 不随时间轴变化</p>
      <p v-if="photo.source">
        {{ photo.date || '拍摄日期未知' }} · <a :href="photo.source" target="_blank" rel="noopener noreferrer">{{ photo.author }}</a>
        · <a :href="photo.licenseUrl" target="_blank" rel="noopener noreferrer">{{ photo.license }}</a>
      </p>
      <p v-else>本地全景 · 仅当前页面可见</p>
    </footer>
  </dialog>
</template>

<style scoped>
dialog {
  position:fixed; inset:0; padding:0; margin:0; border:0; color:white;
  background:#081321; width:100vw; height:100dvh; max-width:none; max-height:none;
  user-select:none; overflow:hidden; font-variant-numeric:tabular-nums;
}
canvas { width:100%; height:100%; display:block; touch-action:none; cursor:grab; opacity:0; outline:none }
canvas.ready { opacity:1 }
canvas:active { cursor:grabbing }
header, footer { position:absolute; left:0; width:100%; display:flex; align-items:center; pointer-events:none }
header { top:0; justify-content:space-between; padding:var(--gap); gap:8px; background:linear-gradient(#03081088,transparent) }
header .glass,.tools,a,.state { pointer-events:auto }
header .glass,.tools { display:flex; align-items:center; gap:6px; padding:6px 12px; border-radius:12px }
.back { height:44px; flex:none }
.directory { margin-right:auto }
.location { color:var(--gold); min-width:0 }
.location select { background:transparent; padding:4px 0; border:0; font-weight:600; cursor:pointer; min-width:0; text-overflow:ellipsis }
option { background:#101a28; color:white }
footer { bottom:0; flex-direction:column; padding:60px 8px max(14px,env(safe-area-inset-bottom)); background:linear-gradient(transparent,#030810cc) }
.tools { margin-bottom:9px; gap:4px; padding:4px 8px }
.photos { pointer-events:auto; margin-bottom:8px; padding:7px 12px; border-radius:8px; color:var(--gold) }
.tools span { font-size:13px; min-width:96px; padding-left:5px }
.tools button { width:38px; height:36px; display:grid; place-items:center }
.tools b { text-align:center; min-width:48px; color:var(--gold) }
.tools button:last-child { border-left:1px solid var(--line) }
footer p { font-size:12px; text-shadow:0 1px 3px #000 }
footer a { color:inherit }
.state { position:absolute; top:45%; width:100%; text-align:center; padding:14px }
.state button { margin:12px auto }
@media(max-width:520px) {
  .tips,.location svg { display:none }
  header .glass { font-size:13px; padding-inline:9px }
  footer p { font-size:11px }
}
@media(max-width:390px) {
  header { flex-wrap:wrap }
  .location { max-width:100%; margin-left:auto }
}
</style>
