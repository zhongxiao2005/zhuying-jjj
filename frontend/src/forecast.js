import { computed, onScopeDispose, ref, shallowReactive, shallowRef, unref, watch } from 'vue'
import { request } from './api.js'
import { conditions } from './demo.js'
import { missingInputs } from './scoreInputs.js'
import { beijing, clock, hour, minute } from './time.js'

const sources = {
  'open-meteo': 'Open-Meteo 预报', cache: 'Open-Meteo 缓存', stale: '过期预报缓存',
  sample: '示例天气', loading: '正在读取预报', offline: '预报不可用',
}
export const sourceLabel = source => sources[source] ?? '示例天气'
const fromProvider = source => source === 'cache' || source === 'open-meteo'
export function isFresh(forecast, now = Date.now()) {
  return fromProvider(forecast?.source) && !forecast.fallback
    && (forecast.expires == null || forecast.expires > now)
}

// 排序只在筛选面板可见时工作。按整点看分数可复用同一小时，出行窗口必须精确到起点分钟。
export function useRanking(active, start, trip) {
  const report = shallowRef(null)
  const rankStatus = ref('')
  const retry = ref(0)
  const visible = ref(!globalThis.document?.hidden)
  const visibility = () => { visible.value = !document.hidden }
  globalThis.document?.addEventListener('visibilitychange', visibility)
  onScopeDispose(() => globalThis.document?.removeEventListener('visibilitychange', visibility))
  const at = computed(() => {
    if (!visible.value || !unref(active)) return null
    const value = unref(start)
    return unref(trip) ? value : Math.floor(value / hour) * hour
  })
  watch([at, retry], async ([anchor], _, cleanup) => {
    report.value = null
    rankStatus.value = ''
    if (anchor == null) return
    const controller = new AbortController()
    const { signal } = controller
    let timer
    cleanup(() => { controller.abort(); clearTimeout(timer) })
    rankStatus.value = '正在汇总有效预报…'
    const requested = Date.now()
    try {
      const data = await request('/spots/ranking?at=' + new Date(anchor).toISOString(), { signal, timeout: 18000 })
      if (signal.aborted) return
      const now = Date.now()
      const items = data.items.filter(item => Date.parse(item.expires_at) > now)
      report.value = { ...data, items }
      rankStatus.value = items.length ? '' : '该时段暂无完整有效预报'
      if (!items.length) {
        const retryAt = Date.parse(data.retry_at)
        if (retryAt > now) {
          rankStatus.value += '，最早可于 ' + beijing(retryAt).slice(0,10) + ' 查询'
          function checkDate() {
            const delay = retryAt - Date.now()
            if (delay > 0) timer = setTimeout(checkDate, Math.min(24 * hour, delay))
            else retry.value++
          }
          checkDate()
        }
        return
      }
      const deadline = Math.min(...items.map(item => Date.parse(item.expires_at)))
      timer = setTimeout(() => {
        // 到期立即撤下分数。只有再次联网需要退避，过期榜单不参与点击跳转。
        report.value = null
        rankStatus.value = '预报已过期，正在重新查询…'
        const wait = requested + 5000 - Date.now()
        if (wait > 0) timer = setTimeout(() => { retry.value++ }, wait)
        else retry.value++
      }, Math.max(0, deadline - Date.now()))
    } catch {
      if (!signal.aborted) rankStatus.value = '未能读取预报'
    }
  }, { immediate: true })
  return { report, rankStatus, retry }
}

function expire(forecast, now) {
  if (!fromProvider(forecast?.source) || !(forecast.expires <= now)) return forecast
  return { ...forecast, source: 'stale', fallback: true, best: null, options: {}, trips: null,
    meta: { ...forecast.meta, reason: '获取的预报已过期' } }
}

// 天文接口的黄金、蓝调窗口只有时分。历史夏令时地区的时分须像日出落一样转回东八区。
function beijingDay(day) {
  const sun = { ...day.sun }
  for (const [period, boundary] of [['morning', sun.sunrise], ['evening', sun.sunset]]) {
    const offset = boundary?.match(/[+-]\d\d:\d\d$/)?.[0]
    if (!offset || offset === '+08:00') continue
    for (const kind of ['golden', 'blue']) {
      const key = kind + '_hour_' + period
      sun[key] = sun[key]?.map(hm => clock(Date.parse(day.date + 'T' + hm + ':00' + offset)))
    }
  }
  return { ...day, sun }
}

