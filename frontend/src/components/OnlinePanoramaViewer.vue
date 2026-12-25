<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ExternalLink, RefreshCw, X } from '@lucide/vue'

defineProps({ item:{type:Object,required:true}, provider:String, spotName:String })
const emit = defineEmits(['close'])
const dialog = ref(null)
const attempt = ref(0)
const status = ref('')

// 跨域页面 load 不代表全景已渲染。始终提供重试和原站入口，不读取或改写第三方内容。
watch(attempt, (_, __, cleanup) => {
  status.value = '正在连接…'
  const timer = setTimeout(() => {
    if (status.value) status.value = '连接较慢，可重试或打开原站'
  }, 12000)
  cleanup(() => clearTimeout(timer))
}, { immediate:true })
onMounted(() => dialog.value.showModal())
onBeforeUnmount(() => dialog.value.close())
</script>

<template>
  <Teleport to="body">
    <dialog class="glass online-viewer" ref="dialog" :aria-label="spotName + ' · 在线全景'"
      @keydown.esc.stop.prevent="emit('close')" @cancel.prevent="emit('close')">
      <header>
        <div class="identity">
          <h2>{{ spotName }}</h2>
          <p>{{ provider }} · {{ item.author }}</p>
        </div>
        <button type="button" @click="attempt++" aria-label="重新加载全景" title="重新加载全景"><RefreshCw /></button>
        <a :href="item.url" target="_blank" rel="noopener noreferrer"><ExternalLink />打开原站</a>
        <button type="button" autofocus aria-label="关闭在线全景" title="关闭在线全景" @click="emit('close')"><X /></button>
      </header>
      <iframe :key="attempt" :src="item.url" :title="item.title" referrerpolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin" allow="fullscreen; autoplay 'none'; camera 'none'; microphone 'none'; geolocation 'none'"
        @load="status = ''"></iframe>
      <footer>
        <span v-if="status" role="status">{{ status }}</span>
        {{ item.relation }} · 未确认同一机位。{{ item.note }}
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.online-viewer {
  color:inherit; background:#0c1725; width:min(1360px,96vw); height:min(920px,94dvh);
  max-width:none; max-height:none; padding:0; overflow:hidden;
}
.online-viewer[open] { display:grid; grid-template-rows:auto minmax(0,1fr) auto }
.online-viewer::backdrop { background:#02060bd9 }
header,footer { padding:8px clamp(10px,1.5vw,20px) }
header,button,a { display:flex; align-items:center; gap:6px }
.identity { flex:1; min-width:0 }
h2,p { white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
h2 { font-size:16px }
p,footer { color:var(--muted); font-size:12px }
footer { max-height:18dvh; overflow:auto; overflow-wrap:anywhere }
footer span { color:var(--gold); margin-right:12px }
button,a { color:var(--gold); min-width:38px; min-height:40px; justify-content:center; border-radius:8px }
a { padding:0 8px; text-decoration:none; font-size:13px }
button:hover,a:hover { background:#ffffff12 }
iframe { width:100%; height:100%; border:0; background:#08111d; color-scheme:normal }
@media (max-width:610px), (max-height:500px) {
  .online-viewer { width:100vw; height:100dvh; border:0; border-radius:0 }
  header { padding:5px 8px; gap:2px }
  footer { padding:6px 10px }
  h2 { font-size:14px }
}
</style>
