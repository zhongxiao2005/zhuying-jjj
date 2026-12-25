import test from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, ref, shallowRef, nextTick } from 'vue'
import { useCatalogRecovery } from '../src/useCatalogRecovery.js'
import { useCloudProfile } from '../src/useCloudProfile.js'
import { useFyObservations } from '../src/useFyObservations.js'

const settle = () => new Promise(resolve => setImmediate(resolve))
function setup(t) {
  const page = globalThis.document = new EventTarget()
  const scope = effectScope()
  t.after(() => { scope.stop(); delete globalThis.document })
  t.mock.timers.enable({apis:['setTimeout']})
  async function tick(ms) {
    await nextTick()
    t.mock.timers.tick(ms)
    await settle()
  }
  function hide(hidden) {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  return {scope, tick, hide}
}

test('首屏离线和运行中断均自动重读目录，逐步退避，不重放写操作，隐藏或编辑暂停', async t => {
  const {scope, tick, hide} = setup(t)
  const catalog = ref('loading'), busy = ref(false)
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.method])
    return Response.json({service:'another',status:'ok'})
  })
  let attempts = 0
  scope.run(() => useCatalogRecovery(catalog,busy,() => {
    if (++attempts >= 2) catalog.value = 'online'
  }))
  catalog.value = 'offline'
  await tick(4999)
  assert.equal(attempts,0)
  await tick(1)
  await tick(9999)
  assert.equal(attempts,1)
  await tick(1)
  assert.equal(catalog.value,'online')
  await tick(30000)
  assert.deepEqual(calls,[['/api/health','GET']])
  assert.equal(catalog.value,'offline')
  busy.value = true
  await tick(60000)
  busy.value = false
  hide(true)
  await tick(60000)
  assert.equal(attempts,2)
  hide(false)
  await tick(0)
  assert.equal(attempts,3)
  assert.equal(catalog.value,'online')
  scope.stop()
  await tick(60000)
  assert.equal(calls.length,1)
})

test('重读期间进入编辑，旧响应失效，退出编辑后再次重连', async t => {
  const {scope,tick} = setup(t)
  const catalog = ref('offline'), busy = ref(false)
  const requests = []
  scope.run(() => useCatalogRecovery(catalog,busy,signal =>
    new Promise(resolve => requests.push({signal,resolve}))))
  await tick(5000)
  busy.value = true
  await nextTick()
  assert.ok(requests[0].signal.aborted)
  requests[0].resolve()
  await tick(60000)
  assert.equal(requests.length,1)
  busy.value = false
  await tick(5000)
  assert.equal(requests.length,2)
  requests[1].resolve()
})

test('风云目录自动重连，区分本地中断、待登录、需验证、采集中断与无配对', async t => {
  const {scope,tick} = setup(t)
  let status
  const calls = []
  t.mock.method(globalThis,'fetch',async (path,options) => {
    calls.push([path,options.method])
    if (!status) throw Error('模拟本地连接中断')
    return Response.json({source:'fy4b',status,frames:[]})
  })
  const active = ref(true), now = ref(Date.now()), retry = ref(0)
  const fy = scope.run(() => useFyObservations(active,now,now,retry))
  await settle()
  assert.match(fy.message.value,/本地.*自动重连/)
  status = 'manual'
  await tick(5000)
  assert.match(fy.message.value,/未启动.*login-fy4b/)
  for (const [next, hint] of [['authorizing',/专用窗口/],['stopped',/尝试恢复/],['login',/手动验证.*login-fy4b/]]) {
    status = next
    await tick(10000)
    assert.ok(fy.warning.value)
    assert.match(fy.message.value,hint)
  }
  status = 'ok'
  retry.value++
  await settle()
  assert.equal(fy.frame.value,null)
  assert.equal(fy.warning.value,false)
  assert.match(fy.message.value,/自动更新/)
  active.value = false
  await tick(60000)
  assert.equal(calls.length,6)
  assert.ok(calls.every(([path,method]) => path === '/api/clouds/fy4b' && method === 'GET'))
})

test('当前剖面断线两次后，下一份就绪清单恢复同一时次，后台重试不触发人工刷新', async t => {
  const {scope,tick} = setup(t)
  const frame = {run:1000,t:2000,width:2,height:2,bounds:[116,38,118,40]}
  const target = shallowRef(null)
  const calls = []
  let online = false
  t.mock.method(globalThis,'fetch',async url => {
    if (url === '/terrain/jjj-z7.bin') return new Response(new Uint16Array(768*1024).fill(1500))
    if (url.startsWith('/api/clouds/profiles')) {
      if (!online) throw Error('服务已停止')
      return Response.json({offline:false,refreshing:false,ready:1,expected:1,frames:[{...frame,status:'ready'}]})
    }
    calls.push(url)
    if (!online) throw Error('帧读取中断')
    const levels = [1000,950,900,850,800,700,600,500,400,300,250,200].map((hpa,i) =>
      ({hpa,height:Array(4).fill(i*1000),water:Array(4).fill(0)}))
    return Response.json({status:'ready',frame:{...frame,levels}})
  })
  const cloud = scope.run(() => useCloudProfile(target))
  await settle()
  target.value = frame
  await settle()
  await tick(8000)
  assert.equal(calls.length,2)
  assert.equal(cloud.profile.value,null)
  online = true
  await tick(7000)
  assert.equal(cloud.profile.value?.t,frame.t)
  await tick(30000)
  assert.equal(calls.length,3)
  assert.ok(calls.every(url => !url.includes('retry=true')))
})