export function parseForecast(data, now = Date.now()) {
  const rows = [...data.hourly, ...(data.outlook ?? [])]
  const meta = data.weather_meta ?? {}
  // 缓存应按原始获取时间过期。老版接口缺少获取时间时只暂存一分钟。
  const fetched = Date.parse(meta.fetched_at)
  const deadline = Date.parse(meta.expires_at)
  const expires = Number.isFinite(deadline) ? deadline : Number.isFinite(fetched) ? fetched + hour : now + minute
  const fallback = !fromProvider(data.source) || expires <= now || !!data.is_fallback
  // 远期日期进入预报覆盖后重查一次，历史日期和未授权点不轮询。
  const retryAt = Date.parse(meta.retry_at)
  const noPolling = data.source === 'sample' && meta.retryable === false
  const refreshAt = noPolling ? Number.isFinite(retryAt) ? Math.max(now+1000, retryAt) : Infinity
                              : fallback ? now + minute : expires
  return expire({
    source: data.source, meta,
    best: data.source === 'stale' ? null : data.best_window,
    options: data.source === 'stale' ? {} : data.best_windows ?? {},
    trips: fallback ? null : data.trip_windows,
    scoreVersion: data.score_version,
    explanation: data.score_explanation,
    terrain: data.terrain,
    station: data.station,
    observerBasis: data.observer_basis,
    sunTrack: data.solar_track,
    moonTrack: data.lunar_track,
    moonEvents: data.moon_events,
    darkWindows: data.dark_windows,
    nightlight: data.nightlight,
    fallback,
    expires,
    refreshAt,
    days: new Map(data.days.map(day => [day.date, beijingDay(day)])),
    hours: new Map(rows.map(row => [Date.parse(row.time), row])),
  }, now)
}

