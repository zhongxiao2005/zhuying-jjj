<script setup>
import { computed, ref, watch } from 'vue'
import { ExternalLink, Rotate3d } from '@lucide/vue'
import { onlinePanorama, panoramaSource } from '../preview/fieldNotes.js'
import OnlinePanoramaViewer from './OnlinePanoramaViewer.vue'

const props = defineProps({ spot:{type:Object, required:true}, directory:Boolean })
const emit = defineEmits(['view'])
const item = computed(() => onlinePanorama(props.spot))
const source = computed(() => panoramaSource(item.value?.url))
const viewing = ref(false)
watch([() => props.spot.id, () => item.value?.url], () => { viewing.value = false })

function visit(event) {
  emit('view')
  // 原生链接保留键盘访问、复制链接和 Ctrl/Cmd 单击在新标签页打开的能力。
  if (!source.value.inline) return
  event.preventDefault()
  viewing.value = true
}
</script>

<template>
  <a v-if="item" class="online-panorama" :href="item.url" target="_blank" rel="noopener noreferrer"
    :aria-haspopup="source.inline ? 'dialog' : undefined" @click.exact="visit">
    <span class="heading">
      <strong><Rotate3d aria-hidden="true" />{{ directory ? spot.name : '景区在线全景' }}</strong>
      <span class="action">{{ source.inline ? '站内看' : '新标签页' }}<ExternalLink v-if="!source.inline" aria-hidden="true" /></span>
    </span>
    <span class="work">{{ item.title }}</span>
    <span>{{ directory ? spot.region + ' · ' : '' }}{{ source.name }} · {{ item.author }}</span>
    <span>{{ item.relation }} · 未确认同一机位</span>
    <span>{{ item.note }}<template v-if="!directory"> {{ item.checked }} 查证</template></span>
  </a>
  <OnlinePanoramaViewer v-if="viewing && source?.inline" :item="item" :provider="source.name"
    :spot-name="spot.name" @close="viewing = false" />
</template>

<style scoped>
.online-panorama {
  display:flex; flex-direction:column; gap:3px; padding:8px 10px;
  color:var(--muted); border:1px solid var(--line); border-radius:9px;
  background:#43ceff0a; text-decoration:none; font-size:12px; line-height:1.45; overflow-wrap:anywhere;
}
.online-panorama:hover,.online-panorama:focus-visible { border-color:var(--blue) }
.heading { display:flex; align-items:center; justify-content:space-between; gap:2px 8px; flex-wrap:wrap; color:var(--blue) }
.action { display:inline-flex; align-items:center; gap:4px; color:var(--gold) }
.action svg { margin:0; width:13px; height:13px }
strong { font-size:14px; font-weight:600 }
svg { width:15px; height:15px; vertical-align:-2px; margin-right:5px }
.work { color:white; font-size:13px }
</style>
