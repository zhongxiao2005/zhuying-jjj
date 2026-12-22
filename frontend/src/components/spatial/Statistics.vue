<script setup>
import { computed } from 'vue'
import { Download } from '@lucide/vue'
import { describe, download } from '../../spatial/statistics.js'

const props = defineProps({rows:Array,offline:Boolean})
const stats = computed(()=>describe(props.rows.map(r=>r.spot),props.offline))
const n = computed(()=>stats.value.records.length)
const format = (v,precision=0) => v==null ? '无数据' : v.toFixed(precision)
const groups = computed(()=>[
  ['地区',Object.entries(stats.value.region)],
  ['题材 · 可跨组',Object.entries(stats.value.themes).sort((a,b)=>b[1]-a[1])],
])
</script>

<template>
  <article>
    <div class="actions">
      <small>文件含经纬度<br>仅保存到本机</small>
      <button v-for="fmt in ['CSV','GeoJSON']" :key="fmt" :disabled="!n"
        @click="download(stats.records,fmt.toLowerCase())"><Download :size="14"/>{{fmt}}</button>
    </div>
    <h4>档案海拔 (m) <small>缺测 {{stats.elevation.missing}}</small></h4>
    <div class="metrics">
      <div>最低<b>{{format(stats.elevation.min)}}</b></div>
      <div>均值<b>{{format(stats.elevation.mean,2)}}</b></div>
      <div>最高<b>{{format(stats.elevation.max)}}</b></div>
    </div>
    <h4>公开素材 <small>去重覆盖 {{stats.media.covered_unique}} / {{n}}</small></h4>
    <div class="metrics">
      <div>参考照<b>{{stats.media.photo}}</b></div>
      <div>站内全景<b>{{stats.media.panorama}}</b></div>
      <div>外站全景<b>{{stats.media.online_panorama ?? '不可核实'}}</b></div>
    </div>
    <small v-if="offline">离线示例缺少外站档案，导出对应值为空。</small>
    <section v-for="[label,entries] in groups" :key="label">
      <h4>{{label}}</h4>
      <small v-if="!entries.length">无数据</small>
      <div class="bars">
        <div v-for="[name,count] in entries" :key="name">
          {{name}}<span><i :style="{width:100*count/n+'%'}"></i></span>{{count}}
        </div>
      </div>
    </section>
    <h4>暗夜等级 · 示意</h4>
    <div class="levels">
      <div v-for="(count,i) in stats.levels" :key="i">
        {{count}}<i :style="{height:(n ? 40*count/n : 0)+'px'}"></i>B{{i+1}}
      </div>
    </div>
  </article>
</template>

<style scoped>
article{font-size:13px}
h4,.metrics,.bars div,.levels,.actions,button{display:flex;justify-content:space-between;align-items:center;gap:7px}
h4{margin:14px 0 6px}small{color:#506870;font-weight:400;font-size:12px}
.actions{padding:8px 0}.actions small{margin-right:auto}
button{background:#007766;border:none;color:white;cursor:pointer;padding:9px;border-radius:7px}
button:disabled{background:#84979b;cursor:default}
.metrics{background:#f0f7f6;text-align:center;padding:9px 0;color:#506870;font-size:12px;border-radius:8px}
.metrics div{flex:1}.metrics b{display:block;font-size:16px;color:#0a534c}
.bars{display:grid;grid-template-columns:1fr 1fr;gap:4px 18px}.bars span{flex:1;background:#eaf0f0}
i{display:block;border-radius:4px;background:#139782;height:6px}
.levels{align-items:flex-end;font-size:12px;text-align:center}.levels div{flex:1}.levels i{margin:3px 0;background:#4076a1}
</style>
