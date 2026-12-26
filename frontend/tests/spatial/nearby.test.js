import { test } from 'node:test'
import assert from 'node:assert/strict'
import fixture from './cases.json' with {type:'json'}
import { spots } from '../../src/demo.js'
import { matches } from '../../src/catalog.js'
import { inside } from '../../src/spatial/geometry.js'
import { effectScope, nextTick, reactive, shallowRef } from 'vue'
import { circle, lookup, useNearbyDistances, validRadius, within } from '../../src/spatial/nearby.js'

for (const {id,input,expected} of fixture.cases.filter(c=>c.id.startsWith('S1'))) {
  test(id, () => {
    const center = spots.find(s=>s.id===input.center_id)
    const visible = spots.filter(s=>matches(s,{...input,region:'全部',bortle:9,text:''}))
    const rows = within(visible,center,input.radius_km)
    assert.deepEqual(rows.map(r=>({id:r.spot.id,distance_km:+r.km.toFixed(6)})),expected.offline_sphere)
  })
}
test('半径范围与闭环', () => {
  for (const n of ['',0,-1,1501,Infinity,NaN,'abc',null,true]) assert.equal(validRadius(n),false)
  assert.ok(validRadius(1500))
  const ring = circle(spots[0],20)
  assert.equal(ring.length,721)
  assert.deepEqual(ring[0],ring.at(-1))
})
test('交集、去重、原始距离边界、同距按 ID', () => {
  const input = [spots[1],spots[0],spots[0],spots[2],spots[3]]
  const data = [0,20,20,20,20.00001,0].map((distance_km,id)=>({properties:{id,distance_km}}))
  const rows = within(input,spots[3],20,data)
  assert.deepEqual(rows.map(r=>r.spot.id),[1,3])
  assert.equal(rows[0].spot,spots[0])
  assert.equal(within(spots,{lng:115.5,lat:39.98},0.1)[0].spot.id,1)
})
test('国贸球面周边包含圆上的 720 个样点，不纳入半径外 0.1 毫米的点', () => {
  const center = spots.find(s=>s.id===7)
  for (const km of [5,10,20,50,100,1500]) {
    const samples = r => circle(center,r).slice(0,-1).map(([lng,lat],i)=>({id:i+100,lng,lat}))
    assert.equal(within(samples(km),center,km).length,720)
    assert.equal(within(samples(km+1e-7),center,km).length,0)
  }
  // 使用接口结果时，保持原始椭球距离的边界。
  const outside = [{properties:{id:100,distance_km:20+1e-12}}]
  assert.equal(within([{id:100}],center,20,outside).length,0)
})
test('在线范围圈与 PostGIS ST_Project 一致，国贸 5.55 km 仅离线球面时包含正阳门', () => {
  const center = spots.find(s=>s.id===7)
  const target = spots.find(s=>s.id===28)
  const sphere = circle(center,5.55), ellipsoid = circle(center,5.55,true)
  assert.deepEqual(inside([target],sphere),[target])
  assert.deepEqual(inside([target],ellipsoid),[])
  const far = circle(center,1500,true)
  // 本机 ST_Project(国贸::geography, 米, radians(方位角)) 的 WGS84 对照点。
  for (const [ring,az,x,y] of [
    [ellipsoid,0,116.462,39.95898497552],
    [ellipsoid,90,116.52690687571,39.90898183550],
    [ellipsoid,234.5,116.40918059015,39.87996134692],
    [far,25.5,125.77013861434,51.76129849248],
    [far,149,124.27080793660,28.03794821563],
    [far,290,98.99552393970,43.24827877091],
  ]) {
    const [lng,lat] = ring[2*az]
    assert.ok(Math.abs(lng-x)<1e-8 && Math.abs(lat-y)<1e-8)
  }
})
test('请求失败降级，取消单独处理', async () => {
  const c = new AbortController()
  const fail = async () => {throw Error('offline')}
  assert.equal(await lookup(spots[0],20,c.signal,fail),null)
  c.abort()
  await assert.rejects(lookup(spots[0],20,c.signal,fail))
})

test('周边检索保留筛选前的中心，目录新增、移动、删除后重算并丢弃迟到的结果', async t => {
  const props = reactive({
    catalogRevision:[{id:1,lng:116,lat:39},{id:2,lng:116.01,lat:39}],
    spots:[], offline:false,
  })
  props.spots = props.catalogRevision.slice()
  const active = shallowRef({type:'near',center:props.spots[0],km:20})
  const calls = []
  const fetchApi = (url,{signal}) => new Promise(resolve => calls.push({url,signal,resolve}))
  const scope = effectScope()
  t.after(() => scope.stop())
  const { features, pending } = scope.run(() => useNearbyDistances(active,props,fetchApi))
  const complete = async (i, id) => {
    calls[i].resolve({features:[{properties:{id,distance_km:1}}]})
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(calls[0].url,'/spots/1/nearby?radius_km=20')
  props.spots = [props.spots[1]]
  await complete(0,2)
  assert.equal(calls.length,1)
  assert.equal(active.value.center.id,1)
  assert.equal(features.value[0].properties.id,2)
  props.catalogRevision.push({id:3,lng:116.02,lat:39})
  await nextTick()
  assert.equal(features.value,null)
  assert.equal(pending.value,true)
  props.catalogRevision[1].lng = 118.25
  await nextTick()
  assert.equal(calls[1].signal.aborted,true)
  await complete(2,3)
  await complete(1,2)
  assert.equal(features.value[0].properties.id,3)
  props.catalogRevision = [{id:1,lng:116.03,lat:39},...props.catalogRevision.slice(1)]
  await nextTick()
  assert.equal(calls.length,4)
  assert.equal(active.value.center.lng,116.03)
  assert.equal(features.value,null)
  props.catalogRevision.shift()
  await nextTick()
  assert.equal(calls[3].signal.aborted,true)
  assert.equal(active.value,null)
  assert.equal(pending.value,false)
})

test('断网立即释放周边请求，重连后重试，组件卸载后停止请求', async () => {
  const props = reactive({offline:false})
  const active = shallowRef({type:'near',center:spots[0],km:20})
  const signals = []
  const fetchApi = (_, {signal}) => new Promise(() => signals.push(signal))
  const scope = effectScope()
  const { pending } = scope.run(() => useNearbyDistances(active,props,fetchApi))
  props.offline = true
  await nextTick()
  assert.equal(signals[0].aborted,true)
  assert.equal(pending.value,false)
  props.offline = false
  await nextTick()
  assert.equal(signals.length,2)
  scope.stop()
  assert.equal(signals[1].aborted,true)
})
