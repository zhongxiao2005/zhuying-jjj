<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ArrowRight, ChevronDown, Cloud, X } from '@lucide/vue'
import { request } from '../api.js'
import { hour, minute, clock, currentMinute, beijing } from '../time.js'
import { resolveCloud, sampleCloud, sampleInfrared, availableVolume } from '../cloudFrames.js'
import { strongerFrame, summarizeCloud, totalCloudMean } from '../cloudStats.js'
import { bands, forecastScale, heights, heightColors, infraredScale } from '../cloudStyle.js'
import { useCloudProfile } from '../useCloudProfile.js'
import { sampleVolume, volumeSummary } from '../cloudVolumeData.js'
import { fyLegend, fyReading, sampleFy } from '../fy4b.js'
import { useFyObservations, observationWeight } from '../useFyObservations.js'

const props = defineProps({ ms:Number, spot:Object, closeView:Boolean, paused:Boolean, is3D:Boolean, exaggeration:Number })
const emit = defineEmits(['overlay', 'seek', 'now', 'overview'])
const enabled = ref(false)
const open = ref(false)
const opacity = ref(90)
const layer = ref('total')
const preferVolume = ref(false)
const band = ref('all')
const altitudeBands = { all:'全部', low:'低层', mid:'中层', high:'高层' }
const now = ref(currentMinute())
const forecastNow = ref(false)
const background = ref(document.hidden)
const timeLabel = t => beijing(t).slice(5,10) + ' ' + clock(t)
const forecast = computed(() => props.ms > now.value || (props.ms === now.value && forecastNow.value))
// 切到二维地图时临时沿用分层预报，保留三维地图的选择。
const volume = computed(() => props.is3D && forecast.value && preferVolume.value)
const source = computed(() => forecast.value ? 'forecast' : 'satellite')
const inRange = computed(() => props.ms <= now.value + 48 * hour && props.ms > now.value - 24 * hour)
const active = computed(() => enabled.value && !props.paused && inRange.value ? source.value : '')
const satellite = ref('fyMask')
const satelliteLayers = {fyMask:'云区',fyTop:'云顶高度',ir:'红外'}
const wantsFy = computed(() => !forecast.value && satellite.value !== 'ir')
const constrain = ref(true)
const retry = ref(0)
const fyPanel = computed(() => inRange.value && (!forecast.value || volume.value))
const {frames:fyHistory,frame:fy,message:fyStatus,status:fyState,warning:fyWarning,loading:fyLoading,
  daily,dailyMessage,canRequest,confirmation,submitError,beginRefresh,cancelRefresh,confirmRefresh} = useFyObservations(
  computed(() => !!active.value && !background.value && fyPanel.value), computed(() => props.ms), now, retry,
  computed(() => wantsFy.value || volume.value))
watch([open,source,volume,satellite],cancelRefresh)
const showFy = computed(() => wantsFy.value && !!fy.value)
const weight = computed(() => volume.value ? observationWeight(fy.value, props.ms, now.value) : 0)
const fusion = computed(() => constrain.value && weight.value > 0 ? {frame:fy.value,weight:weight.value} : null)
const fySpot = computed(() => (showFy.value || fusion.value) && props.spot && fyReading(sampleFy(fy.value, props.spot.lng, props.spot.lat)))
const attribution = computed(() => forecast.value ? '中国气象局 · CMA-GFS' :
  showFy.value ? '国家卫星气象中心 · FY-4B' : '国家卫星气象中心')
const pollSource = computed(() => wantsFy.value && (showFy.value || fyLoading.value) ? '' : active.value)
const snapshots = shallowRef({})
const data = computed(() => snapshots.value[source.value])
// “仅预报”关闭卫星约束，但仍须提示登录失效。两个本地接口一起掉线时共用下方重连提示。
const showFyWarning = computed(() => fyPanel.value && fyWarning.value &&
  !(fyState.value === 'error' && daily.value?.state === 'error') &&
  !(fyState.value === 'disconnected' && !showFy.value && data.value?.disconnected))
const pair = computed(() => showFy.value ? {a:fy.value,b:fy.value,mix:0} :
  pollSource.value ? resolveCloud(source.value, data.value?.frames, props.ms, now.value) : null)
const nearest = computed(() => pair.value && (pair.value.mix <= .5 ? pair.value.a : pair.value.b))
const target = computed(() => volume.value && !background.value ? nearest.value : null)
const windowFrames = computed(() => volume.value && active.value && !background.value ? data.value?.frames : null)
const { getProfile, progress, profileState, retryProfile, refreshWindow } = useCloudProfile(target,windowFrames)
const readyPair = computed(() => target.value &&
  availableVolume(pair.value, getProfile, windowFrames.value, props.ms, now.value))
