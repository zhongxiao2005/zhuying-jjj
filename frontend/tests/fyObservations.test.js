import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { fyAt, fyCatalog, observationWeight, useFyObservations } from '../src/useFyObservations.js'
import { minute, hour, day } from '../src/time.js'

const t = Date.parse('2026-12-23T07:00Z')
const now = t+30*minute
const meta = t => ({t,start:t+2000,end:t+13*minute,produced:t+23*minute})
const listing = {source:'fy4b',status:'manual',frames:[meta(t-15*minute),meta(t)]}
function frame(t) {
  return {...meta(t),width:168,height:160,row0:336,col0:1530,
    mask:Array(168*160).fill(3),top:Array(168*160).fill(0)}
}

test('风云目录去重排序，跳过过期、未发布、错序及越界扫描', () => {
  const cases = [...listing.frames,meta(now-day),meta(t),meta(t-1),meta(now),
    {...meta(t-hour),end:t},{...meta(t-hour),start:t},null]
  assert.deepEqual(fyCatalog({...listing,frames:cases},now),[meta(t),meta(t-15*minute)])
  assert.throws(() => fyCatalog({...listing,source:'satellite'},now))
  assert.throws(() => fyCatalog({...listing,frames:Array(97).fill(meta(t))},now))
})

test('风云历史不使用未来观测，90 分钟后停止作为当前观测，24 小时内仍可回看', () => {
  const frames = fyCatalog(listing,now)
  assert.equal(fyAt(frames,t-1,now).t,t-15*minute)
  assert.equal(fyAt(frames,t-16*minute,now),null)
  assert.equal(fyAt(frames,t+48*hour,now).t,t)
  assert.equal(fyAt(frames,t+91*minute,t+91*minute),null)
  assert.equal(fyAt(frames,t,t+23*hour).t,t)
  assert.equal(fyAt(frames,t,t+24*hour),null)
})

test('立体云只在短期使用已发布的近期卫星结果，起始 30 分钟满权重，两小时归零', () => {
  const f = meta(t)
  assert.equal(observationWeight(f,now,now),1)
  assert.equal(observationWeight(f,now+45*minute,now),.5)
  assert.equal(observationWeight(f,t+120*minute,now),0)
  assert.equal(observationWeight(f,t+48*hour,now),0)
  assert.equal(observationWeight(f,t+91*minute,t+91*minute),0)
  assert.equal(observationWeight(f,t,t),0)
  assert.equal(observationWeight(f,t-1,now),0)
  assert.equal(observationWeight(null,now,now),0)
})

test('风云请求按时次去重，迟到响应不能覆盖回看，切换图层复用本地帧', async context => {
  const scope = effectScope()
  context.after(() => scope.stop())
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const calls = []
  let finish
  const delayed = new Promise(resolve => { finish=resolve })
  context.mock.method(globalThis,'fetch', async path => {
    calls.push(path)
    if (path === '/api/clouds/fy4b') return Response.json(listing)
    if (path.endsWith('/'+t)) await delayed
    return Response.json(frame(Number(path.split('/').at(-1))))
  })
  const active=ref(false), time=ref(now)
  context.mock.method(Date,'now', () => now)
  const fy = scope.run(() => useFyObservations(active,time,ref(now)))
  assert.equal(calls.length,0)
  active.value = true
  await tick()
  assert.equal(calls.at(-1),'/api/clouds/fy4b/'+t)
  time.value=t-minute
  await tick()
  assert.equal(fy.frame.value.t,t-15*minute)
  finish()
  await tick()
  assert.equal(fy.frame.value.t,t-15*minute)
  time.value=t-2*minute
  await nextTick()
  assert.equal(calls.length,3)
  active.value=false
  await nextTick()
  assert.equal(fy.frame.value,null)
  active.value=true
  await tick()
  assert.equal(calls.length,4)
  assert.equal(fy.frame.value.t,t-15*minute)
})

const settle = () => new Promise(resolve => setImmediate(resolve))
const daily = {
  day:'2026-12-23', state:'updated', checked:now, requested:now-minute,
  canRequest:true, nextEligible:0, revision:'before',
}

async function dailySetup(context) {
  const scope = effectScope()
  context.after(() => scope.stop())
  context.mock.timers.enable({apis:['setTimeout']})
  const local = {now, data:{source:'fy4b', status:'ok', frames:[], daily}, posts:[]}
  context.mock.method(Date,'now',() => local.now)
  context.mock.method(globalThis,'fetch', async (path,options) => {
    if (options.method === 'POST') {
      local.posts.push({path,body:JSON.parse(options.body)})
      return local.submit()
    }
    if (path === '/api/clouds/fy4b/' + t) return Response.json(frame(t))
    return local.get ? local.get() : Response.json(local.data)
  })
  const active = ref(true), retry = ref(0), time = ref(now)
  const fy = scope.run(() => useFyObservations(active,time,ref(now),retry))
  await settle()
  async function tick(ms) { context.mock.timers.tick(ms); await settle() }
  return {local,fy,active,retry,time,tick}
}

