import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readBook, planSnapshot, resolvePlan, stationRef } from '../src/planBook.js'
import { parseBeijingMinute, hour } from '../src/time.js'

const start = parseBeijingMinute('2026-12-31T19:00')
const spot = {id:1, name:'东灵山',lng:115.50,lat:39.98,photos:'private',field_notes:{secret:'private'}}
const other = {id:1000, name:'测试自建',lng:116.4,lat:39.9,is_custom:true}
const draft = {title:'跨年日出',spot,ms:start+11*hour,start,is3D:true,theme:'日出',height:200,
  target:{lng:115.52,lat:39.97,name:'手选目标',metadata:'private'},compared:[spot,other]}

test('跨年计划本机往返，按编号与站位恢复对比顺序，不持久化授权、天气或照片', () => {
  const saved = planSnapshot({...draft,forecast:'private',online:true})
  const raw = JSON.stringify({plans:[saved],favorites:[stationRef(other)]})
  assert.doesNotMatch(raw,/private|online|weather|photos|field_notes/)
  const restored = resolvePlan(readBook(raw).plans[0],[other,spot])
  assert.deepEqual(restored.compared,[spot,other])
  assert.equal(restored.spot,spot)
  assert.equal(restored.height,200)
  assert.equal(restored.target.approximate,false)
  assert.equal(restored.ms,start+11*hour)
  assert.equal(restored.theme,'日出')
})
test('保留连续无月筛选条件，重开时不得沿用原推荐结果', () => {
  const item = planSnapshot({...draft, theme:'星空', trip:{key:'night',moonless:60,score:100,fromDetail:true}})
  assert.deepEqual(item.trip,{key:'night',moonless:60,visible:false})
  for (const trip of [{key:'night',moonless:80},{key:'sunrise',moonless:30},{key:'night',visible:true}])
    assert.throws(() => planSnapshot({...draft,trip}))
})
test('只保留经验证的取景参数，缺目标和异常焦距不存储', () => {
  const lens = {focal:400,crop:1.5,portrait:true}
  assert.deepEqual(planSnapshot({...draft,lens:{...lens,custom:'x'}}).lens,lens)
  assert.throws(()=>planSnapshot({...draft,lens,target:null}))
  assert.throws(()=>planSnapshot({...draft,lens:{...lens,focal:401}}))
})

test('同 ID 异地、删除、目标撤回均不能静默恢复', () => {
  const saved = planSnapshot(draft)
  assert.match(resolvePlan(saved,[spot]).error,/对比机位/)
  assert.match(resolvePlan(saved,[{...spot,lng:115.51},other]).error,/改变/)
  assert.match(resolvePlan({...saved,target:{...saved.target,id:2}},[spot,other]).error,/目标/)
})
test('损坏记录、越界站位、临时点、重复对比和超时段均拦截', () => {
  assert.deepEqual(readBook(null), {plans:[], favorites:[]})
  for (const override of [{title:''},{height:-1},{theme:'原始'}, {spot:{...spot,temporary:true}},
    {ms:start+49*hour},{target:{lng:10,lat:40}},{compared:[other,other]},{is3D:'yes'}]) {
    assert.throws(() => planSnapshot({...draft,...override}))
  }
  for (const bad of ['{','{}','null',JSON.stringify({plans:[draft,draft],favorites:[]})]) assert.throws(()=>readBook(bad))
})