const profile = computed(() => readyPair.value?.profile)
const selection = computed(() => {
  if (!volume.value) return pair.value
  const a = nearest.value
  return readyPair.value || (a && { a, b:a, mix:0 })
})
const blending = computed(() => volume.value && !!readyPair.value?.mix)
const previousRun = computed(() => volume.value && profile.value && profile.value.run !== target.value.run)
const samples = computed(() => profile.value && volumeSummary(profile.value, band.value))
const spotSamples = computed(() => profile.value && props.spot &&
  sampleVolume(profile.value, band.value, props.spot.lng, props.spot.lat))
function sampleRange({ min, max }) {
  return (min === max ? min : min + '–' + max) + ' 米'
}
// 只有立体剖面缺帧时，完整的分层云量仍以原有的 3 小时格点为准。
const cloudGrid = computed(() => selection.value?.gap ? pair.value : selection.value)
const grid = computed(() => forecast.value && sampleCloud(cloudGrid.value, props.spot?.lng, props.spot?.lat))
const irSpot = computed(() => field.value === 'ir' ? sampleInfrared(selection.value, props.spot?.lng, props.spot?.lat) : null)
const field = computed(() => volume.value ? 'total' : forecast.value ? layer.value : showFy.value ? satellite.value : 'ir')
const scale = computed(() => forecast.value ? forecastScale : infraredScale)
const stats = computed(() => showFy.value ? null : volume.value
  ? totalCloudMean(cloudGrid.value) : summarizeCloud(selection.value, field.value))
// 信号微弱或仅零星分布时，指向一个真实高值格点，不放大色带或改写数据。
const peak = computed(() => {
  const values = stats.value
  if (!values?.peak || (forecast.value ? values.mean >= 25 : values.max >= 110)) return null
  const label = forecast.value ? (layer.value === 'layers' ? '三层' : bands[layer.value]) + '峰值 ' + percent(values.max)
    : '红外峰值 ' + values.max
  return { point:values.peak, label }
})
const comparison = computed(() => {
  if (!open.value || !stats.value || (forecast.value && stats.value.mean >= 25)) return null
  return strongerFrame(data.value.frames, cloudGrid.value, field.value, props.ms, now.value, stats.value)
})
function percent(value) {
  return value > 0 && value < .1 ? '<0.1%' : Math.round(value * 10) / 10 + '%'
}
const range = computed(() => {
  const {min, max} = stats.value
  if (!forecast.value) return min + '–' + max
  return min === max ? '均为 ' + percent(max) : percent(min) + '–' + percent(max)
})
const displayTime = computed(() => forecast.value && (!volume.value || blending.value) ? props.ms : selection.value?.a.t)
const offset = computed(() => Math.round((displayTime.value - props.ms) / minute))
const compact = computed(() => {
  if (!selection.value) return !inRange.value ? '超出范围' : pending.value ? '加载中' : '暂无数据'
  if (!opacity.value || props.closeView) return opacity.value ? '近景已隐藏' : '不透明度 0%'
  if (volume.value) {
    if (!profile.value) return profileState.value?.status === 'unavailable' ? '立体云待重试' : '立体云加载中'
    return (selection.value.gap ? '缺帧过渡 ' : '立体云 ') + clock(displayTime.value)
  }
  return (forecast.value ? bands[layer.value] + '预报' : showFy.value ? satelliteLayers[field.value] : '红外观测') + ' ' + clock(displayTime.value)
})
const history = computed(() => wantsFy.value && fyHistory.value.length ? fyHistory.value : (snapshots.value.satellite?.frames ?? [])
  .filter(frame => frame.t <= now.value && frame.t > now.value - 24 * hour).slice().reverse())
const latestObservation = computed(() => {
  if (forecast.value || !inRange.value || fyLoading.value || showFy.value ||
      (selection.value && !(wantsFy.value && fyHistory.value.length))) return null
  return history.value.reduce((last,f) => !last || f.t > last.t ? f : last, null)
})
function replay(t) {
  if (!fyHistory.value.length) satellite.value = 'ir'
  emit('seek', t)
}
const pending = computed(() => !data.value || data.value.refreshing)
const unavailable = computed(() => {
  if (!inRange.value) return '可查看过去 24 小时卫星图和未来 48 小时预报。'
  if (wantsFy.value && fyLoading.value) return '正在读取风云观测…'
  if (pending.value) return forecast.value ? '正在获取所选时段，首次加载可能需要几分钟。' : '正在获取卫星云图…'
  return forecast.value ? '所选时段缺少有效预报帧。' : '所选时间附近没有有效观测。'
})

