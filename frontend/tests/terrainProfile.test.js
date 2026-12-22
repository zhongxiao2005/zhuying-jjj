import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createSSRApp } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'

const file = new URL('../src/components/TerrainProfile.vue', import.meta.url)
const { descriptor } = parse(readFileSync(file, 'utf8'))
const script = compileScript(descriptor, { id:'profile-test', inlineTemplate:true })
const code = script.content.replace(/from (['"])vue\1/g, 'from ' + JSON.stringify(import.meta.resolve('vue')))
const TerrainProfile = (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).default

const samples = [
  { distance_m:0, elevation_m:102, sight_m:103.65, clearance_m:1.65, resolution_m:7.4 },
  { distance_m:500, elevation_m:102, sight_m:118, clearance_m:16, resolution_m:14.8, zoom:13 },
  { distance_m:1000, elevation_m:105, sight_m:135, clearance_m:30, resolution_m:118.6 },
]
function render(fields = {}) {
  return renderToString(createSSRApp(TerrainProfile, {profile:{
    samples, distance_m:1000, target_height_m:30, observer_height_m:1.65,
    start_elevation_m:102, end_elevation_m:105, status:'likely_clear',
    zoom_levels:[10,13,14], finest_resolution_m:7.4, resolution_m:118.6,
    fallback_count:0, transition_conflict:false, ...fields,
  }}))
}

test('剖面区分沿途最细、最粗与滑块当前位置的像元间隔', async () => {
  const html = await render()
  assert.match(html, /Mapzen 地形 z10 \/ z13 \/ z14/)
  assert.match(html, /最细 7.4 m · 最粗 118.6 m/)
  assert.match(html, /aria-valuetext="距机位 500.0 m[^"]*此处像元间隔约 14.8 m · z13"/)
  assert.match(html, /不代表观测精度/)
  assert.doesNotMatch(html, /回退|过渡带/)
  const fine = await render({ samples:samples.map(p=>({...p, zoom:14, resolution_m:7.4})),
    zoom_levels:[14], resolution_m:7.4, obstruction_distance_m:0 })
  assert.match(fine, /此处像元间隔约 7.4 m/)
  assert.doesNotMatch(fine, /最粗|z10|z13/)
})

test('过渡带有分歧时收回确定判断，细网格回退数量单独说明', async () => {
  const html = await render({transition_conflict:true, reason:'估计开阔', fallback_count:4})
  assert.match(html, /地形剖面 · 遮挡待核对/)
  assert.match(html, /过渡带.*分歧/)
  assert.match(html, /4 个采样点的地形层不完整，已尝试回退/)
  assert.doesNotMatch(html, /未发现明显遮挡|估计开阔/)
})

test('旧版无逐点像元字段时只显示沿途值，缺测不伪造当前位置读数', async () => {
  const old = await render({
    samples:samples.map(({resolution_m, ...point})=>point), zoom_levels:undefined, finest_resolution_m:undefined,
  })
  assert.match(old, /沿途像元间隔约 118.6 m/)
  assert.doesNotMatch(old, /此处像元|z10|z13|z14|undefined|NaN/)
  const missing = await render({ samples:[samples[0], {...samples[1],resolution_m:null}, samples[2]] })
  assert.match(missing, /此处像元间隔未知/)
  const empty = await render({samples:[], zoom_levels:[], resolution_m:null, finest_resolution_m:null})
  assert.match(empty, /沿途像元间隔未知/)
  assert.doesNotMatch(empty, /<svg|NaN|undefined/)
})
