<script setup>
import { ref } from 'vue'
defineProps({ forecast: Object })
defineEmits(['query'])
const consent = ref(null)
</script>

<template>
  <details ref="consent" v-if="forecast?.source !== 'loading' && !forecast?.reloading" class="private-weather">
    <summary>{{ forecast?.oneOff ? '本次在线查询范围' : '查询附近天气' }}</summary>
    <p>仅本次向 Open-Meteo 提供保留两位小数的经纬度。天气网格可能偏离机位，名称和照片留在本机。</p>
    <button class="btn" @click="consent.open = false; $emit('query')">允许本次查询</button>
  </details>
</template>

<style scoped>
.private-weather { font-size:12px; line-height:1.6; color:var(--muted) }
summary { cursor:pointer; color:var(--blue) }
button { border:1px solid var(--line); color:var(--gold); font-size:12px; padding:5px 8px }
</style>