// 源站目录、立体剖面和浏览器预读可能分别失败。缺少远端时次时也要让用户能重试。
const missing = computed(() => volume.value ?
  progress.value.slots.filter(f => !f.loaded && f.status === 'unavailable') : [])
const offline = computed(() => data.value?.offline || (volume.value && progress.value.offline))
const problem = computed(() => {
  if (showFy.value) return ''
  if (offline.value) return '离线模式'
  if (data.value?.disconnected) return '本地连接中断，正在自动重连'
  if (data.value?.issue) return data.value.issue_reason || '源站更新不完整'
  if (!volume.value) return ''
  if (progress.value.listFailed) return '立体云缓存进度读取失败'
  if (progress.value.failed) return '部分本地云层读取失败'
  if (missing.value.length) return '立体云预报未补齐'
  return ''
})
function countdown(deadline) {
  const left = ref(0)
  watch(deadline, (until, _, cleanup) => {
    let timer
    function tick() {
      left.value = Math.max(0,Math.ceil(((until || 0) - Date.now()) / 1000))
      if (left.value) timer = setTimeout(tick, 250)
    }
    tick()
    cleanup(() => clearTimeout(timer))
  }, {immediate:true})
  return left
}
const wait = countdown(() => Math.max(data.value?.retryUntil || 0,volume.value ? progress.value.retryUntil : 0))
const frameWait = countdown(() => profileState.value?.retryUntil)
const outcome = ref('')
const updating = computed(() => data.value?.refreshing || (windowFrames.value?.length && progress.value.refreshing))
const retrying = computed(() => outcome.value === 'request' || (outcome.value === 'pending' && updating.value))
watch([active,pollSource,volume,background], () => { outcome.value = '' })
watch([outcome,updating,problem], ([state,busy,error], _, cleanup) => {
  if (state === 'pending' && !busy) outcome.value = error ? 'failed' : 'done'
  if (state === 'done' || state === 'failed') {
    const timer = setTimeout(() => { outcome.value = '' },4000)
    cleanup(() => clearTimeout(timer))
  }
})
function retryClouds() {
  if (wait.value || retrying.value || offline.value) return
  outcome.value = 'request'
  retry.value++
}
// 每个来源保留上一次完整快照。切换、关闭和卸载都会取消请求，迟到响应不会覆盖当前图层。
watch([pollSource, retry, background], ([name, attempt, hidden], [, previous] = [], cleanup) => {
  if (!name || hidden) return
  const controller = new AbortController()
  let timer
  cleanup(() => { controller.abort(); clearTimeout(timer) })
  async function poll(manual) {
    const old = snapshots.value[name]
    const query = new URLSearchParams({ at:String(props.ms) })
    if (old?.revision) query.set('revision', old.revision)
    if (manual) query.set('retry', 'true')
    const sourceRequest = request('/clouds/' + name + '?' + query, { signal:controller.signal })
    const refreshVolume = manual && volume.value ? refreshWindow(true) : null
    let next
    try {
      const result = await sourceRequest
      if (result.source !== name || (!Array.isArray(result.frames) && result.revision !== old?.revision)) {
        throw Error('云图响应不完整')
      }
      next = { ...result, frames:result.frames ?? old.frames, retryUntil:Date.now() + (result.retry_after || 0)*1000 }
    } catch {
      next = { ...old, refreshing:false, disconnected:true, retryUntil:0 }
    }
    if (controller.signal.aborted) return
    // 两个请求可能乱序到达。基础预报先前仍在下载时，剖面队列可能还看不到缺帧。
    // 基础预报结束后立刻核对清单，再报告本次结果，不用等下一次定时刷新。
    if (!manual && volume.value && old?.refreshing && !next.refreshing && !next.disconnected &&
        outcome.value === 'pending') {
      await refreshWindow()
      if (controller.signal.aborted) return
    }
    snapshots.value = { ...snapshots.value, [name]:next }
    if (manual) {
      await refreshVolume
      if (controller.signal.aborted) return
      if (outcome.value === 'request') outcome.value = 'pending'
    }
    const delay = next.refreshing ? (next.frames?.length ? 3000 : 1000) : next.disconnected ? 5000 : minute
    timer = setTimeout(() => poll(false), delay)
  }
  poll(attempt > 0 && attempt !== previous)
})
watch([selection, field, opacity, volume, profile, band, fusion], ([selected]) => {
  if (!selected || (volume.value && !profile.value)) return emit('overlay', null)
  const extra = volume.value
    ? { layer:'volume', band:band.value, fusion:fusion.value }
    : { layer:field.value, peak:peak.value }
  emit('overlay', { ...selected, ...extra, opacity:opacity.value/100 })
})
let tick
function sync() { now.value = currentMinute() }
function resume() {
  sync()
  background.value = document.hidden
}
watch(() => props.ms, sync, { flush:'sync' })
watch([enabled, background], ([on, hidden]) => {
  clearInterval(tick)
  if (on && !hidden) {
    sync()
    tick = setInterval(sync, 10_000)
  }
})
onMounted(() => document.addEventListener('visibilitychange', resume))
onBeforeUnmount(() => {
  clearInterval(tick)
  document.removeEventListener('visibilitychange', resume)
})
function toggle() {
  sync()
  if (!enabled.value) enabled.value = open.value = true
  else open.value = !open.value
}
function selectSource(future, useVolume = false) {
  sync()
  preferVolume.value = useVolume
  forecastNow.value = future
  if (!inRange.value || (future ? props.ms <= now.value : props.ms > now.value)) emit('now')
}
function collapse() {
  if (!open.value) return false
  open.value = false
  return true
}
function live() {
  sync()
  forecastNow.value = false
}
defineExpose({ collapse, live })
</script>

