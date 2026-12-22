<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { alignmentAt, exactDirectionAt } from '../alignment.js'
import { frameGeometry, projectDirection } from '../framing.js'
import { beijing } from '../time.js'

const props = defineProps({
  spot:Object, target:Object, profile:Object, bearing:Number, ms:Number, forecast:Object, distance:Number,
})
const emit = defineEmits(['sector'])
const lens = defineModel('lens')
const open = ref(false)
const crop = ref(1)
const portrait = ref(false)
const focal = ref(35)
watch(lens, value => {
  open.value = !!value
  if (!value) return
  crop.value = value.crop
  portrait.value = value.portrait
  focal.value = value.focal
}, {immediate:true})
const frame = computed(() => props.target && !props.target.approximate ? frameGeometry({
  bearing:props.bearing, elevation:props.profile?.target_elevation_deg, distance:props.distance,
  focal:focal.value, crop:crop.value, portrait:portrait.value,
}) : null)

watch([open, frame], ([active, projection]) => {
  if (!projection) open.value = false
  // 折叠只关闭地图扇形。改目标时由上层清除镜头设置。
  if (!active || !projection) return emit('sector', null)
  if (lens.value?.focal !== focal.value || lens.value.crop !== crop.value || lens.value.portrait !== portrait.value)
    lens.value = {focal:focal.value, crop:crop.value, portrait:portrait.value}
  const { bearing, fov, distance } = projection
  emit('sector', { bearing, fov, distance })
}, {immediate:true})
onBeforeUnmount(() => { if (open.value) emit('sector', null) })

const bodies = computed(() => {
  if (!open.value || !frame.value) return []
  const current = alignmentAt(props.spot, props.target, props.ms, props.forecast, props.bearing)
  return ['sun','moon'].map(body => {
    // 长焦视场窄，逐小时近似可能偏出整个画面。轨迹不全时不给出位置。
    const track = exactDirectionAt(body, props.ms, props.forecast)
    const point = projectDirection(frame.value, track)
    const name = body === 'sun' ? '太阳' : '月亮'
    if (!point) return {body, name, text:'缺少精细轨迹'}
    const terrain = current?.[body]?.terrainStatus
    const visibility = track.elevation <= 0 ? '中心在地平线下'
      : terrain === 'blocked' ? '可能受山脊遮挡' : terrain === 'visible' ? '高于山脊' : '山脊待核对'
    return { body, name, point, text:point.position + ' · ' + visibility }
  })
})
const markers = computed(() => bodies.value.filter(b => b.point?.inside))
const percent = value => value * 100 + '%'
const length = value => value >= 1000 ? (value / 1000).toFixed(2) + ' km' : value.toFixed(value < 1 ? 2 : 1) + ' m'
</script>

<template>
  <details v-if="frame" class="framing" :open="open" @toggle="open = $event.currentTarget.open">
    <summary>镜头取景 · {{ focal }} mm · {{ portrait ? '竖构图' : '横构图' }}</summary>
    <div class="frame-options">
      <select v-model="crop" aria-label="相机画幅">
        <option :value="1">全画幅</option>
        <option :value="1.5">APS-C 1.5×</option>
      </select>
      <select v-model="portrait" aria-label="构图方向">
        <option :value="false">横构图</option>
        <option :value="true">竖构图</option>
      </select>
    </div>
    <label>焦距 {{ focal }} mm
      <input v-model.number="focal" type="range" min="14" max="400" step="1" aria-label="镜头焦距">
    </label>
    <div class="focal-steps">
      <button v-for="n in [14,24,35,50,85,135,200,400]" :key="n" :aria-pressed="n === focal"
        :aria-label="n + ' 毫米'" @click="focal = n">{{ n }}</button>
    </div>
    <p>{{ beijing(ms).slice(0,16).replace('T',' ') }} · 目标顶部居中</p>
    <div class="viewfinder" role="img" aria-label="目标顶部与日月中心的相对位置"
      :style="{ aspectRatio:portrait ? '2 / 3' : '3 / 2', width:portrait ? '65%' : '100%' }">
      <i v-if="frame.horizonY >= 0 && frame.horizonY <= 1" class="level" :style="{top:percent(frame.horizonY)}"/>
      <i class="center"/>
      <i v-for="b in markers" :key="b.body" :class="['marker', b.body]"
        :style="{ left:percent(b.point.x), top:percent(b.point.y) }"/>
    </div>
    <p v-for="b in bodies" :key="b.body"><span :class="b.body">● {{ b.name }}</span> · {{ b.text }}</p>
    <p>水平 {{ frame.fov.toFixed(2) }}° · 垂直 {{ frame.vertical.toFixed(2) }}°<br>
      目标处约宽 {{ length(frame.width) }} × 高 {{ length(frame.height) }}</p>
    <p v-if="profile.status !== 'likely_clear' || profile.transition_conflict" class="caution">{{
      profile.status === 'blocked' ? '目标可能被沿途地形遮挡。' : '目标通视待核对。'
    }}</p>
    <p>白圈是目标顶部，虚线为零度地平线，彩点只标天体中心。按理想镜头估算垂直于光轴的覆盖范围，地图扇形仅示意水平方向。未叠加到未定向实景，未计建筑、树木及天气。</p>
  </details>
</template>

<style scoped>
summary { color:var(--blue); cursor:pointer; padding:4px 0 }
p { margin:5px 0; line-height:1.5 }
.frame-options,label,.focal-steps { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
select { flex:1 0 auto; width:auto; background:var(--panel,#132030); border:1px solid var(--line); border-radius:6px; color:white; font:inherit; padding:5px }
label { margin-top:5px }
input { flex:1 0 80px; width:auto; min-width:0; accent-color:var(--gold) }
.focal-steps { gap:2px }
button { flex:1; color:var(--blue); padding:4px 2px; border-radius:4px }
button[aria-pressed=true] { color:var(--gold); background:#ffffff12 }
.viewfinder { margin:6px auto; position:relative; border:1px solid #8494a8; overflow:hidden; background-color:#09131e;
  background-image:linear-gradient(90deg,#ffffff22 1px,transparent 1px),linear-gradient(#ffffff22 1px,transparent 1px);
  background-size:calc(100% / 3) calc(100% / 3) }
.level { position:absolute; width:100%; left:0; border-top:1px dashed #acbdd3 }
.marker,.center { position:absolute; transform:translate(-50%,-50%); border-radius:50%; display:block }
.center { width:18px; height:18px; border:1px solid white; left:50%; top:50% }
.marker { width:9px; height:9px; background:currentColor }
.sun,.caution { color:var(--gold) }
.moon { color:var(--blue) }
</style>
