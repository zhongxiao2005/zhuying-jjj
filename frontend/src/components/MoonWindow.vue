<script setup>
import { computed } from 'vue'
import { clock, dateLabel } from '../time.js'
import { moonPlan } from '../moonPlan.js'

const props = defineProps({ forecast:Object, start:Number, ms:Number })
const emit = defineEmits(['seek'])
const plan = computed(() => moonPlan(props.forecast,props.start))
const within = computed(() => plan.value.windows.some(w => w.a <= props.ms && props.ms <= w.b))
</script>

<template>
  <details class="moon-window">
    <summary>月升落 · 无月黑夜 {{ plan.windows.length }} 段 <span v-if="within">当前在时段内</span></summary>
    <p v-if="!plan.windows.length">时间轴内没有同时满足天黑和月亮落下的时段。</p>
    <button class="dark" v-for="w in plan.windows" :key="w.a" type="button" title="跳至无月黑夜中点"
      :aria-pressed="ms >= w.a && ms <= w.b" @click="emit('seek',w.target)">{{ w.label }}　›</button>
    <div class="events">
      <button v-for="e in plan.events" :key="e.ms" type="button" @click="emit('seek',e.ms)">
        {{ dateLabel(e.ms) }} {{ e.kind === 'rise' ? '月升' : '月落' }} {{ clock(e.ms) }}
      </button>
    </div>
    <p>太阳高度不高于 −18° 且月心低于地平线。点击时段跳到中点。月升落按机位处月心几何高度估算，已修正视差，未计折射、月面半径与山脊。云量和地面灯光仍会影响拍摄。</p>
  </details>
</template>

<style scoped>
.moon-window { font-size:12px; color:var(--muted); line-height:1.65; margin-top:8px }
summary { cursor:pointer; color:var(--blue) }
summary span,[aria-pressed=true] { color:var(--gold) }
button { font-size:inherit; color:inherit; border:1px solid var(--line); border-radius:6px; padding:5px 7px }
button:hover { color:var(--gold) }
.dark { display:block; width:100%; margin:5px 0 }
.events { display:flex; gap:4px; flex-wrap:wrap; margin:6px 0 }
.events button { flex:1 0 120px }
</style>
