<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Rotate3d } from '@lucide/vue'

const props = defineProps({ map: { type: Object, required: true }, disabled: Boolean })
const emit = defineEmits(['start', 'change'])
const active = ref(false)
const surface = props.map.getCanvasContainer()
const listeners = new AbortController()
let drag, frame = 0, blockClick = false

function cursor() {
  surface.classList.toggle('orbit-ready', active.value)
  surface.classList.toggle('orbit-dragging', !!drag)
}

function begin(e) {
  if (e.button !== 0) return
  blockClick = false
  if (props.disabled || e.pointerType !== 'mouse' || (!active.value && !e.altKey)) return
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, started: false }
  cursor()
}

// 让 MapLibre 记录点击起点，只拦截本次默认平移，保留单击选点、触控和滚轮。
function preventPan(event) {
  if (!drag || event.originalEvent.button !== 0) return
  event.preventDefault()
  event.originalEvent.preventDefault()
}

function draw() {
  frame = 0
  props.map.jumpTo({ bearing: drag.bearing, pitch: drag.pitch }, { orbit: true })
}

function move(e) {
  if (!drag || e.pointerId !== drag.id) return
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y
  if (!drag.started) {
    if (dx * dx + dy * dy < 9) return
    // 确认是拖动后才捕获指针，单击仍交给原来的机位按钮。
    blockClick = true
    surface.setPointerCapture(e.pointerId)
    drag.started = true
    drag.bearing = props.map.getBearing()
    drag.pitch = props.map.getPitch()
    emit('start')
  }
  drag.x = e.clientX
  drag.y = e.clientY
  drag.bearing += dx * 0.4
  drag.pitch = Math.max(props.map.getMinPitch(), Math.min(props.map.getMaxPitch(), drag.pitch - dy * 0.3))
  if (!frame) frame = requestAnimationFrame(draw)
}

function finish(e) {
  if (!drag || (e?.pointerId != null && e.pointerId !== drag.id)) return
  cancelAnimationFrame(frame)
  if (frame && e?.type === 'pointerup') draw()
  frame = 0
  const { id } = drag
  drag = null
  if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id)
  cursor()
}

function setActive(value) {
  active.value = value
  finish()
  cursor()
  emit('change', value)
}

function escape(e) {
  if (e.key !== 'Escape' || (!active.value && !drag)) return
  e.stopImmediatePropagation()
  e.preventDefault()
  setActive(false)
}

// 浏览器在 pointerup 后仍可能派发 click，拦住它，避免选中机位或临时取点。
function guardClick(e) {
  if (!blockClick || e.detail === 0) return
  e.preventDefault()
  e.stopPropagation()
}

watch(() => props.disabled, disabled => { if (disabled) setActive(false) })
onMounted(() => {
  const options = { capture: true, signal: listeners.signal }
  props.map.on('mousedown', preventPan)
  surface.addEventListener('pointerdown', begin, options)
  window.addEventListener('pointermove', move, options)
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    window.addEventListener(name, finish, options)
  }
  surface.addEventListener('click', guardClick, options)
  surface.addEventListener('dblclick', guardClick, options)
  window.addEventListener('keydown', escape, options)
  window.addEventListener('blur', finish, { signal: listeners.signal })
})
onBeforeUnmount(() => {
  listeners.abort()
  props.map.off('mousedown', preventPan)
  setActive(false)
})
</script>

<template>
  <button class="orbit" aria-label="旋转视角" :aria-pressed="active" :disabled="disabled"
    title="左键拖动旋转，Esc 退出。也可按住 Alt 临时旋转" @click="setActive(!active)">
    <Rotate3d />旋转
  </button>
</template>

<style scoped>
.map-tools .orbit { width: 70px; display: flex; justify-content: center; gap: 5px; font-size: 13px; }
.map-tools .orbit[aria-pressed="true"] { background: var(--gold); color: #171c22; }
:global(.orbit-ready .maplibregl-canvas) { cursor: move; }
:global(.orbit-dragging .maplibregl-canvas) { cursor: grabbing; }
</style>
