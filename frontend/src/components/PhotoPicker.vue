<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, ImagePlus } from '@lucide/vue'
import { addPhotos, photoAlbum, photoIndex, removePhoto, stepPhoto } from '../preview/photos.js'

const props = defineProps({ spot:{type:Object, required:true}, controlsOnly:Boolean })
const picker = ref(null)
const reading = ref(false)
const error = ref('')
const photos = computed(() => photoAlbum(props.spot))
const index = computed(() => photoIndex(props.spot, photos.value))
const photo = computed(() => photos.value[index.value])
let controller
function cancel() {
  controller?.abort()
  reading.value = false
  error.value = ''
}
watch([() => props.spot, () => props.spot.id], cancel, {flush:'sync'})
onBeforeUnmount(cancel)

async function choose(event) {
  const input = event.target
  if (input !== picker.value || !input.files?.length) return
  const files = [...input.files]
  input.value = ''
  cancel()
  controller = new AbortController()
  const {signal} = controller
  reading.value = true
  try {
    await addPhotos(props.spot, files, signal)
  } catch (e) {
    if (!signal.aborted) error.value = e.message
  } finally {
    if (!signal.aborted) reading.value = false
  }
}
</script>

<template>
  <div v-if="!controlsOnly || photos.length > 1" class="photo-picker">
    <div v-if="photos.length > 1" class="steps">
      <button type="button" aria-label="上一张实拍" :disabled="reading" @click="stepPhoto(spot,-1)"><ChevronLeft /></button>
      <span aria-live="polite">{{ index + 1 }} / {{ photos.length }}</span>
      <button type="button" aria-label="下一张实拍" :disabled="reading" @click="stepPhoto(spot,1)"><ChevronRight /></button>
      <span class="filename" :title="photo.title">{{ Number.isInteger(photo.id) ? photo.scope : photo.title }}</span>
    </div>
    <template v-if="!controlsOnly">
      <input :key="spot.id" ref="picker" hidden type="file" multiple accept="image/jpeg,image/png,image/webp"
        aria-label="选择本地实拍照片" @change="choose">
      <div class="options">
        <template v-if="reading">
          <span role="status">检查照片中…</span>
          <button type="button" @click="cancel">取消</button>
        </template>
        <template v-else>
          <button type="button" title="每机位最多 8 张，每张 20 MB 以内" @click="picker.click()"><ImagePlus />选本地照片</button>
          <button v-if="photo?.file" type="button" @click="removePhoto(spot); error = ''">移除自选照片</button>
          <span v-else>可多选 · 仅本页</span>
        </template>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
    </template>
  </div>
</template>

<style scoped>
.photo-picker { color:var(--muted); font-size:12px; margin-top:4px }
.steps,.options,button { display:flex; align-items:center; gap:5px }
.options { justify-content:space-between; flex-wrap:wrap }
.steps span { white-space:nowrap }
.filename { overflow:hidden; text-overflow:ellipsis }
button { color:var(--blue); min-height:28px; flex-shrink:0 }
svg { width:16px; height:16px }
.steps button { justify-content:center; border:1px solid var(--line); border-radius:6px; min-width:30px }
[role=alert] { color:#ffba99; margin:3px 0 }
</style>
