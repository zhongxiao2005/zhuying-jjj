<script setup>
import { ref } from 'vue'
import { Download } from '@lucide/vue'
import { drawPlanCard, planCardData } from '../planCard.js'

const props = defineProps({ draft:Object, forecast:Object })
const busy = ref(false)
const notice = ref('')

async function download() {
  if (!props.draft || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const data = planCardData(props.draft, props.forecast)
    const canvas = document.createElement('canvas')
    drawPlanCard(canvas, data)
    const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!image) throw Error()
    const link = document.createElement('a')
    const url = URL.createObjectURL(image)
    try {
      link.href = url
      link.download = data.filename
      link.click()
      notice.value = '已生成 PNG，请查看浏览器下载记录。'
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    }
  } catch {
    notice.value = '导出失败，请检查机位和时间或更换浏览器重试。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="draft" class="plan-card">
    <button type="button" :disabled="busy" aria-label="导出拍摄卡" @click="download">
      <Download />{{ busy ? '正在生成…' : '导出拍摄卡' }}
    </button>
    <span role="status">{{ notice || '本地生成 PNG，隐藏坐标与自建名称。' }}</span>
  </div>
</template>

<style scoped>
.plan-card { display:flex; gap:4px 12px; align-items:center; flex-wrap:wrap; margin-top:8px }
button { display:flex; gap:6px; align-items:center; color:var(--blue); padding:5px 0 }
span { font-size:12px; color:var(--muted) }
</style>