<template>
  <section class="glass weather" :class="{ expanded:open, enabled }" aria-label="区域天气">
    <div class="weather-head">
      <button aria-label="天气云图" :aria-expanded="open" @click="toggle">
        <Cloud />{{ enabled && !open ? compact : '天气云图' }}
        <small v-if="!enabled">{{ is3D ? '卫星 · 分层 · 立体' : '卫星 · 分层预报' }}</small>
        <ChevronDown :class="{ up:open }" />
      </button>
      <button v-if="enabled" aria-label="关闭天气图层" title="关闭天气图层" @click="open = enabled = false"><X /></button>
    </div>
    <div v-if="open" class="weather-body">
      <div class="tabs">
        <button :aria-pressed="!forecast" @click="selectSource(false)">卫星云图</button>
        <button :aria-pressed="forecast && !volume" @click="selectSource(true)">分层预报</button>
        <button v-if="is3D" :aria-pressed="volume" @click="selectSource(true, true)">立体云</button>
      </div>
      <small v-if="showFyWarning" class="warning" role="status">{{ fyStatus }}</small>
      <div v-if="fyPanel && daily" class="fy-daily">
        <div class="row">
          <small role="status" :class="{warning:daily.state === 'error'}">{{ dailyMessage }}</small>
          <button v-if="!confirmation" :disabled="!canRequest" @click="beginRefresh">更新风云</button>
        </div>
        <small v-if="submitError" class="warning" role="alert">{{ submitError }}</small>
        <template v-if="confirmation">
          <small>每日首次启动自动检查一次。现在再次检查最新云检测和云顶高度，无新配对不重复下载。</small>
          <small class="warning">下载一对约 17 MB，占用官网额度。失败后不会自动重试。</small>
          <small v-if="daily.nextEligible > now">预计 {{ timeLabel(daily.nextEligible) }} 开始</small>
          <div class="bands">
            <button @click="cancelRefresh">取消</button>
            <button class="warning" :disabled="!canRequest" @click="confirmRefresh">确认更新</button>
          </div>
        </template>
      </div>
      <template v-if="volume">
        <div class="bands" role="group" aria-label="按海拔筛选立体云">
          <button v-for="(label, key) of altitudeBands" :key="key" :aria-pressed="band === key"
            @click="band = key">{{ label }}</button>
        </div>
        <small>海拔（km）· 低 0–2 · 中 2–6 · 高 ≥6</small>
        <div class="bands" role="group" aria-label="立体云显示方式">
          <button :disabled="!weight" :aria-pressed="!!fusion" @click="constrain = true">卫星约束</button>
          <button :aria-pressed="!fusion" @click="constrain = false">仅预报</button>
        </div>
        <small v-if="fusion" class="fy-weight">风云 {{ timeLabel(fy.t) }} · 渲染权重 {{ Math.round(weight*100) }}%</small>
        <small v-else-if="!weight && inRange && !fyWarning">{{ fyLoading ? '正在检查风云观测…' :
          ms >= now + 2*hour || fy ? '超出卫星约束时段，仅显示预报。' : '暂无近期配对，仅显示预报。' }}</small>
        <div v-if="progress.expected" v-memo="[progress]" class="volume-progress">
          <div class="row">
            <span>{{ progress.loaded === progress.expected ? '48 小时已就绪' :
              progress.offline ? '离线缓存' : progress.refreshing ? '正在缓存 48 小时' :
              progress.ready === progress.expected ? '正在载入本地缓存' : '部分时次缺失' }}</span>
            <b>{{ progress.loaded }}/{{ progress.expected }}</b>
          </div>
          <div v-if="progress.slots.length" class="frame-strip">
            <i v-for="slot in progress.slots" :key="slot.t" :class="[slot.status,{loaded:slot.loaded}]"
              :title="timeLabel(slot.t) + ' · ' + (slot.loaded ? '已就绪' : slot.status === 'ready' ? '已存本地' :
                slot.status === 'loading' ? '正在下载' : slot.status === 'queued' ? '待缓存' : '暂不可用')" />
          </div>
        </div>
      </template>
      <div v-else-if="forecast" class="bands">
        <button v-for="(label, key) of bands" :key="key" :aria-pressed="layer === key"
          :class="key === 'layers' ? '' : key" @click="layer = key">{{ label }}</button>
      </div>
      <template v-else>
        <div class="bands" role="group" aria-label="卫星观测产品">
          <button v-for="(label,key) of satelliteLayers" :key="key" :aria-pressed="satellite === key"
            @click="satellite = key">{{ label }}</button>
        </div>
        <small v-if="wantsFy && inRange && !fyLoading && !showFy && !fyWarning" class="warning">所选时间前 90 分钟内无可用配对，尝试显示红外观测。</small>
      </template>
      <div v-if="selection" class="readout">
        <div class="row">
          <strong>{{ timeLabel(displayTime) }}</strong>
          <span>{{ showFy ? '风云四号 B 星' : !forecast ? '红外观测' : selection.gap ? '缺帧过渡' : blending ? '立体云插值' : volume ? '立体云预报' : selection.mix ? '预报插值' : '预报时次' }}</span>
        </div>
        <button v-if="closeView" class="warning zoom-out" @click="emit('overview')">近景已隐藏云图 · 点击返回全域</button>
        <template v-if="forecast">
          <small>{{ previousRun ? '上一批缓存 · ' : '' }}起报 {{ timeLabel(selection.a.run) }} · 3 小时间隔</small>
          <small v-if="selection.gap" class="warning">{{ timeLabel(selection.gap) }} 剖面暂缺，仅在前后两帧间做画面过渡。</small>
          <small v-if="blending">{{ clock(selection.a.t) }} 至 {{ clock(selection.b.t) }} 过渡 · 读数取 {{ clock(profile.t) }}</small>
          <small v-else-if="volume">时间轴 {{ clock(ms) }} · {{ !offset ? '与预报时次一致' :
            '预报时次' + (offset > 0 ? '晚 ' : '早 ') + Math.abs(offset) + ' 分钟' }}</small>
          <small v-else-if="selection.mix">{{ clock(selection.a.t) }} 至 {{ clock(selection.b.t) }} 线性插值</small>
          <div v-if="volume && profile && grid" class="grid-values">
            <small>{{ spot.name }} · 最近预报格点</small>
            {{ spotSamples ? '含云样本 ' + sampleRange(spotSamples) : '所选高度无云水或云冰样本' }}
            <small v-if="fySpot" class="fy-weight">{{ clock(fy.t) }} 卫星 · {{ fySpot }}</small>
          </div>
          <div v-else-if="!volume && grid" class="grid-values">
            <small>{{ spot.name }} · 最近格点</small>
            <div class="row">
              <span v-for="(pct, key) in grid" :key="key" :class="key">{{ bands[key] }}<b>{{ pct }}%</b></span>
            </div>
          </div>
        </template>
        <template v-else-if="showFy">
          <small>扫描 {{ clock(fy.start) }}–{{ clock(fy.end) }} · {{ offset ? '起始早 ' + Math.abs(offset) + ' 分钟' : '所选时次' }}</small>
          <div v-if="fySpot" class="grid-values"><small>{{ spot.name }} · 最近像元</small>{{ fySpot }}</div>
        </template>
        <template v-else>
          <small>{{ ms === displayTime ? '所选时刻的卫星观测' : '观测比所选时间早 ' + Math.floor((ms - displayTime) / minute) + ' 分钟' }}</small>
          <small v-if="irSpot != null">{{ spot.name }} · 最近格点强度 {{ irSpot }}</small>
        </template>
      </div>
      <p v-else-if="!inRange || !data?.disconnected" class="warning">{{ unavailable }}</p>
      <template v-if="latestObservation">
        <small>最近一次{{ wantsFy && fyHistory.length ? '风云' : '红外' }}观测距今 {{ Math.floor((now-latestObservation.t)/minute) }} 分钟</small>
        <button class="row compare-cloud" @click="replay(latestObservation.t)">
          回看最近观测<span>{{ timeLabel(latestObservation.t) }}</span><ArrowRight />
        </button>
      </template>
      <select v-if="!forecast && history.length" aria-label="回看卫星观测" :value="!showFy && wantsFy && fyHistory.length ? '' : selection?.a.t ?? ''"
        @change="replay(Number($event.target.value))">
        <option value="" disabled>选择卫星观测时次</option>
        <option v-for="frame in history" :key="frame.t" :value="frame.t">{{ wantsFy && fyHistory.length ? '风云回看' : '回看' }} · {{ timeLabel(frame.t) }}</option>
      </select>
      <small v-if="wantsFy && inRange && !fyWarning && (!daily || fyState === 'offline')">{{ fyStatus }}</small>
      <div v-if="problem || outcome" class="row cloud-retry" :class="{warning:problem && !retrying}" role="status">
        <div>
          <small v-if="retrying">正在重试{{ selection && (!volume || profile) ? '，保留当前云图' : '' }}…</small>
          <small v-else-if="!problem">云图已更新</small>
          <small v-else>
            {{ outcome === 'failed' ? '重试未完成 · ' : '' }}{{ problem }}{{ selection && (!volume || profile) ? ' · 使用有效缓存' : '' }}
          </small>
          <small v-if="missing.length">缺 {{ timeLabel(missing[0].t) }}{{ missing.length > 1 ? ' 等 ' + missing.length + ' 帧' : '' }}</small>
        </div>
        <button v-if="!offline && (problem || retrying)" :disabled="retrying || wait > 0" @click="retryClouds">
          {{ retrying ? '重试中' : wait ? wait + ' 秒后重试' : '重试' }}
        </button>
      </div>
      <small v-if="!showFy && data?.refreshing && data.expected">正在更新 {{ data.ready }} / {{ data.expected }} 帧</small>
      <template v-if="selection">
        <div v-if="volume || stats" class="summary">
          <div v-if="volume" class="profile-status" :data-status="profile ? 'ready' : profileState?.status" role="status">
            <template v-if="profile">
              <div v-if="samples" class="row">
                <span>{{ blending ? clock(profile.t) + ' 含云样本' : '区内含云样本' }}</span><b>{{ sampleRange(samples) }}</b>
              </div>
              <small v-else>{{ blending ? clock(profile.t) + ' ' : '' }}区内所选高度无云水或云冰样本。</small>
              <small v-if="profileState?.offline && !data?.offline">离线模式 · 使用缓存剖面</small>
              <small v-if="offset" class="warning">相邻帧未齐，暂显 {{ clock(profile.t) }} 预报</small>
            </template>
            <template v-if="profileState?.status === 'unavailable'">
              <span class="warning">{{ profileState.reason || (profileState.offline ? '离线时暂无该时次的云剖面。' : '该时次的云剖面暂不可用。') }}</span>
              <button v-if="!offline && !problem && !retrying" class="retry-profile" :disabled="frameWait > 0" @click="retryProfile">
                {{ frameWait ? frameWait + ' 秒后重试' : '重试立体云' }}
              </button>
            </template>
            <small v-else-if="!profile">{{ profileState?.reason || '正在优先加载所选时次…' }}</small>
            <small v-if="stats">同期京津冀总云量均值 {{ percent(stats.mean) }}</small>
          </div>
          <template v-else>
            <div class="row">
              <span>京津冀 · {{ !forecast ? '红外强度' : layer === 'layers' ? '三层峰值' : bands[layer] + '量' }}</span>
              <b>{{ range }}</b>
            </div>
            <small v-if="forecast && stats.max === 0">区内 {{ stats.count }} 个格点预报值全部为零</small>
            <small v-else-if="forecast">格点均值 {{ percent(stats.mean) }} · {{ layer === 'layers' ? '逐格取三层最大值' : '共 ' + stats.count + ' 个格点' }}</small>
            <small v-else-if="stats.max < 110">本帧信号较弱，仍可能有低云或雾</small>
            <small v-else>颜色从蓝到黄红，信号逐渐增强</small>
          </template>
          <button v-if="comparison" class="row compare-cloud" @click="if (!forecast) satellite = 'ir'; emit('seek', comparison.t)">
            {{ forecast ? '查看云量较多时段' : '回看较强信号' }}<span>{{ timeLabel(comparison.t) }}</span><ArrowRight />
          </button>
        </div>
        <div v-if="showFy" class="legend fy-legend">
          <span v-for="[color,label] of fyLegend(field)" :key="label"><i :style="{background:color}" />{{ label }}</span>
        </div>
        <div v-else-if="volume" class="legend">
          <div class="row"><span>12 层预报位势高度</span><span v-if="exaggeration">高程 ×{{ exaggeration }}</span></div>
          <small v-if="fusion">卫星晴空区、可靠云顶上方减淡预报云体。扫描起始 2 小时后权重归零。数值仍取预报，无法确定云底。</small>
          <small v-else>按预报水凝物（云水和云冰）模拟，非实测。样本高度无法确定精确云底和云顶。</small>
        </div>
        <div v-else-if="field === 'layers'" class="legend">
          <div class="row">
            <span v-for="(key, i) in heights" :key="key"><i :style="{background:heightColors[i]}" />{{ bands[key] }}</span>
          </div>
          <small>云层重叠时混色，越亮表示单层峰值越高</small>
        </div>
        <div v-else class="legend scale">
          <div class="row"><span>{{ forecast ? '云量 (%)' : '红外强度 (0–255)' }}</span><small>{{ forecast ? '少 → 多' : '弱 → 强' }}</small></div>
          <div class="scale-bar" :style="{background:'linear-gradient(90deg,' + scale.colors.join(',') + ')'}"></div>
          <div class="ticks"><span v-for="(tick,i) in scale.ticks" :key="tick" :style="{left:i*20+'%'}">{{ tick }}{{ !forecast && tick === 200 ? '+' : '' }}</span></div>
        </div>
        <small v-if="!opacity" class="warning">不透明度为 0%，地图已隐藏云图。</small>
        <label>不透明度<input type="range" aria-label="云图不透明度" min="0" max="100" v-model.number="opacity" />{{ opacity }}%</label>
      </template>
      <small>
        <template v-if="volume">预报分辨率 0.125°。</template>
        <template v-else-if="forecast">地名旁为最近格点{{ layer === 'layers' ? '总云' : bands[layer] }}量，预报分辨率 0.125°。</template>
        <template v-else-if="showFy">标称 4 km。{{ field === 'fyTop' ? '仅显示通过质控的有云像元高度，晴空透明。' : '按云检测结果分类，晴空透明。' }}</template>
        <template v-else-if="!wantsFy || !fyLoading">红外信号受地表影响，不能换算云量。</template>
        <span v-if="!closeView && opacity && selection && (!volume || profile)" class="hover-tip">移入地图查值。</span>
      </small>
      <div class="row shortcuts-cloud">
        <button @click="live(); emit('now')">回到现在</button>
        <button @click="emit('overview')">查看全域</button>
      </div>
    </div>
    <small v-if="enabled" class="credit">{{ !open && !showFy && (data?.offline || data?.disconnected || data?.issue) && selection ? '缓存' : '来源' }} · {{ attribution }}{{ fusion ? ' + 国家卫星气象中心 FY-4B' : '' }}</small>
  </section>
