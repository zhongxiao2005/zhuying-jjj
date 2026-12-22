<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, Camera, Rotate3d, X } from '@lucide/vue'
import { hasPhoto, localPhotos, photoLocation, references } from '../preview/photos.js'
import { nearbyPanoramas, panoramaFor, panoramaRadiusKm } from '../preview/panoramas.js'

const props = defineProps({ initial: Object, spots: Array, panoramas: Array })
const emit = defineEmits(['panorama','close'])
const dialog = ref(null)
const selectedId = ref(props.initial?.id)
const photos = computed(() => props.spots.filter(hasPhoto))
const selected = computed(() => props.spots.find(s => s.id === selectedId.value))
const panoramasShown = computed(() => selected.value
  ? nearbyPanoramas(selected.value, props.panoramas)
  : props.panoramas.map(spot => ({spot})))
const file = computed(() => localPhotos.get(selected.value?.id))
const reference = computed(() => !file.value && references.get(selected.value?.id))
const src = ref('')
const error = ref(false)

// 目录不预加载原图。仅为当前自选照片创建临时地址，切换图片或关闭即释放。
watch([selected, file], ([spot, local], _, cleanup) => {
  error.value = false
  if (local) {
    const url = URL.createObjectURL(local)
    cleanup(() => URL.revokeObjectURL(url))
    src.value = url
  } else src.value = reference.value ? '/photos/' + spot.id + '.jpg' : ''
  dialog.value?.scrollTo(0, 0)
}, { immediate:true })

onMounted(() => dialog.value.showModal())
onBeforeUnmount(() => dialog.value.close())
</script>

<template>
  <dialog ref="dialog" class="glass" aria-label="实景地图" @cancel.prevent="emit('close')">
    <header class="row">
      <button v-if="selected" @click="selectedId = null"><ArrowLeft />实景目录</button>
      <h2 v-else>实景地图</h2>
      <button aria-label="返回地图" title="Esc 返回地图" @click="emit('close')"><X /></button>
    </header>
    <article v-if="selected && hasPhoto(selected)">
      <h2>{{ selected.name }}</h2>
      <p>实拍原片 · 单张照片 · 不随时间轴变化</p>
      <p v-if="error" role="alert">无法读取原片，请从实景目录选择其他地点。</p>
      <img v-else :key="src" :src="src" :alt="reference?.scope || selected.name" decoding="async" @error="error = true">
      <template v-if="reference">
        <p>{{ reference.scope }} · {{ photoLocation(selected.id) }}</p>
        <p>{{ reference.date }} ·
          <a :href="reference.url" :title="reference.title" target="_blank" rel="noopener noreferrer">{{ reference.author }}</a>
          · <a :href="reference.licenseUrl" target="_blank" rel="noopener noreferrer">{{ reference.license }}</a>
        </p>
      </template>
      <p v-else>自选照片 · 仅本页可见，请自行核对站位与朝向</p>
    </article>
    <p v-else-if="selected">「{{ selected.name }}」暂无实景，可从机位详情导入本地全景或照片。</p>
    <p v-else>浏览其他地点会保留地图选点和拍摄时间。</p>
    <section>
      <h3><Rotate3d />{{ selected ? '机位附近的 360° 全景' : '全部 360° 全景（' + panoramas.length + '）' }}</h3>
      <p v-if="selected && !panoramasShown.length">
        机位周边 {{ panoramaRadiusKm }} 公里内暂无同省市的全景实拍。
      </p>
      <div v-else class="places">
        <button v-for="{spot:s, km} in panoramasShown" :key="s.id" @click="emit('panorama', s)">
          <span>{{ s.region }}</span>{{ s.name }}{{ panoramaFor(s).file ? ' · 自选' : '' }}
          <small v-if="km != null">距机位直线约 {{ km < 1 ? Math.round(km*1000) + ' 米' : km.toFixed(1) + ' 公里' }}</small>
        </button>
      </div>
    </section>
    <section v-if="!selected">
      <h3><Camera />实拍照片（{{ photos.length }}）</h3>
      <div class="places">
        <button v-for="s in photos" :key="s.id" @click="selectedId = s.id">
          <span>{{ s.region }}</span>{{ s.name }}{{ localPhotos.has(s.id) ? ' · 自选' : '' }}
        </button>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
dialog {
  width:min(1060px, 100vw - 24px); max-width:none; max-height:calc(100dvh - 28px);
  color:inherit; background:#0c1725; padding:0 clamp(12px, 3vw, 24px) 20px;
  overscroll-behavior:contain; scrollbar-width:thin;
}
dialog::backdrop { background:#030711aa }
header { position:sticky; top:0; background:inherit; padding:8px 0 }
header button,h3 { display:flex; align-items:center; gap:6px; color:var(--gold) }
header button { min-height:40px; min-width:38px; justify-content:center }
h2 { font-size:17px; overflow-wrap:anywhere }
h3 { margin:18px 0 8px; font-size:14px }
p { color:var(--muted); font-size:13px; overflow-wrap:anywhere }
a { color:var(--blue) }
img { display:block; width:100%; max-height:60dvh; object-fit:contain; margin:12px auto; border-radius:8px }
.places { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(222px,100%),1fr)); gap:8px }
.places button { border:1px solid var(--line); border-radius:8px; text-align:left; padding:10px; overflow-wrap:anywhere }
.places button:hover { border-color:var(--gold) }
.places span { color:var(--muted); font-size:12px; margin-right:8px }
.places small { display:block; margin-top:4px; color:var(--muted); font-size:12px }
</style>
