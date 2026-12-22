<script setup>
import { computed } from 'vue'
import { siteReview } from '../preview/fieldNotes.js'
import { guideSources } from '../shootingGuide.js'

const props = defineProps({ spot:{type:Object,required:true} })
const review = computed(() => siteReview(props.spot))
const terrain = computed(() => review.value?.terrain)
const sources = computed(() => guideSources({additional_sources:review.value?.sources}))
const distance = m => m < 1000 ? Math.round(m) + ' 米' : (m/1000).toFixed(2) + ' km'
</script>

<template>
  <details v-if="review" class="site-review">
    <summary>站位{{ review.status }} · {{ terrain ? '地形可能遮挡' : terrain === null ? '目标有冲突' : '遮挡情况待核实' }}</summary>
    <p><b>站位</b> {{ review.station_note }}</p>
    <p><b>目标</b> {{ review.target_note }}</p>
    <template v-if="terrain">
      <p><b>候选目标 · {{ terrain.candidate_name }}</b> 距示例点约 {{ distance(terrain.distance_m) }}，真北顺时针方位 {{ terrain.azimuth_deg.toFixed(1) }}°。</p>
      <p>距示例点约 {{ distance(terrain.obstruction_distance_m) }} 处，地形可能高出视线 {{ Math.abs(terrain.min_clearance_m).toFixed(1) }} 米。</p>
      <p>按查证时的示例点与候选点做地形模型静态估算。相机离地 1.65 米，目标取地面。未经现场实测，不参与手选目标计算。</p>
    </template>
    <p v-else-if="terrain === null">目标未确定，暂不估算遮挡。</p>
    <p><b>通行提醒</b> {{ review.access_note }}</p>
    <p>{{ review.checked }} 查证</p>
    <a v-for="source in sources" :key="source.url" :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.label }}</a>
  </details>
</template>

<style scoped>
.site-review { min-width:0; color:var(--muted); font-size:12px; line-height:1.6; overflow-wrap:anywhere }
summary { color:var(--gold); cursor:pointer }
p { margin-top:5px }
b,a { color:var(--blue); font-weight:500 }
a { display:block; padding:3px 0 }
</style>
