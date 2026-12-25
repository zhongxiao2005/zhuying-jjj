<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, Camera, Rotate3d, X } from '@lucide/vue'
import { localPhotos, photoAlbum, photoIndex } from '../preview/photos.js'
import { nearbyPanoramas, panoramaFor, panoramaRadiusKm } from '../preview/panoramas.js'
import { onlinePanorama } from '../preview/fieldNotes.js'
import OnlinePanorama from './OnlinePanorama.vue'
import PhotoPicker from './PhotoPicker.vue'

const props = defineProps({ initial: Object, spots: Array, panoramas: Array })
const emit = defineEmits(['panorama','close'])
const dialog = ref(null)
const selectedId = ref(props.initial?.id)
const photos = computed(() => props.spots.map(spot => ({spot,count:photoAlbum(spot).length})).filter(row => row.count))
const photoCount = computed(() => photos.value.reduce((sum, row) => sum + row.count, 0))
const selected = computed(() => props.spots.find(s => s.id === selectedId.value))
const onlineSpots = computed(() => props.spots.filter(onlinePanorama))
const panoramasShown = computed(() => selected.value
  ? nearbyPanoramas(selected.value, props.panoramas)
  : props.panoramas.map(spot => ({spot})))
const album = computed(() => photoAlbum(selected.value))
const current = computed(() => album.value[photoIndex(selected.value,album.value)])
const reference = computed(() => current.value?.file ? null : current.value)
const src = ref('')
const error = ref(false)

// 目录不预加载原图。仅为当前自选照片创建临时地址，切换图片或关闭即释放。
watch(current, (photo, _, cleanup) => {
  error.value = false
  if (photo?.file) {
    const url = URL.createObjectURL(photo.file)
    cleanup(() => URL.revokeObjectURL(url))
    src.value = url
  } else src.value = photo?.src ?? ''
}, { immediate:true })
watch(selected, () => dialog.value?.scrollTo(0,0))

function failed(event) {
  if (event.target.getAttribute('src') === src.value) error.value = true
}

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
    <article v-if="selected && current">
      <h2>{{ selected.name }}</h2>
      <OnlinePanorama :spot="selected" />
      <p>实拍原片 · {{ album.length > 1 ? album.length + ' 张照片' : '单张照片' }} · 不随时间轴变化</p>
      <PhotoPicker v-if="album.length > 1" :spot="selected" controls-only />
      <p v-if="error" role="alert">无法读取原片，请切换照片或返回实景目录。</p>
      <img v-else :key="src" :src="src" :alt="reference?.scope || selected.name" decoding="async" @error="failed">
      <template v-if="reference">
        <p>{{ reference.scope }} · {{ reference.locationLabel }}<span v-if="reference.relation && reference.relation !== '同站位'"> · 未确认同一机位</span></p>
        <p v-if="reference.scene || reference.group">{{ [reference.scene, reference.group && '同景组 ' + reference.group].filter(Boolean).join(' · ') }}</p>
        <p v-if="reference.settings">原片拍摄参数 · {{ reference.settings }}</p>
        <p>{{ reference.date || '拍摄日期未知' }} ·
          <a :href="reference.url" :title="reference.title" target="_blank" rel="noopener noreferrer">{{ reference.author }}</a>
          · <a :href="reference.licenseUrl" target="_blank" rel="noopener noreferrer">{{ reference.license }}</a>
        </p>
      </template>
      <p v-else>自选照片 · {{ current?.file?.name }} · 仅本页可见，请自行核对站位与朝向</p>
      <button v-if="panoramaFor(selected)" class="at-spot" @click="emit('panorama', selected)">
        <Rotate3d />进入本机位 360° 全景
      </button>
    </article>
    <template v-else-if="selected">
      <OnlinePanorama :spot="selected" />
      <p>「{{ selected.name }}」暂无站内实拍照片，可从机位详情导入本地全景或照片。</p>
    </template>
    <p v-else>浏览其他地点会保留地图选点和拍摄时间。</p>
    <section>
      <h3><Rotate3d />{{ selected ? '机位附近的 360° 全景' : '本地 360° 全景（' + panoramas.length + '）' }}</h3>
      <p v-if="selected && !panoramasShown.length">
        机位周边 {{ panoramaRadiusKm }} 公里内暂无同省市的本地全景实拍。
      </p>
      <div v-else class="places">
        <button v-for="{spot:s, km} in panoramasShown" :key="s.id" @click="emit('panorama', s)">
          <span>{{ s.region }}</span>{{ s.name }}{{ panoramaFor(s).file ? ' · 自选' : '' }}
          <small v-if="km != null">距机位直线约 {{ km < 1 ? Math.round(km*1000) + ' 米' : km.toFixed(1) + ' 公里' }}</small>
        </button>
      </div>
    </section>
    <section v-if="!selected && onlineSpots.length">
      <h3><Rotate3d />景区在线全景（{{ onlineSpots.length }}）</h3>
      <p class="external-notice">点击「站内看」直接浏览，关闭后回到这里。标有「新标签页」的作品在原站打开。在线全景需要联网。</p>
      <div class="places">
        <OnlinePanorama v-for="s in onlineSpots" :key="s.id" :spot="s" directory />
      </div>
    </section>
    <section v-if="!selected">
      <h3><Camera />实拍照片（{{ photos.length }} 个机位 · {{ photoCount }} 张）</h3>
      <div class="places">
        <button v-for="{spot:s,count} in photos" :key="s.id" @click="selectedId = s.id">
          <span>{{ s.region }}</span>{{ s.name }}{{ localPhotos.has(s.id) ? ' · 自选' : '' }}
          <small v-if="count > 1">{{ count }} 张照片</small>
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
header button,h3,.at-spot { display:flex; align-items:center; gap:6px; color:var(--gold) }
.at-spot { padding:10px 0 }
.external-notice { margin-bottom:10px; line-height:1.5 }
article .online-panorama { margin:8px 0 }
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
