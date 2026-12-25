import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch } from 'vue'
import { request } from './api.js'
import { isValidProfile, prepareProfile } from './cloudVolumeData.js'

const keyOf = frame => frame && frame.run + '/' + frame.t
const statuses = ['ready', 'loading', 'queued', 'unavailable']

// 冷启动时后台还没确定起报批次，清单可以为空。旧服务返回的普通预报不能当成剖面清单。
function validList(list) {
  if (typeof list?.offline !== 'boolean' || typeof list.refreshing !== 'boolean' ||
      !Number.isInteger(list.expected) || list.expected < 0 || list.expected > 24 ||
      !Array.isArray(list.frames) || list.frames.length > list.expected) return false
  const keys = new Set()
  let ready = 0
  for (const item of list.frames) {
    if (!Number.isSafeInteger(item?.run) || !Number.isSafeInteger(item.t) || item.t < item.run ||
        !statuses.includes(item.status) || keys.has(keyOf(item))) return false
    keys.add(keyOf(item))
    if (item.status === 'ready') ready++
  }
  return list.ready === ready
}

function matches(frame, target) {
  return frame?.run === target.run && frame.t === target.t &&
    frame.width === target.width && frame.height === target.height &&
    Array.isArray(frame.bounds) && frame.bounds.length === 4 &&
    frame.bounds.every((v, i) => v === target.bounds?.[i])
}

async function load(selected, signal, cached = false, retry = false) {
  try {
    const query = new URLSearchParams({ run:selected.run, t:selected.t })
    if (cached) query.set('cached', '1')
    else if (retry) query.set('retry', 'true')
    const { status, frame, reason, offline, retry_after } = await request('/clouds/profile?' + query, { signal, timeout:cached ? 5000 : 12_000 })
    if (signal.aborted) return
    if (status === 'loading' || status === 'unavailable')
      return { status, reason, offline, retryUntil:Date.now() + (retry_after || 0)*1000 }
    if (status !== 'ready' || !matches(frame, selected) || !isValidProfile(frame)) {
      return { status:'unavailable', reason:'立体云时次或格网不匹配。' }
    }
    // 先校验整数和范围，再压缩为有符号高度、无符号含水量。18 帧约占 4.5 MB。
    for (const level of frame.levels) {
      level.height = new Int16Array(level.height)
      level.water = new Uint16Array(level.water)
    }
    await prepareProfile(frame)
    return { status, frame, offline }
  } catch {
    return { status:'unavailable', reason:'立体云预报或地形加载失败。', retryable:true }
  }
}

