<script setup>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Download, Maximize2, ImagePlus, X } from '@lucide/vue'
import { beijing, clock, dateLabel } from '../time.js'
import { isFresh, weatherAt } from '../forecast.js'
import { sunlight, directionAt } from '../solar.js'
import { terrainAt } from '../horizon.js'
import { references, localPhotos, photoLocation } from '../preview/photos.js'
import { hasPanorama } from '../preview/panoramas.js'

const props = defineProps({ spot:Object, ms:Number, forecast:Object, showDemo:Boolean })
const expanded = defineModel('expanded',{default:false})
const thumb = ref(null), large = ref(null), chooser = ref(null)
const original = ref(false), crop = ref(1), error = ref(false)
const frame = ref(null), revision = ref(0)
const file = shallowRef(null)
const photo = computed(() => file.value ? null : references.get(props.spot.id))
const hasImage = computed(() => Boolean(file.value || photo.value))
const ready = computed(() => frame.value?.id === revision.value)
const timeText = computed(() => dateLabel(props.ms)+' '+clock(props.ms))
const scope = computed(() => {
  if (file.value) return '本地实拍 · 位置和朝向由你核对'
  return photo.value?.scope + ' · ' + photoLocation(props.spot.id)
})
const caption = computed(() => original.value ? '实拍原片' : '实拍底片 · 时刻模拟')
const cloudSource = computed(() => {
  if (isFresh(props.forecast)) return '采用网格预报云量'
  if (props.showDemo && props.forecast?.source === 'sample') return '采用示例云量'
  return '未计入云量'
})

let worker, busy, pending, sequence=0, raf
function send() {
  if (busy || !pending) return
  busy = pending.id
  worker.postMessage(pending)
  pending = null
}
function paint(canvas,bitmap) {
  if (!canvas || !bitmap) return
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d').drawImage(bitmap,0,0)
}
function receive({data}) {
  const {bitmap, ...info} = data
  if (busy === info.id) busy = 0
  if (info.id === revision.value) {
    error.value = Boolean(info.error)
    if (bitmap) {
      paint(thumb.value,bitmap)
      paint(large.value,bitmap)
      frame.value = info
    }
  }
  bitmap?.close()
  send()
}
function redraw() {
  const id = ++revision.value
  if (!hasImage.value) {
    pending = null
    return
  }
  if (!worker) {
    worker = new Worker(new URL('../preview/photo.worker.js',import.meta.url),{type:'module'})
    worker.onmessage = receive
    worker.onerror = () => { error.value=true; busy=0 }
  }
  const weather = weatherAt(props.spot, props.ms, props.forecast)
  if (cloudSource.value === '未计入云量') weather.cloud = 0
  if (!(directionAt('moon', props.ms, props.forecast)?.elevation > 0)) weather.moon = 0
  const {id: spotId, lng, lat} = props.spot
  const fallbackDEM = photo.value && ['offline','sample'].includes(props.forecast?.source) && !props.forecast.terrain
  pending = {
    id, spot: { id: spotId, lng, lat }, terrain: terrainAt(props.ms, props.forecast),
    fallbackDEM: !!fallbackDEM,
    sun: sunlight(props.spot, props.ms, props.forecast),
    weather,
    sourceKey:sequence + '/' + !!fallbackDEM, file:file.value, original:original.value, crop:crop.value, w:expanded.value?1440:570,
  }
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(send)
}
function reset() {
  ++sequence
  frame.value=null
  error.value=false
  file.value=localPhotos.get(props.spot.id) ?? null
  original.value=false
  crop.value=1
  if (!hasImage.value) expanded.value=false
  for (const canvas of [thumb.value,large.value]) if (canvas) canvas.width=canvas.width
  redraw()
}
watch(() => props.spot, reset, {immediate:true})
watch([() => props.ms,() => props.forecast,cloudSource,original,crop,expanded], redraw, {flush:'post'})
watch(expanded, open => { if(open) paint(large.value, thumb.value) },{flush:'post'})
onBeforeUnmount(()=>{cancelAnimationFrame(raf);worker?.terminate()})

function choose(event) {
  const selected = event.target.files?.[0]
  if (selected) {
    localPhotos.set(props.spot.id,selected)
    reset()
  }
  event.target.value=''
}
function restore() {
  localPhotos.delete(props.spot.id)
  reset()
}
function save() {
  if (!ready.value) return
  const meta = photo.value
  const lines = [
    props.spot.name + ' · ' + caption.value + (original.value ? '' : ' · ' + beijing(props.ms).slice(0,16).replace('T',' ')+' 北京时间'),
    scope.value + ' · ' + (original.value ? '原片色彩' : '模拟曝光与色温，' + cloudSource.value) + ' · 裁切 '+crop.value+'×',
  ]
  if (meta) lines.push(meta.title+' / '+meta.author+' / '+meta.date, decodeURI(meta.url),
    '来源及改编许可 '+meta.license+' · '+meta.licenseUrl)
  const img=large.value, out=document.createElement('canvas')
  out.width=Math.max(1080,img.width)
  const h=Math.round(img.height*out.width/img.width)
  out.height=h+lines.length*27+26
  const ctx=out.getContext('2d')
  ctx.fillStyle='#0b1422'
  ctx.fillRect(0,0,out.width,out.height)
  ctx.drawImage(img,0,0,out.width,h)
  ctx.fillStyle='#f4f6fa'
  ctx.font='17px sans-serif'
  lines.forEach((text,i)=>ctx.fillText(text,18,h+30+i*27,out.width-36))
  const link=document.createElement('a')
  link.download=props.spot.name+'-'+caption.value+(original.value?'':'-'+clock(props.ms).replace(':',''))+'.jpg'
  link.href=out.toDataURL('image/jpeg',0.95)
  link.click()
}
</script>

