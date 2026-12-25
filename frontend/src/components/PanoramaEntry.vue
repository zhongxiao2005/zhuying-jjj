<script setup>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Camera, ImagePlus, Rotate3d } from '@lucide/vue'
import { readPanorama } from '../preview/panoramaInput.js'
import { panoramaFor, removeLocalPanorama, setLocalPanorama } from '../preview/panoramas.js'
import { photoAlbum } from '../preview/photos.js'
import OnlinePanorama from './OnlinePanorama.vue'

const props = defineProps({ spot: { type: Object, required: true } })
const emit = defineEmits(['open','album','online'])
const count = computed(() => photoAlbum(props.spot).length)
const panorama = computed(() => panoramaFor(props.spot))
const picker = ref(null)
const reading = ref(false)
const pending = shallowRef(null)
const error = ref('')
let sequence = 0

function reset() {
  sequence++
  reading.value = false
  pending.value = null
  error.value = ''
}
watch([() => props.spot, () => props.spot.id], reset, { flush: 'sync' })
onBeforeUnmount(reset)

async function choose(event) {
  const input = event.target
  const file = input.files?.[0]
  if (!file || input !== picker.value) return
  input.value = ''
  reset()
  const request = sequence
  reading.value = true
  try {
    const info = await readPanorama(file)
    if (request === sequence) pending.value = { file, ...info }
  } catch (e) {
    if (request === sequence) error.value = e.message
  } finally {
    if (request === sequence) reading.value = false
  }
}

function confirmImport() {
  if (!pending.value) return
  setLocalPanorama(props.spot, pending.value)
  reset()
  emit('open', props.spot)
}
</script>

<template>
  <section class="pano-entry" aria-label="全景取景">
    <input :key="spot.id" ref="picker" hidden type="file" accept="image/jpeg,image/png,image/webp"
      aria-label="选择全景照片" @change="choose">
    <div v-if="reading || pending" class="confirm" @keydown.esc.stop="reset">
      <p v-if="reading" role="status">正在检查全景照片…</p>
      <div v-else>
        <p class="filename" :title="pending.file.name">{{ pending.file.name }}</p>
        <p>{{ pending.width }} × {{ pending.height }} · 仅在本页使用</p>
        <p class="question">请确认这是「{{ spot.name }}」本站位完整 360° 实拍，包含天空和地面。</p>
      </div>
      <div class="row">
        <button type="button" @click="reset">取消</button>
        <button v-if="pending" type="button" class="btn primary" @click="confirmImport">确认并打开</button>
      </div>
    </div>
    <template v-else>
      <!-- 8K 全景只在进入取景器时解码，地图上不额外保留一份大图。 -->
      <button v-if="panorama" type="button" class="open" aria-label="摄影师视角 · 360°" @click="emit('open', spot)">
        <span class="title"><Rotate3d />摄影师视角 · 360°</span>
      </button>
      <button v-if="count" type="button" :class="panorama ? 'directory' : 'open'" @click="emit('album')">
        <span class="title"><Camera />查看实景 · {{ count === 1 ? '单张原片' : count + ' 张原片' }}</span>
      </button>
      <OnlinePanorama :spot="spot" @view="emit('online')" />
      <div class="row options">
        <span v-if="panorama">{{ panorama.file ? '仅本页' : panorama.date || '拍摄日期未知' }}</span>
        <button v-else type="button" class="import" @click="picker.click()"><ImagePlus />导入本地全景</button>
        <span v-if="!panorama">完整 2:1 · 仅本页</span>
        <button v-if="panorama" type="button" @click="picker.click()">替换全景</button>
        <button v-if="panorama?.file" type="button" @click="reset(); removeLocalPanorama(spot)">移除自选</button>
      </div>
      <button v-if="!panorama" class="directory" type="button" @click="emit('open', null)">
        <Rotate3d />浏览全部实景目录
      </button>
      <p v-if="error" role="alert">{{ error }}</p>
    </template>
  </section>
</template>

<style scoped>
.pano-entry { margin:10px 0; color:var(--muted); font-size:12px }
.online-panorama { margin-top:6px }
.open { display:block; width:100%; border:1px solid #ffb54166; border-radius:9px; overflow:hidden; background:#ffb54113 }
.title,.import { display:flex; align-items:center; gap:6px; color:var(--gold) }
.title { justify-content:center; padding:8px; font-weight:600; font-size:14px }
.open:hover .title,.import:hover { color:#ffd279 }
.options { flex-wrap:wrap; gap:3px 8px; margin-top:4px }
.options button { padding:4px 0 }
.directory { display:flex; align-items:center; gap:6px; color:var(--blue); padding:4px 0 }
.confirm { border:1px solid var(--line); border-radius:9px; padding:10px }
.filename { white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.question { color:white; margin:6px 0; overflow-wrap:anywhere }
.confirm .btn { padding:5px 9px }
[role=alert] { color:#ffba99; margin-top:4px }
</style>