test('风云同日检查需二次确认，等待时禁连点，排队后仅轮询本地目录', async context => {
  const {local,fy,retry,time,tick} = await dailySetup(context)
  assert.match(fy.dailyMessage.value,/15:30.*更新完成/)
  await fy.confirmRefresh()
  fy.beginRefresh()
  fy.cancelRefresh()
  await fy.confirmRefresh()
  assert.equal(local.posts.length,0)
  let accept
  local.submit = () => new Promise(resolve => { accept=resolve })
  fy.beginRefresh()
  const submitted = fy.confirmRefresh()
  assert.equal(fy.canRequest.value,false)
  fy.beginRefresh()
  await fy.confirmRefresh()
  assert.deepEqual(local.posts,[{path:'/api/clouds/fy4b/refresh',body:{day:daily.day,revision:daily.revision,confirm:true}}])
  const queued = {...daily, state:'pending', canRequest:false, revision:'queued', nextEligible:now+5*minute}
  accept(Response.json({...local.data,daily:queued}))
  await submitted
  assert.match(fy.dailyMessage.value,/预计 15:35 开始/)
  local.data.daily = {...queued,state:'updating'}
  await tick(3000)
  assert.match(fy.dailyMessage.value,/正在检查/)
  assert.equal(fy.canRequest.value,false)
  local.data.daily = {...daily,state:'unchanged',revision:'checked'}
  await tick(3000)
  assert.match(fy.dailyMessage.value,/暂无新配对/)
  assert.equal(fy.canRequest.value,true)
  time.value += hour
  retry.value++
  await tick(60000)
  assert.equal(local.posts.length,1)
})

test('关闭、目录版本变更和北京时间跨日均取消旧的风云确认，旧版目录不显示手动入口', async context => {
  const {local,fy,active,retry} = await dailySetup(context)
  fy.beginRefresh()
  active.value = false
  await nextTick()
  assert.equal(fy.confirmation.value,null)
  active.value = true
  await settle()
  fy.beginRefresh()
  local.data.daily = {...daily,revision:'new'}
  retry.value++
  await settle()
  assert.equal(fy.confirmation.value,null)
  fy.beginRefresh()
  local.now += day
  await fy.confirmRefresh()
  assert.match(fy.submitError.value,/跨日/)
  delete local.data.daily
  retry.value++
  await settle()
  assert.equal(fy.daily.value,null)
  assert.equal(fy.canRequest.value,false)
  assert.deepEqual(local.posts,[])
})

test('风云提交冲突显示服务端原因，断线或采集失败不重发 POST，保留有效配对', async context => {
  const {local,fy,retry,tick} = await dailySetup(context)
  local.data.frames = [meta(t)]
  retry.value++
  await settle()
  assert.equal(fy.frame.value.t,t)
  local.submit = () => Response.json({detail:'另一窗口已经提交'}, {status:409})
  fy.beginRefresh()
  await fy.confirmRefresh()
  assert.match(fy.submitError.value,/另一窗口已经提交.*不会自动重试/)
  await tick(60000)
  assert.equal(local.posts.length,1)
  local.submit = () => { throw Error('模拟 POST 超时') }
  local.get = () => { throw Error('服务中断') }
  fy.beginRefresh()
  await fy.confirmRefresh()
  await settle()
  assert.match(fy.submitError.value,/未能确认.*不会自动重试/)
  assert.equal(fy.canRequest.value,false)
  assert.equal(fy.frame.value.t,t)
  local.get = null
  local.data = {...local.data,status:'error',daily:{...daily,state:'error'}}
  await tick(5000)
  assert.match(fy.dailyMessage.value,/更新失败.*不会自动重试/)
  retry.value++
  await tick(60000)
  assert.equal(local.posts.length,2)
  assert.equal(fy.frame.value.t,t)
})

test('采集器恢复期间不因旧的登录失败记录重复要求验证', async context => {
  const {local,fy,retry} = await dailySetup(context)
  local.data.daily = {...daily,state:'login',canRequest:false}
  for (const status of ['stopped','starting','authorizing','login']) {
    local.data.status = status
    retry.value++
    await settle()
    assert.equal(fy.canRequest.value,false)
    assert.match(fy.dailyMessage.value,/上次.*未完成/)
    if (status === 'login') assert.match(fy.message.value,/手动验证.*login-fy4b\.bat/)
    else assert.doesNotMatch(fy.message.value,/login-fy4b|已失效/)
  }
  assert.deepEqual(local.posts,[])
})

test('升级沿用今天已采集的记录，重新登录后提示手动更新且不自动提交', async context => {
  const {local,fy,retry} = await dailySetup(context)
  local.data.daily = {...daily,revision:'prior-' + now}
  retry.value++
  await settle()
  assert.match(fy.dailyMessage.value,/今日已采集/)
  local.data.daily = {...daily,state:'login',canRequest:false}
  local.data.status = 'login'
  retry.value++
  await settle()
  assert.equal(fy.canRequest.value,false)
  local.data.daily = {...daily,state:'login',canRequest:true}
  local.data.status = 'ok'
  retry.value++
  await settle()
  assert.match(fy.dailyMessage.value,/请手动更新/)
  assert.equal(fy.canRequest.value,true)
  assert.deepEqual(local.posts,[])
})

test('确认时中止旧目录读取，迟到 GET 不覆盖已排队的提交', async context => {
  const {local,fy,retry} = await dailySetup(context)
  let finish
  local.get = () => new Promise(resolve => { finish=resolve })
  retry.value++
  local.submit = () => Response.json({...local.data,daily:{...daily,state:'pending',canRequest:false}})
  fy.beginRefresh()
  await fy.confirmRefresh()
  finish(Response.json(local.data))
  await settle()
  assert.equal(fy.daily.value.state,'pending')
  assert.equal(fy.canRequest.value,false)
  assert.equal(local.posts.length,1)
})
