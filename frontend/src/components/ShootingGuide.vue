<script setup>
import { computed } from 'vue'
import { reviewedNotes } from '../preview/fieldNotes.js'
import { framingHint, guideSources } from '../shootingGuide.js'
import { clock, dateLabel } from '../time.js'

const props = defineProps({ spot:Object, ms:Number, forecast:Object })
const notes = computed(() => reviewedNotes(props.spot))
const guide = computed(() => notes.value?.guide)
const sources = computed(() => guideSources(guide.value))
const light = computed(() => framingHint(props.ms, props.forecast))
const fields = [
  ['difficulty','抵达难度'], ['precautions','天气与现场提醒'],
  ['themes','题材'], ['seasons','季节'], ['light','时段与光线'], ['composition','站位与构图'],
  ['lens','建议焦段与画幅'], ['exposure','曝光建议'], ['note','备注'],
]
</script>

<template>
  <details class="more shooting-guide">
    <summary>机位介绍与拍摄建议<span v-if="guide"> · {{ guide.access ? '开放限制' : '取景参考' }}</span></summary>
    <p v-if="spot.description">{{ spot.description }}</p>
    <div class="guide-light" role="group" aria-label="所选时刻取景参考">
      <strong>{{ dateLabel(ms) }} {{ clock(ms) }} · 取景参考</strong>
      {{ light }}
    </div>
    <section v-if="guide" class="guide-reviewed" aria-label="已审核摄影攻略">
      <p><strong>摄影攻略 · 景区参考 · {{ notes.reviewed_on }} 已审核</strong></p>
      <template v-if="guide.access">
        <p><b>路线与开放限制</b> {{ guide.access }}</p>
        <p class="access-notice">开放信息于 {{ guide.checked }} 查证，不代表今天开放。出发前请核对管理方最新公告。</p>
      </template>
      <p v-else class="access-notice">景观资料于 {{ guide.checked }} 查证，开放时间和现场通行条件待核实。</p>
      <ul v-if="sources.length" class="sources" aria-label="攻略查证来源">
        <li v-for="source in sources" :key="source.url">
          <a :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.label }}</a>
        </li>
      </ul>
      <template v-for="[key,label] in fields" :key="key">
        <p v-if="guide[key] && (key !== 'difficulty' || guide.access)"><b>{{ label }}</b> {{ guide[key] }}</p>
      </template>
      <p>构图和方向以文中取景处为准。焦段和曝光仅作建议，实拍参数以原片记录为准。</p>
    </section>
    <template v-else>
      <p v-if="!spot.description">尚未录入机位介绍。</p>
      <p v-if="spot.is_custom" class="guide-own">抵达难度 {{ spot.difficulty || '未标注' }}（创建者填写）</p>
      <p v-else class="guide-pending">摄影攻略待核实。档案默认抵达难度 {{ spot.difficulty || '未标注' }}。</p>
      <p>系统默认参考 · 适合季节 {{ spot.best_seasons || '未标注' }} · 推荐镜头 {{ spot.recommended_lens || '未标注' }}</p>
    </template>
  </details>
</template>

<style scoped>
summary, a { color:var(--blue); cursor:pointer }
p, .guide-light { margin:5px 0 0; line-height:1.6; overflow-wrap:anywhere }
strong { display:block; color:white; font-weight:500 }
b { color:var(--blue); font-weight:500 }
.guide-pending, .access-notice { color:var(--gold) }
.sources { display:grid; gap:4px; list-style:none; margin:6px 0; padding:0; line-height:1.6; overflow-wrap:anywhere }
</style>
