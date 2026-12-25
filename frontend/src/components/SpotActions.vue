<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { planURL } from '../planLink.js'
import { regionWarning, siteReview } from '../preview/fieldNotes.js'
const props = defineProps({ spot: Object, plan: Object, online:Boolean })
defineEmits(['edit'])
const coordinates = computed(() => props.spot.lng.toFixed(6) + ',' + props.spot.lat.toFixed(6))
const copied = ref('')
const manual = ref('')
const navigating = ref(false)
const review = computed(() => siteReview(props.spot))
const regionNote = computed(() => regionWarning(props.spot))
let timer
async function copy(value, message) {
  clearTimeout(timer)
  manual.value = ''
  try {
    await navigator.clipboard.writeText(value)
    copied.value = message
  } catch {
    manual.value = value
    copied.value = '可选中下方内容手动复制'
  }
  timer = setTimeout(() => { copied.value = '' }, 4000)
}
onBeforeUnmount(() => clearTimeout(timer))
// 打开前提示坐标会发送至外部地图。仅传 WGS84 坐标，不附带名称、简介或照片。
function navigate() {
  window.open('https://uri.amap.com/navigation?to=' + coordinates.value +
    '&mode=car&coordinate=wgs84&callnative=0&src=zhuying', '_blank', 'noopener,noreferrer')
  navigating.value = false
}
</script>

<template>
  <div class="spot-actions">
    <button :title="'经度,纬度 · WGS84 · ' + coordinates" @click="copy(coordinates,'已复制经度、纬度（WGS84）')">复制坐标</button>
    <button v-if="!spot.temporary" title="用于本机或访问同一服务的设备"
      @click="copy(planURL(plan),'已复制本地计划链接，需访问同一服务')">复制计划</button>
    <button @click="navigating = !navigating" :aria-expanded="navigating">高德导航</button>
    <button v-if="spot.is_custom" :disabled="!online" @click="$emit('edit')">编辑机位</button>
    <span v-if="copied" role="status">{{ copied }}</span>
    <input v-if="manual" readonly aria-label="待复制内容" :value="manual" @focus="$event.target.select()">
    <div v-if="navigating" class="confirm">
      <span>将向高德地图提供此处坐标。机位可能偏离可通行道路，请核对目的地。</span>
      <span v-if="regionNote" class="access-note">{{ regionNote }}</span>
      <span v-if="spot.station?.needs_check">该点海拔待核对。导航目的地是所选坐标，可能与同名山顶或观景台相距较远。</span>
      <span v-if="review" class="access-note">站位{{ review.status }} · {{ review.access_note }}（{{ review.checked }} 查证）</span>
      <span v-else-if="!online && !spot.is_custom && !spot.temporary" class="access-note">未取得通行核查资料。请先查当日开放公告，勿按示例坐标直接进山。</span>
      <button @click="navigate">打开高德地图</button>
      <button @click="navigating = false">取消</button>
    </div>
  </div>
</template>

<style scoped>
.spot-actions { display:flex; gap:10px; flex-wrap:wrap; color:var(--blue); font-size:12px }
.spot-actions button:hover { color:var(--gold) }
.spot-actions span { width:100%; color:var(--muted); line-height:1.5 }
.confirm { display:flex; flex-wrap:wrap; gap:8px; border:1px solid var(--line); padding:8px; border-radius:8px }
.confirm .access-note { color:var(--gold); overflow-wrap:anywhere }
</style>
