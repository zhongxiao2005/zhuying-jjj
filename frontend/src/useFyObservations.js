import { computed, ref, shallowRef, watch } from 'vue'
import { request } from './api.js'
import { isFyFrame } from './fy4b.js'
import { beijing, clock, day, minute } from './time.js'

export function fyCatalog(result, now) {
  if (result?.source !== 'fy4b' || !Array.isArray(result.frames) || result.frames.length > 96)
    throw Error('风云目录无效')
  const times = new Set()
  return result.frames.filter(f => {
    if (!f || ![f.t,f.start,f.end,f.produced].every(Number.isSafeInteger) ||
        f.t % (15*minute) || f.t <= now-day || f.t > now || f.start < f.t ||
        f.end <= f.start || f.end > f.t+15*minute || f.produced < f.end || f.produced > now ||
        times.has(f.t)) return false
    times.add(f.t)
    return true
  }).sort((a,b) => b.t - a.t)
}

// 回看按扫描起始时次，不得借用未来一帧。过久的旧图保留在回看列表。
export function fyAt(frames, ms, now) {
  const t = Math.min(ms,now)
  return frames.find(f => f.t <= t && f.t > now-day && t-f.t <= 90*minute) ?? null
}

// 可视化参数，不是卫星给出的置信度。只在最近、且已发布的扫描与短时预报相接处使用。
export function observationWeight(frame, ms, now) {
  if (!frame || ![frame.t,frame.produced,ms,now].every(Number.isSafeInteger) ||
      frame.produced > now || frame.t > now || ms < now || now-frame.t > 90*minute) return 0
  const age = (ms-frame.t)/minute
  return Math.max(0,Math.min(1,(120-age)/90))
}

function readDaily(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || typeof value.revision !== 'string' ||
      !['idle','pending','updating','updated','unchanged','error','login'].includes(value.state) ||
      ![value.checked,value.requested,value.nextEligible].every(t => Number.isSafeInteger(t) && t >= 0 && t < Date.UTC(2100,0,1)))
    return null
  return value
}