export function useCloudProfile(target, frames = shallowRef([])) {
  const visible = ref(!globalThis.document?.hidden)
  const selected = computed(() => visible.value ? target.value : null)
  const key = computed(() => keyOf(selected.value))
  const active = computed(() => visible.value && Boolean(selected.value || frames.value?.length))
  const list = shallowRef(null)
  const listFailed = ref(false)
  const ordinary = computed(() => new Map((frames.value ?? []).map(f => [keyOf(f), f])))
  // 按键订阅，后台装入不相干的时次不会让地图重绘。
  const cache = shallowReactive(new Map())
  function cached(frame) {
    const item = frame && cache.get(keyOf(frame))
    return item && matches(item.frame, frame) ? item : null
  }
  function getProfile(frame) {
    return cached(frame)?.frame ?? null
  }
  function remember(item) {
    cache.set(keyOf(item.frame), item)
    // 换起报批次时，旧帧仍可供普通预报尚未更新的时段使用。优先淘汰清单外的旧帧。
    if (cache.size > 36) {
      const keep = new Set((list.value?.frames ?? []).map(keyOf))
      for (const id of cache.keys()) {
        if (id !== key.value && !keep.has(id)) {
          cache.delete(id)
          break
        }
      }
    }
  }
  const skipped = shallowReactive(new Set())
  const progress = computed(() => {
    const { ready = 0, expected = 0, offline = false, refreshing = false, frames = [] } = list.value ?? {}
    const slots = frames.map(f => ({ ...f, loaded:Boolean(getProfile(ordinary.value.get(keyOf(f)))) }))
    return { ready, expected, loaded:slots.filter(slot => slot.loaded).length, offline, refreshing, slots,
      failed:slots.some(f => !f.loaded && skipped.has(keyOf(f))), listFailed:listFailed.value,
      retryUntil:list.value?.retryUntil ?? 0 }
  })

  let warming = true, listController, listTimer
  async function pollList(manual = false) {
    if (listController) return
    const controller = listController = new AbortController()
    const query = new URLSearchParams()
    if (!warming && selected.value) query.set('at', selected.value.t)
    if (manual) query.set('retry', 'true')
    warming = false
    let next
    try {
      next = await request('/clouds/profiles' + (query.size ? '?' + query : ''), { signal:controller.signal })
    } catch {
      next = null
    }
    if (controller.signal.aborted) return
    listController = null
    listFailed.value = !next
    list.value = validList(next) ? {...next,retryUntil:Date.now() + (next.retry_after || 0)*1000} : null
    if (active.value) {
      const delay = !list.value ? 15_000 : next.refreshing ? 2000 : next.ready < next.expected ? 8000 : 30_000
      listTimer = setTimeout(pollList, delay)
    }
  }
  function stopList() {
    clearTimeout(listTimer)
    listController?.abort()
    listController = null
  }
  // 页面首次可见时只唤醒后台。未打开立体云时不在浏览器下载整批剖面。
  watch([visible, active], () => {
    if (visible.value && (warming || active.value)) pollList()
    else stopList()
  }, { immediate:true })

  let preload, preloadTimer
  function stopPreload() {
    clearTimeout(preloadTimer)
    preloadTimer = null
    preload?.controller.abort()
    preload = null
  }
  // 只读已就绪的帧，每次完成后按最新选中时间重排。不占用前台请求通道。
  function pump() {
    if (!active.value || !list.value) return stopPreload()
    if (listController || preload || preloadTimer) return
    const at = selected.value?.t ?? Date.now()
    const next = list.value.frames
      .filter(f => f.status === 'ready' && keyOf(f) !== key.value && !skipped.has(keyOf(f)))
      .map(f => ordinary.value.get(keyOf(f)))
      .filter(f => f && !cached(f))
      .sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0]
    if (!next) return
    const controller = new AbortController()
    const id = keyOf(next)
    const done = load(next, controller.signal, true).then(item => {
      if (controller.signal.aborted) return
      preload = null
      if (item.status === 'ready') remember(item)
      else skipped.add(id)
      // 给时间轴和绘制留出主线程时间。失败的帧到下一次清单刷新再试。
      preloadTimer = setTimeout(() => { preloadTimer = null; pump() }, item.status === 'ready' ? 40 : 800)
    })
    preload = { id, controller, done }
  }
  const result = shallowRef(null)
  const attempt = shallowRef(null)
  const profileState = computed(() => selected.value ? cached(selected.value) ?? result.value : null)
  const profile = computed(() => getProfile(selected.value))
  watch([key, attempt], ([id, action], [,previous] = [], cleanup) => {
    const frame = selected.value
    result.value = null
    if (!frame || cached(frame)) return
    const controller = new AbortController()
    const { signal } = controller
    let timer, retried = false
    cleanup(() => { controller.abort(); clearTimeout(timer) })
    result.value = { status:'loading' }
    async function poll(manual = false) {
      // 拖动到后台正在读的时次，直接接用同一个请求。只读未命中才交给前台调度。
      if (preload?.id === id) await preload.done
      if (signal.aborted || cached(frame)) return
      const item = await load(frame, signal, false, manual)
      if (signal.aborted) return
      if (item.status === 'ready') remember(item)
      else {
        result.value = retried && item.retryable ? { ...item, waitForList:true } : item
        if (item.status === 'loading') timer = setTimeout(poll, 1500)
        else if (item.retryable && !retried) {
          retried = true
          timer = setTimeout(poll, 8000)
        }
      }
    }
    poll(action?.manual && action !== previous)
  }, { immediate:true })
  // 远端缺帧只在清单转就绪时重读。断线重试仍失败则等下一份就绪清单，即使起报和时次未变。
  const listedReady = computed(() => list.value?.frames.some(f => keyOf(f) === key.value && f.status === 'ready'))
  watch([listedReady, list], ([ready], [wasReady]) => {
    const state = profileState.value
    if (ready && state?.status === 'unavailable' && (state.waitForList || (!state.retryable && !wasReady)))
      attempt.value = { manual:false }
  })
  watch(list, () => skipped.clear())
  watch([active, list, ordinary, key], pump, { flush:'post' })

  function visibility() { visible.value = !document.hidden }
  globalThis.document?.addEventListener('visibilitychange', visibility)
  onScopeDispose(() => {
    globalThis.document?.removeEventListener('visibilitychange', visibility)
    stopList()
    stopPreload()
    cache.clear()
  })
  function retryProfile() { attempt.value = { manual:true } }
  function refreshWindow(manual = false) {
    stopList()
    skipped.clear()
    if (manual && profileState.value?.status === 'unavailable') retryProfile()
    return pollList(manual)
  }
  return { profile, profileState, retryProfile, refreshWindow, getProfile, progress }
}
