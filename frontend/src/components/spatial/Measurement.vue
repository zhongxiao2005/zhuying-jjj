<script setup>
import { computed, shallowRef, watch } from 'vue'
import { measure, endpoints } from '../../spatial/measure.js'

const props = defineProps({path:Array, closed:Boolean})
const summary = computed(() => measure(props.path,props.closed))
const detail = shallowRef(null)
const angle = x => Number.isFinite(x) ? x.toFixed(4)+'°' : '—'
const meters = x => Number.isFinite(x) ? x.toFixed(1)+' m' : '缺测'
watch([()=>props.path,()=>props.closed], async ([path,closed],_,cleanup) => {
  detail.value = null
  if (closed) return
  const controller = new AbortController()
  cleanup(()=>controller.abort())
  const result = await endpoints(path,controller.signal)
  if (!controller.signal.aborted) detail.value = result
}, {immediate:true})
</script>

<template>
  <article>
    <p>球面估算 · {{closed?'闭环周长':'累计距离'}} <b>{{summary.total.toFixed(2)}} m</b></p>
    <p v-if="closed">球面面积 <b>{{summary.area.toFixed(2)}} m²</b></p>
    <template v-else-if="detail">
      <p>椭球 · 首末点
        <b v-if="detail.sight">{{meters(detail.sight.distance_m)}}　{{angle(detail.sight.azimuth)}}</b>
        <span v-else>{{summary.total<1?'不足 1 米，未请求':'视线接口不可用或首末点过近'}}</span>
      </p>
      <p>地面高差
        <b v-if="detail.delta!=null">{{detail.delta>0?'+':''}}{{meters(detail.delta)}}</b>
        <span v-else>无法估算 · 地面高程缺测或接口不可用</span>
      </p>
      <small>起点 {{meters(detail.start)}} → 终点 {{meters(detail.end)}} · 终点减起点</small>
    </template>
    <p v-else>正在核对椭球距离与地面高程…</p>
    <table>
      <thead><tr><th>分段</th><th>距离 (m)</th><th>方位角 (°)</th></tr></thead>
      <tbody><tr v-for="(leg,i) in summary.legs" :key="i">
        <td>{{i+1}} → {{(i+1)%path.length+1}}</td><td>{{leg.length.toFixed(2)}}</td><td>{{angle(leg.bearing)}}</td>
      </tr></tbody>
    </table>
    <small>真北为 0°，顺时针增加。同点无方位。</small>
  </article>
</template>

<style scoped>
article{margin-top:16px}p{display:flex;justify-content:space-between;gap:8px}
b{font-size:16px;color:#007766}span{color:#994212}small{color:#536c72}
table{width:100%;margin:14px 0;text-align:right;border-collapse:collapse;font-size:13px}
th,td{border-bottom:1px solid #dae6e6;padding:7px}th{background:#f3f7f8}
td:first-child,th:first-child{text-align:left}
</style>
