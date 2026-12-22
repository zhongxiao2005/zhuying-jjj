import { computed, ref, watch } from 'vue'
import { request } from './api.js'
import { regionAt } from './regionalLayers.js'

const validElevation = n => Number.isFinite(n) && n >= -500 && n <= 9000

// 地图在二维模式或地形尚未加载时曾以 0 代替缺测。新坐标统一查本机高程，
// 仅明确手填、已保存的档案值、接口返回的有限数值能参与保存。
export function useGround(draft, original) {
  const region = computed(() => {
    const { lng, lat } = draft.value
    return Number.isFinite(lng) && Number.isFinite(lat) ? regionAt(lng, lat) : ''
  })
  const mode = ref('auto')
  const status = ref('idle')
  const estimate = ref(null)
  const manualPoint = ref(null)
  const attempt = ref(0)
  const moved = computed(() => mode.value === 'manual' && manualPoint.value &&
    (manualPoint.value.lng !== draft.value.lng || manualPoint.value.lat !== draft.value.lat))
  const ready = computed(() => !!region.value && validElevation(draft.value.elevation)
    && (mode.value !== 'auto' || estimate.value != null))

  function manual() {
    mode.value = 'manual'
    const { lng, lat } = draft.value
    manualPoint.value = region.value ? { lng, lat } : null
  }

  function accept() {
    if (!estimate.value) return
    mode.value = 'auto'
    draft.value.elevation = estimate.value.elevation
  }

  watch([() => draft.value.lng, () => draft.value.lat, attempt], ([lng, lat], old, cleanup) => {
    estimate.value = null
    if (mode.value !== 'manual') {
      const unchanged = original && lng === original.lng && lat === original.lat
      mode.value = unchanged && validElevation(original.elevation) ? 'stored' : 'auto'
      draft.value.elevation = mode.value === 'stored' ? original.elevation : ''
    }
    if (!region.value) {
      status.value = 'idle'
      return
    }
    status.value = 'loading'
    const controller = new AbortController()
    const { signal } = controller
    // 手输经纬度时合并连续输入。迁移临时点和首次打开编辑窗口时立即查询。
    const timer = setTimeout(async () => {
      try {
        const data = await request('/ground', { body: { lng, lat }, signal, timeout: 5000 })
        if (signal.aborted) return
        if (!validElevation(data?.elevation_m)) {
          status.value = 'missing'
          return
        }
        estimate.value = {
          elevation: data.elevation_m,
          resolution: Number.isFinite(data.resolution_m) && data.resolution_m > 0 ? data.resolution_m : null,
          source: data.source || '本机地形数据',
        }
        status.value = 'ready'
        if (mode.value === 'auto') accept()
      } catch {
        if (!signal.aborted) status.value = 'error'
      }
    }, old.length ? 160 : 0)
    cleanup(() => {
      clearTimeout(timer)
      controller.abort()
    })
  }, { immediate: true, flush: 'sync' })

  return { region, mode, status, estimate, ready, moved, manual, accept, retry: () => attempt.value++ }
}
