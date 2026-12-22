<script setup>
import { computed } from 'vue'
import { ExternalLink } from '@lucide/vue'
import { onlinePanorama } from '../preview/fieldNotes.js'

const props = defineProps({ spot:{type:Object, required:true}, directory:Boolean })
const item = computed(() => onlinePanorama(props.spot))
</script>

<template>
  <a v-if="item" class="online-panorama" :href="item.url" target="_blank" rel="noopener noreferrer">
    <span class="heading">
      <strong><ExternalLink aria-hidden="true" />景区在线全景<span v-if="directory"> · {{ spot.name }}</span></strong>
      <span>外站 720云 · 新标签页</span>
    </span>
    <span class="work">{{ item.title }} · {{ item.author }}</span>
    <span>{{ item.relation }} · 未确认同一机位</span>
    <span>限时试看，继续观看可能需手机扫码看广告或付费。</span>
    <span v-if="!directory">{{ item.note }} {{ item.checked }} 查证</span>
  </a>
</template>

<style scoped>
.online-panorama {
  display:flex; flex-direction:column; gap:3px; padding:8px 10px;
  color:var(--muted); border:1px solid var(--line); border-radius:9px;
  background:#43ceff0a; text-decoration:none; font-size:12px; line-height:1.45; overflow-wrap:anywhere;
}
.online-panorama:hover,.online-panorama:focus-visible { border-color:var(--blue) }
.heading { display:flex; align-items:center; justify-content:space-between; gap:2px 8px; flex-wrap:wrap; color:var(--blue) }
strong { font-size:14px; font-weight:600 }
svg { width:15px; height:15px; vertical-align:-2px; margin-right:5px }
.work { color:white; font-size:13px }
</style>