// 只加载正在查看、对比的机位。详情、雷达图、时间轴和照片共用整段预报。
export function useForecasts(activeIds, start, spotsById) {
  const forecasts = shallowReactive(new Map())
  const pending = new Map()
  const anchor = computed(() => Math.floor(unref(start) / minute) * minute)
  let timer
  let disposed = false

  function schedule() {
    clearTimeout(timer)
    let deadline = Infinity
    for (const id of activeIds.value) {
      const data = forecasts.get(id)
      // 即使正在请求、仅授权一次或页面在后台，原预报仍须按时失效。
      if (fromProvider(data?.source)) deadline = Math.min(deadline, data.expires)
      if (!globalThis.document?.hidden && !pending.has(id) && !data?.oneOff && data?.refreshAt != null) {
        deadline = Math.min(deadline, data.refreshAt)
      }
    }
    // 浏览器的延时为有符号 32 位整数，过远的日期分段检查，避免变为高频循环。
    if (Number.isFinite(deadline)) timer = setTimeout(refresh, Math.max(0, Math.min(24 * hour, deadline - Date.now())))
  }

  async function load(id, online = false, force = false) {
    const spot = spotsById.value.get(id)
    if (disposed || !spot || !activeIds.value.includes(id)) return
    if (force && (id <= 0 || spot.is_custom !== false || spot.temporary || globalThis.document?.hidden)) return
    const from = anchor.value
    const now = Date.now()
    const previous = expire(forecasts.get(id), now)
    if (previous !== forecasts.get(id)) forecasts.set(id, previous)
    if (pending.has(id) && (!online || previous?.oneOff)) return
    const first = Math.floor(from / hour) * hour
    const sameHour = Math.floor(previous?.anchor / hour) * hour === first
    // 查询一次的授权不会因到期、切回页面或榜单复核而续期。
    if (!online && previous?.oneOff && sameHour) return
    // 分钟跟随直接在时间轴上裁切。跨整点、后退、任一题材窗口结束时重新计算。
    const currentWindows = [previous?.best, ...Object.values(previous?.options ?? {}),
      ...Object.values(previous?.trips ?? {})].filter(Boolean)
    const ended = currentWindows.some(w => Date.parse(w.end) <= from && Date.parse(w.end) > previous.anchor)
    const reusable = sameHour && from >= previous.anchor && !ended
    const exact = isFresh(previous, now) && previous.anchor === from && !previous.notice
    if (!online && (force ? exact : previous?.refreshAt > now && reusable && !previous.reloading)) return previous
    pending.get(id)?.abort()
    const controller = new AbortController()
    const { signal } = controller
    pending.set(id, controller)
    // 最佳窗口按用户选定的分钟裁切。仅移动起点时仍保留有效的整点预报。
    // 北京 1901 年元旦零点换成 UTC 后年份会落入 1900，显式带东八区偏移。
    const at = beijing(from).slice(0, 16) + ':00+08:00'
    const covered = previous?.hours?.has(first) && previous.hours.has(first + 48 * hour)
    const real = covered && ['open-meteo', 'cache', 'stale'].includes(previous.source)
    const keep = real && (!previous.oneOff || (online && sameHour))
    function retained(message, retry = false) {
      const snapshot = { ...expire(previous, Date.now()), anchor: from, oneOff: online, reloading: !retry, notice: message }
      if (!reusable || from !== previous.anchor) {
        // 缺少完整窗口时只展示匹配的逐小时数据，绝不沿用上一次的推荐。
        snapshot.best = null
        snapshot.options = {}
        snapshot.trips = null
      }
      if (retry) snapshot.refreshAt = snapshot.fallback ? Date.now()+minute : Math.min(previous.expires, Date.now()+minute)
      return snapshot
    }
    // 在线查询失败时也保留同一时段的天文、地形。样例仅在用户明确开启时显示。
    const localPlan = sameHour && previous?.source === 'sample' && covered
    const localRecovery = !!previous?.localRecovery && (id < 0 || spot.is_custom)
    if (localPlan) {
      forecasts.set(id, { ...previous, oneOff: online, reloading:true, notice:'正在获取预报…' })
    } else if (!keep) {
      forecasts.set(id, { source: 'loading', oneOff: online })
    } else {
      forecasts.set(id, retained('正在更新，暂用上次取得的预报。'))
    }
    try {
      // 临时点只做本地计算。私有坐标需用户每次明确操作才允许查询在线天气。
      const preview = id < 0 || online || localRecovery
      const body = preview ? {
        id, at, online, lng: spot.lng, lat: spot.lat, elevation: spot.elevation ?? 0,
        bortle_level: spot.bortle ?? 5, themes: spot.themes,
      } : undefined
      const path = preview ? '/spots/preview' : '/spots/' + id + '/astro-window?at=' + encodeURIComponent(at)
      const data = await request(path, { signal, body })
      if (signal.aborted) return
      const forecast = { ...parseForecast(data), oneOff: online, anchor: from }
      if (keep && forecast.fallback && isFresh(previous)) {
        forecasts.set(id, retained('更新未取得有效预报，保留仍在有效期内的记录。', true))
        return
      }
      if (keep && forecast.source === 'sample' && forecast.meta.retryable !== false) {
        forecasts.set(id, retained('更新失败，保留时段匹配的上次天气供参考。', true))
        return
      }
      forecasts.set(id, forecast)
      return forecast
    } catch {
      if (signal.aborted) return
      const refreshAt = Date.now() + minute
      if (localPlan) {
        forecasts.set(id, { ...previous, oneOff: online, reloading:false, refreshAt,
          notice:'预报查询失败，仍可使用本地天文与地形数据。' })
      } else if (keep) {
        forecasts.set(id, retained('本地服务连接失败，保留上次取得的预报。', true))
      } else {
        // 单次授权已消费。即使本机也断开，恢复时只能查询本机天文，
        // 不能续查第三方或依赖自建点自动查询的服务器设置。
        forecasts.set(id, { source: 'offline', refreshAt, anchor: from, localRecovery: online || localRecovery })
      }
    } finally {
      // 上一次请求即使迟到，也不能移除新请求或覆盖新时间段的数据。
      if (pending.get(id) === controller) {
        pending.delete(id)
        schedule()
      }
    }
  }
  function refresh() {
    for (const id of activeIds.value) {
      if (!globalThis.document?.hidden) load(id)
      else {
        const data = forecasts.get(id)
        const expired = expire(data, Date.now())
        if (expired !== data) forecasts.set(id, expired)
      }
    }
    schedule()
  }
  function cancel(id) {
    pending.get(id)?.abort()
    pending.delete(id)
    forecasts.delete(id)
  }
  watch([activeIds, anchor], ([ids, at], [, oldAt]) => {
    const changedHour = Math.floor(at / hour) !== Math.floor(oldAt / hour)
    for (const [id, data] of forecasts) {
      const obsolete = at !== oldAt && pending.has(id) && !data.oneOff
      const inactive = !ids.includes(id) && (id < 0 || pending.has(id) || data.oneOff)
      if (inactive || (changedHour && data.oneOff) || (obsolete && !data.hours)) cancel(id)
      else if (changedHour || obsolete) {
        pending.get(id)?.abort()
        pending.delete(id)
      }
    }
    refresh()
  }, { immediate: true })
  globalThis.document?.addEventListener('visibilitychange', refresh)
  onScopeDispose(() => {
    disposed = true
    clearTimeout(timer)
    for (const id of pending.keys()) cancel(id)
    globalThis.document?.removeEventListener('visibilitychange', refresh)
  })
  function invalidate(id) {
    cancel(id)
    // 编辑会保留 ID。等本轮同步更新完坐标再加载，已删除的机位不会发起请求。
    queueMicrotask(() => {
      if (!globalThis.document?.hidden && activeIds.value.includes(id)) load(id)
    })
  }
  return { forecasts, queryOnce: spot => load(spot.id, true), forceRefresh: id => load(id, false, true), invalidate }
}

export function weatherAt(spot, ms, forecast) {
  const row = forecast?.hours?.get(Math.floor(ms / hour) * hour)
  if (!row) {
    const source = forecast?.hours ? 'sample' : forecast?.source ?? 'sample'
    return { ...conditions(spot, ms), source }
  }
  return {
    source: forecast.source === 'stale' ? 'stale' : row.source ?? forecast.source,
    reason: row.reason, score: row.score, rating: row.rating,
    factors: row.score_factors, missingInputs: missingInputs(row), dayReason: row.day_reason, nightReason: row.night_reason,
    dayRating: row.day_rating, nightRating: row.night_rating,
    day: row.score_day, night: row.score_night, cloud: row.cloud_cover,
    low: row.cloud_low, mid: row.cloud_mid, high: row.cloud_high,
    visibility: row.visibility, moon: Math.round(row.moon_illumination * 100),
    wind: row.wind_speed, gusts: row.wind_gusts, temperature: row.temperature,
    humidity: row.relative_humidity, precipitation: row.precipitation,
    rainChance: row.precipitation_probability,
  }
}