<template>
  <div class="photo">
    <input hidden ref="chooser" type="file" accept="image/jpeg,image/png,image/webp" @change="choose">
    <button v-if="hasImage && !error" class="thumbnail" aria-label="放大实拍取景" @click="expanded=true">
      <canvas ref="thumb" width="540" height="304"></canvas>
      <span>{{ frame ? caption : '读取实拍中' }} <Maximize2 /></span>
    </button>
    <p v-else-if="error || !hasPanorama(spot)">{{ error ? '照片读取失败，请重新选择' : '该位置暂无已核实的地面实拍' }}</p>
    <div class="row source">
      <span v-if="photo">{{ photo.date }} · {{ photoLocation(spot.id) }}</span>
      <button v-else-if="file" @click="restore">移除自选照片</button>
      <span v-else>{{ hasPanorama(spot) ? '单张照片 · 时刻模拟' : '仅保留在当前页面' }}</span>
      <button @click="chooser.click()"><ImagePlus />选本地照片</button>
    </div>
  </div>
  <Teleport to="body">
    <section v-if="expanded && hasImage" class="glass viewfinder" aria-label="实拍取景">
      <div class="row title">
        <strong>{{ spot.name }}</strong><span>{{ original ? (photo?.date || '本地原片') : timeText }}</span>
        <button :disabled="!ready" @click="save"><Download />保存</button>
        <button aria-label="收起实拍取景" @click="expanded=false"><X /></button>
      </div>
      <canvas ref="large" aria-label="实拍取景画面"></canvas>
      <div class="controls">
        <button :aria-pressed="!original" @click="original=false">时刻模拟</button>
        <button :aria-pressed="original" @click="original=true">实拍原片</button>
        <span>裁切</span>
        <button v-for="x in [1,1.5,2]" :key="x" :aria-pressed="crop===x" @click="crop=x">{{ x }}×</button>
      </div>
      <p v-if="!original && frame">所选点太阳方位 {{ frame.sunAz.toFixed(1) }}° · 高度 {{ frame.sunAlt.toFixed(1) }}°
        <span v-if="frame.blocked != null"> · {{ frame.blocked ? '预计山体遮日' : '未发现山体遮日' }}</span>
      </p>
      <p>{{ scope }}</p>
      <small v-if="photo">
        <a :href="photo.url" :title="photo.title" target="_blank" rel="noopener noreferrer">{{ photo.author }} · {{ photo.date }} 原片</a>
        · <a :href="photo.licenseUrl" target="_blank" rel="noopener noreferrer">{{ photo.license }}</a>
        · 原片与调色图沿用相同许可
      </small>
      <small v-else>仅在本机使用自选照片</small>
      <small v-if="!original">{{ cloudSource }}。仅模拟明暗和色温，保留原片季节、朝向、云形与光源位置。{{ frame?.dem ? '山脊估算基于 Mapzen 高程。' : '' }}</small>
    </section>
  </Teleport>
</template>

<style scoped>
.photo { margin:10px 0 }
.thumbnail { position:relative; display:block; width:100% }
canvas { display:block; width:100%; object-fit:contain; border-radius:8px; background:#040913 }
.thumbnail canvas { height:155px; object-fit:cover }
.thumbnail span { position:absolute; bottom:0; left:0; right:0; display:flex; align-items:center; justify-content:space-between; padding:15px 9px 7px; background:linear-gradient(transparent,#000a); color:#fff; font-size:12px }
.source { margin-top:6px; font-size:11px; color:var(--muted) }
.source button,.viewfinder button { display:inline-flex; align-items:center; gap:4px }
.source svg { width:14px; height:14px }
.viewfinder {
 position:fixed; z-index:6; left:calc(50% - 32px); top:calc((100dvh + var(--top) - var(--bottom))/2);
 transform:translate(-50%,-50%); width:min(1100px,100vw - 622px); max-height:calc(100dvh - var(--top) - var(--bottom));
 padding:14px; font-size:13px; overflow:auto; overscroll-behavior:contain;
}
.viewfinder canvas { width:auto; max-width:100%; height:auto; margin:auto; max-height:max(160px,100dvh - 488px) }
.title { margin-bottom:10px }
.title strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:auto }
.title>* { white-space:nowrap }
.controls { display:flex; gap:6px; align-items:center; margin:10px 0; flex-wrap:wrap }
.controls span { margin-left:auto; color:var(--muted) }
.controls button { padding:4px 8px; border:1px solid var(--line); border-radius:6px }
.controls [aria-pressed=true] { color:var(--gold); border-color:var(--gold) }
.viewfinder p { font-size:12px; margin-bottom:3px }
small { display:block; color:var(--muted); font-size:11px; overflow-wrap:anywhere }
small a { color:var(--blue) }
@media(max-width:1120px) {
 .viewfinder { width:min(100vw - 22px,810px); left:50% }
}
@media(max-width:550px) {
 .viewfinder { padding:10px; font-size:12px }
 .controls { gap:4px }
 .controls button { padding:4px }
 .viewfinder button { min-height:30px }
 .title { gap:6px }
}
</style>