export function useFyObservations(active, ms, now, retry = ref(0), readFrames = active) {
  const listing = shallowRef([])
  const status = ref('')
  const daily = shallowRef(null)
  const confirmation = shallowRef(null)
  const submitting = ref(false)
  const submitError = ref('')
  const busy = computed(() => ['pending','updating'].includes(daily.value?.state))
  const canRequest = computed(() => active.value && daily.value?.canRequest === true &&
    !submitting.value && !busy.value && status.value !== 'disconnected')
  const dailyMessage = computed(() => {
    if (submitting.value) return '正在提交风云更新…'
    const item = daily.value
    if (!item) return ''
    const checked = item.checked ? clock(item.checked) + ' ' : ''
    if (item.state === 'pending' && item.nextEligible > now.value)
      return '风云已排队，预计 ' + clock(item.nextEligible) + ' 开始'
    if (busy.value) return '正在检查风云更新…'
    if (item.state === 'updated' && item.revision.startsWith('prior-')) return '今日已采集风云数据'
    // 日记录可能还是上次的登录失败，当前是否需要手动验证取决于采集器状态。
    if (item.state === 'login') {
      if (item.canRequest) return '采集器已就绪，请手动更新'
      return '上次风云更新未完成'
    }
    return ({
      idle:'今日尚未检查风云', updated:checked + '风云更新完成', unchanged:checked + '暂无新配对',
      error:'风云更新失败，不会自动重试',
    })[item.state]
  })
  const frames = computed(() => listing.value.filter(f => f.t > now.value-day && f.t <= now.value))
  const meta = computed(() => active.value && readFrames.value && fyAt(frames.value, ms.value, now.value))
  const current = shallowRef(null)
  const failed = ref(false)
  const cache = new Map()
  const frame = computed(() => meta.value && current.value?.t === meta.value.t &&
    current.value.produced === meta.value.produced ? current.value : null)
  function applyCatalog(data) {
    const items = fyCatalog(data, Date.now())
    // 排队中高频查目录，不能每次都打断同一帧尚未完成的读取。
    const selected = meta.value
    if (selected && !failed.value) {
      const index = items.findIndex(f => f.t === selected.t && f.produced === selected.produced)
      if (index !== -1) items[index] = selected
    }
    const next = readDaily(data.daily)
    if (next?.day !== daily.value?.day || (busy.value && ['updated','unchanged'].includes(next?.state)))
      submitError.value = ''
    listing.value = items
    status.value = data.status || 'disconnected'
    daily.value = next
  }
  function cancelRefresh() { confirmation.value = null }
  function beginRefresh() {
    if (!canRequest.value) return
    const {day,revision} = daily.value
    submitError.value = ''
    confirmation.value = {day,revision}
  }
  // 确认只对本次看到的日期、目录版本有效。新的一天或其他窗口已经提交都要重新确认。
  watch([canRequest, () => daily.value?.day, () => daily.value?.revision], cancelRefresh)
  async function confirmRefresh() {
    const token = confirmation.value
    cancelRefresh()
    if (!token || !canRequest.value || token.day !== daily.value.day || token.revision !== daily.value.revision) return
    if (token.day !== beijing(Date.now()).slice(0,10)) {
      submitError.value = '北京时间已跨日，请等待目录刷新后重新确认。'
      return
    }
    submitting.value = true
    try {
      const data = await request('/clouds/fy4b/refresh', {body:{...token,confirm:true}})
      if (!readDaily(data.daily)) throw Error('风云更新状态无效')
      applyCatalog(data)
    } catch (error) {
      submitError.value = (error.status ? error.message : '未能确认风云更新请求，请核对当前状态。') + ' 不会自动重试。'
    } finally {
      submitting.value = false
    }
  }
  // 轮询和普通云图重试只查本地目录。确认期间停止旧请求，避免迟到的 GET 覆盖已排队的状态。
  watch([active,retry,submitting], ([on,,posting], [,,wasPosting], cleanup) => {
    if (!on || posting) return
    let timer
    const controller = new AbortController()
    cleanup(() => { controller.abort(); clearTimeout(timer) })
    async function poll() {
      try {
        const data = await request('/clouds/fy4b', {signal:controller.signal})
        if (controller.signal.aborted) return
        applyCatalog(data)
      } catch {
        if (controller.signal.aborted) return
        status.value = 'disconnected'
      }
      const delay = status.value === 'disconnected' ? 5000 : busy.value ? 3000 :
        daily.value?.state === 'idle' && status.value === 'ok' ? 10000 :
        ['ok','offline'].includes(status.value) ? 45000 : 10000
      timer = setTimeout(poll, delay)
    }
    if (wasPosting && !submitError.value) timer = setTimeout(poll, 3000)
    else poll()
  }, {immediate:true,flush:'sync'})
  watch(meta, async (next, _, cleanup) => {
    failed.value = false
    if (!next) return
    const hit = cache.get(next.t)
    if (hit?.produced === next.produced) {
      current.value = hit
      return
    }
    const controller = new AbortController()
    cleanup(() => controller.abort())
    try {
      const data = await request('/clouds/fy4b/' + next.t, {signal:controller.signal})
      if (controller.signal.aborted) return
      if (!['t','start','end','produced'].every(k => data[k] === next[k]) || !isFyFrame(data))
        throw Error('风云数据与目录不符')
      cache.set(next.t, data)
      if (cache.size > 6) cache.delete(cache.keys().next().value)
      current.value = data
    } catch {
      if (!controller.signal.aborted) failed.value = true
    }
  }, {immediate:true})
  const warning = computed(() => failed.value ||
    ['manual','login','authorizing','stopped','error','disconnected'].includes(status.value))
  const message = computed(() => {
    if (failed.value && !['disconnected','login','authorizing','stopped'].includes(status.value))
      return '风云帧读取失败，稍后自动重试'
    return ({
      starting:'正在读取风云缓存', manual:'风云采集未启动，请运行 login-fy4b.bat', offline:'离线 · 仅读取风云缓存',
      authorizing:'请在风云专用窗口完成登录验证', stopped:'正在尝试恢复风云采集，长时间未恢复请重启项目',
      updating:'正在同步风云观测', login:'风云需要手动验证，请运行 login-fy4b.bat',
      ok:daily.value ? '每日首次启动自动检查一次' : '风云观测自动更新中',
      error:daily.value ? '风云同步失败，不会自动重试' : '风云同步失败，将自动重试',
      disconnected:'本地风云服务连接中断，正在自动重连',
    })[status.value] || '正在读取风云目录'
  })
  return { frames, frame, message, status, warning, loading:computed(() => !status.value || (meta.value && !frame.value && !failed.value)),
    daily, dailyMessage, canRequest, confirmation, submitError, beginRefresh, cancelRefresh, confirmRefresh }
}
