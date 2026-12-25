import { onScopeDispose, ref, watch } from 'vue'
import { request } from './api.js'

export async function checkCatalogHealth(signal) {
  const health = await request('/health', {signal})
  if (health.status !== 'ok' || health.service !== 'zhuying') throw Error('机位服务不可用')
}

// 只探测本机和重读机位目录，保存、删除和单次天气授权均不参与重试。
export function useCatalogRecovery(catalog, busy, reload) {
  const hidden = ref(document.hidden)
  const visibility = () => { hidden.value = document.hidden }
  document.addEventListener('visibilitychange', visibility)
  onScopeDispose(() => document.removeEventListener('visibilitychange', visibility))
  watch([catalog, busy, hidden], ([state, paused, background], [, , wasHidden], cleanup) => {
    if (state === 'loading' || paused || background) return
    const controller = new AbortController()
    const {signal} = controller
    let delay = state === 'online' ? 30_000 : 5_000
    let timer = setTimeout(check, wasHidden ? 0 : delay)
    cleanup(() => { controller.abort(); clearTimeout(timer) })
    async function check() {
      try {
        if (state === 'online') await checkCatalogHealth(signal)
        else await reload(signal)
      } catch {
        if (!signal.aborted) catalog.value = 'offline'
      }
      if (state === 'offline') delay = Math.min(delay * 2, 30_000)
      if (!signal.aborted && catalog.value === state) timer = setTimeout(check, delay)
    }
  }, {immediate:true})
}