</template>

<style scoped>
.weather { position:absolute; top:calc(var(--top) + 64px); left:var(--gap); width:245px; font-size:13px;
  max-height:calc(100dvh - var(--top) - var(--bottom) - 114px); overflow:auto; scrollbar-width:thin }
:global(.filters:has(.filter-body) + .weather) { display:none }
.weather-head,.weather-head button,.tabs,.bands,label { display:flex; align-items:center }
.weather-head { padding:0 14px; gap:8px }
.weather-head button { min-height:44px; gap:7px }
.weather-head button:first-child { flex:1; font-size:14px; font-weight:600 }
.weather-head button:first-child svg:last-child { margin-left:auto }
.weather-head svg:first-child,.enabled .weather-head button:first-child { color:var(--blue) }
.up { transform:rotate(180deg) }
.weather-body { padding:0 13px; display:grid; gap:8px; grid-template-columns:minmax(0,1fr) }
.tabs { background:#06101b; padding:3px; border-radius:9px }
.tabs button { flex:1; padding:6px; border-radius:7px }
.tabs button[aria-pressed=true] { background:#293c50; color:#e1f5ff; font-weight:600 }
.bands { gap:4px }
.bands button { padding:5px 0; flex:1; border:1px solid var(--line); border-radius:6px; font-size:12px }
.bands button[aria-pressed=true] { border-color:currentColor; background:#ffffff14 }
.bands button:disabled { opacity:.52; cursor:default }
.fy-weight { color:#91eee3 }
.fy-daily { display:grid; gap:5px; overflow-wrap:anywhere }
.fy-daily>.row { gap:5px }
.fy-daily>.row button { flex:none; color:var(--blue); padding:4px 0; font-size:12px }
.fy-daily button:disabled { color:var(--muted); opacity:.6; cursor:default }
.readout strong { font-size:17px; font-variant-numeric:tabular-nums }
.readout .row>span { font-size:12px }
.readout>.row>span { color:var(--blue) }
small { color:var(--muted); font-size:11px; display:block; font-weight:400 }
.credit { margin:2px 14px 11px }
.warning,.warning small { color:#f1bd85 }
.cloud-retry { gap:5px }
.cloud-retry:not(.warning) small { color:#8bedee }
.cloud-retry button { flex:none; padding:6px 3px; font-size:12px; font-variant-numeric:tabular-nums }
.cloud-retry button:disabled,.retry-profile:disabled { cursor:default; opacity:.8 }
.zoom-out { width:100%; font-size:12px; background:#ffc68414; padding:6px 0; margin:4px 0; border-radius:6px }
.low { color:#52dfd4 }
.mid { color:#78bafa }
.high { color:#c9bcff }
.grid-values { padding:7px 9px; border-radius:8px; background:#ffffff09; margin-top:8px }
.grid-values .row { margin-top:5px }
.grid-values b { display:block; font-size:14px }
.summary { background:#19324a9c; border-radius:8px; padding:7px 9px; font-size:12px; font-variant-numeric:tabular-nums }
.summary b { font-size:14px; color:#e4faff }
.summary small { color:#bed4e4 }
.summary .row { gap:3px }
.retry-profile { display:block; color:#6fd9ff; padding:4px 0 }
.profile-status b { font-size:13px }
.volume-progress { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums }
.volume-progress b { color:#a1f6ff }
.frame-strip { display:flex; gap:2px; margin-top:5px }
.frame-strip i { flex:1; height:4px; border-radius:2px; background:#34455a }
.frame-strip .ready { background:#437ea6 }
.frame-strip .loading { background:var(--gold) }
.frame-strip .loaded { background:#52dfd4 }
.compare-cloud { width:100%; border-top:1px solid var(--line); margin-top:5px; padding-top:5px;
  color:#6fd9ff; font-size:11px; white-space:nowrap }
.compare-cloud span { margin-left:auto; font-weight:600 }
.compare-cloud svg { width:13px; height:13px }
.legend { font-size:12px; font-variant-numeric:tabular-nums }
.fy-legend { display:grid; grid-template-columns:1fr 1fr; gap:4px }
.fy-legend i { box-shadow:0 0 0 1px #ffffff55 }
.legend i { width:10px; height:10px; display:inline-block; margin-right:5px; border-radius:50% }
.scale-bar { height:8px; margin:4px 0 2px; border-radius:3px; box-shadow:0 0 0 1px #ffffff28 }
.ticks { position:relative; font-size:11px; color:#cdddeb; height:16px }
.ticks span { position:absolute; transform:translateX(-50%) }
.ticks span:first-child { transform:none }
.ticks span:last-child { transform:translateX(-100%) }
@media (hover:none) { .hover-tip { display:none } }
label { gap:7px; white-space:nowrap; font-size:12px }
label input { flex:1; min-width:35px }
.shortcuts-cloud { border-top:1px solid var(--line); padding:8px 0; color:var(--blue) }
@media (max-width:610px) {
  .weather { top:calc(var(--top) + 47px); width:172px; border-radius:12px }
  .weather-head { padding:0 9px }
  .weather-head button { min-height:36px }
  .weather-head button:first-child { font-size:12px; gap:4px; white-space:nowrap }
  .weather-head small { display:none }
  .weather.expanded { width:245px; z-index:2 }
  .weather.expanded .weather-body { gap:6px }
  .weather.expanded .grid-values { padding:5px 9px; margin-top:4px }
  .weather.expanded .grid-values span { display:flex; gap:3px; align-items:center; font-size:10px }
  .weather.expanded .grid-values b { font-size:11px }
  .weather.expanded .grid-values .row { gap:4px }
  .weather:not(.expanded) .credit { margin:0 9px 4px; font-size:10px }
  :global(.ui .weather:not(.expanded) ~ .detail) { --detail-offset:110px }
  :global(.ui .weather.expanded ~ .detail) { visibility:hidden }
}
@media (orientation:landscape) and (max-height:500px) {
  .weather {
    top:calc(var(--top) + 43px); width:170px; border-radius:12px;
    max-height:calc(100dvh - var(--top) - var(--bottom) - 87px)
  }
  .weather-head { padding:0 9px }
  .weather-head button { min-height:36px }
  .weather-head button:first-child { font-size:12px; gap:4px; white-space:nowrap }
  .weather-head small { display:none }
  .weather.expanded {
    top:var(--top); width:245px;
    max-height:calc(100dvh - var(--top) - var(--bottom) - 44px)
  }
  .weather:not(.expanded) .credit { margin:0 9px 4px; font-size:10px }
}
</style>
