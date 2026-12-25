import test from 'node:test'
import assert from 'node:assert/strict'
import { computed, effectScope, nextTick, shallowRef } from 'vue'
import { useCloudProfile } from '../src/useCloudProfile.js'
import { volumeSummary } from '../src/cloudVolumeData.js'

const run = Date.parse('2026-12-22T18:00:00Z')
const step = 3 * 3600_000
const batch = Array.from({length:18}, (_,i) => ({
  run, t:run + (i+2)*step, width:2, height:2, bounds:[116,38,118,40],
}))
const list = items => ({
  expected:items.length, ready:items.length, offline:false, refreshing:false,
  frames:items.map(({run,t}) => ({run,t,status:'ready'})),
})
function ready(frame) {
  const levels = [1000,950,900,850,800,700,600,500,400,300,250,200].map((hpa,i) => ({
    hpa, height:Array(4).fill(i*1000-50), water:Array(4).fill(i <= 2 ? 50000 : 0),
  }))
  return { status:'ready', offline:false, frame:{...frame,levels} }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

function setup(t) {
  const scope = effectScope()
  const target = shallowRef(null), frames = shallowRef([])
  const page = new EventTarget()
  globalThis.document = page
  t.after(() => { scope.stop(); delete globalThis.document })
  t.mock.timers.enable({apis:['setTimeout']})
  const requests = [], manifests = []
  const server = { manifest:list(batch), fetch:frame => ready(frame) }
  t.mock.method(globalThis, 'fetch', async (url,{signal}) => {
    if (url === '/terrain/jjj-z7.bin') return new Response(new Uint16Array(768*1024).fill(1500))
    const {pathname,searchParams} = new URL(url,'http://localhost')
    if (pathname === '/api/clouds/profiles') {
      manifests.push(url)
      return Response.json(server.manifest)
    }
    const match = batch.find(f => f.t === Number(searchParams.get('t')))
    const requestedRun = Number(searchParams.get('run'))
    const frame = match.run === requestedRun ? match : {...match,run:requestedRun}
    const cached = searchParams.get('cached') === '1'
    requests.push({frame,cached,signal,url})
    return Response.json(await server.fetch(frame,cached))
  })
  const api = scope.run(() => useCloudProfile(target,frames))
  async function tick(ms) { t.mock.timers.tick(ms); await settle() }
  async function hide(hidden) {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
    await settle()
  }
  return { ...api, scope, target, frames, requests, manifests, server, tick, hide }
}

test('首次只预热后台，立体模式优先前台，按距离读齐首尾 18 帧并在本机即时切换', async t => {
  const {target,frames,requests,manifests,progress,profile,getProfile,tick} = setup(t)
  await tick(60_000)
  assert.deepEqual(manifests,['/api/clouds/profiles'])
  assert.equal(requests.length,0)
  assert.equal(getProfile(),null)
  assert.equal(getProfile(null),null)
  const neighbor = computed(() => getProfile(batch[7]))
  assert.equal(neighbor.value,null)
  target.value = batch[8]
  frames.value = [...batch, {...batch[7],run:run-step}]
  await settle()
  assert.equal(requests[0].cached,false)
  assert.equal(requests[0].frame,batch[8])
  assert.equal(manifests.at(-1),'/api/clouds/profiles?at='+batch[8].t)
  assert.equal(neighbor.value?.t,batch[7].t)
  assert.equal(profile.value.t,batch[8].t)
  assert.ok(profile.value.levels[0].height instanceof Int16Array)
  assert.equal(profile.value.levels[0].height[0],-50)
  assert.ok(profile.value.levels[0].water instanceof Uint16Array)
  assert.equal(profile.value.levels[0].water[0],50000)
  assert.equal(volumeSummary(profile.value).min,1950)
  for (let i=0; i<18; i++) await tick(50)
  assert.equal(requests.length,18)
  assert.ok(requests.slice(1).every(q => q.cached))
  assert.equal(new Set(requests.map(q => q.frame.t)).size,18)
  const distance = requests.map(q => Math.abs(q.frame.t-batch[8].t))
  assert.deepEqual(distance,[...distance].sort((a,b)=>a-b))
  assert.equal(progress.value.loaded,18)
  assert.deepEqual(progress.value.slots.map(s => s.loaded),Array(18).fill(true))
  assert.equal(getProfile({...batch[7],run:run-step}),null)
  assert.equal(getProfile({...batch[7],width:4}),null)
  for (const frame of batch) {
    target.value = frame
    assert.equal(profile.value.t,frame.t)
    await nextTick()
  }
  assert.equal(requests.length,18)
})

test('命中在途预读直接接用，只读未命中立即转为前台请求，切换不串帧', async t => {
  const {target,frames,requests,profile,server,tick} = setup(t)
  let finish
  server.fetch = (frame,cached) => cached ? new Promise(resolve => { finish = resolve }) : ready(frame)
  frames.value = batch
  target.value = batch[0]
  await settle()
  assert.equal(requests.length,2)
  target.value = batch[1]
  await nextTick()
  assert.equal(profile.value,null)
  assert.equal(requests.length,2)
  finish(ready(batch[1]))
  await tick(0)
  assert.equal(profile.value.t,batch[1].t)
  await tick(100)
  assert.equal(requests[2].frame,batch[2])
  target.value = batch[2]
  await nextTick()
  finish({status:'unavailable'})
  await settle()
  assert.equal(requests.length,4)
  assert.equal(requests[3].cached,false)
  assert.equal(profile.value.t,batch[2].t)
})

test('清单无效时仍能单帧加载，保留轮询、拒收越界数据并允许手动重试', async t => {
  const {target,frames,server,progress,profile,profileState,retryProfile,requests,tick} = setup(t)
  await settle()
  server.manifest = {source:'profiles',frames:batch}
  frames.value = batch
  target.value = batch[3]
  server.fetch = frame => {
    if (requests.length === 1) return {status:'loading'}
    const data = ready(frame)
    if (requests.length === 2) data.frame.levels[1].water[0] = 65536
    return data
  }
  await settle()
  assert.equal(progress.value.expected,0)
  assert.equal(profileState.value.status,'loading')
  await tick(1500)
  assert.equal(profileState.value.status,'unavailable')
  assert.equal(profile.value,null)
  retryProfile()
  await settle()
  assert.equal(profile.value.t,batch[3].t)
  assert.match(requests.at(-1).url,/retry=true/)
  assert.equal(requests.filter(q => !q.cached).length,3)
})

test('剖面单独缺帧时手动重试立即刷新清单，只补未载入的末帧', async t => {
  const {target,frames,requests,manifests,progress,server,tick,refreshWindow} = setup(t)
  server.manifest = list(batch)
  server.manifest.frames.at(-1).status = 'unavailable'
  server.manifest.ready--
  await settle()
  target.value = batch[0]
  frames.value = batch
  await settle()
  for (let i=0; i<18; i++) await tick(50)
  assert.equal(progress.value.loaded,17)
  server.manifest = list(batch)
  await refreshWindow(true)
  await settle()
  assert.match(manifests.at(-1),/retry=true/)
  assert.equal(progress.value.loaded,18)
  assert.equal(requests.length,18)
  assert.equal(requests.at(-1).frame,batch.at(-1))
  assert.ok(requests.at(-1).cached)
})

test('切后台或关闭取消浏览器请求，迟到响应不会显示，恢复后继续装载', async t => {
  const {target,frames,requests,manifests,profile,scope,server,hide,tick} = setup(t)
  const replies = []
  server.fetch = frame => new Promise(resolve => replies.push(()=>resolve(ready(frame))))
  frames.value = batch
  target.value = batch[0]
  await settle()
  assert.equal(requests.length,2)
  await hide(true)
  assert.ok(requests.every(r => r.signal.aborted))
  for (const finish of replies) finish()
  const before = manifests.length
  await tick(90_000)
  assert.equal(manifests.length,before)
  assert.equal(requests.length,2)
  assert.equal(profile.value,null)
  server.fetch = ready
  await hide(false)
  assert.equal(profile.value.t,batch[0].t)
  target.value = null
  frames.value = []
  await settle()
  const count = requests.length
  await tick(90_000)
  assert.equal(requests.length,count)
  scope.stop()
  await hide(true)
  await hide(false)
  assert.equal(requests.length,count)
})

test('冷启动空清单仍提供预计数，换起报后保留旧帧，清单报就绪时恢复先前缺帧', async t => {
  const {target,frames,requests,server,profile,profileState,progress,getProfile,tick} = setup(t)
  await settle()
  const fresh = {...batch[0],run:run+step}
  server.manifest = {...list([]), expected:18, refreshing:true}
  frames.value = [batch[0],fresh]
  target.value = batch[0]
  await settle()
  const old = profile.value
  assert.equal(old.run,run)
  assert.equal(progress.value.expected,18)
  assert.deepEqual(progress.value.slots,[])
  server.fetch = () => ({status:'unavailable',offline:true})
  server.manifest = {...list([fresh]), ready:0, refreshing:true}
  server.manifest.frames[0].status = 'queued'
  target.value = fresh
  await settle()
  assert.equal(profile.value,null)
  assert.equal(profileState.value.status,'unavailable')
  await tick(2000)
  assert.equal(progress.value.slots[0].loaded,false)
  server.fetch = ready
  server.manifest = list([fresh])
  await tick(2000)
  assert.equal(profile.value.run,fresh.run)
  assert.equal(getProfile(batch[0]),old)
  assert.equal(progress.value.slots[0].loaded,true)
  assert.equal(requests.length,3)
})

test('弱网短时中断自动重试一次，仍失败可手动恢复，用户切换时次取消旧请求', async t => {
  const {target,requests,server,profile,profileState,retryProfile,tick} = setup(t)
  server.fetch = () => { throw Error('模拟断网') }
  target.value = batch[1]
  await settle()
  assert.equal(profileState.value.status,'unavailable')
  await tick(8000)
  await tick(8000)
  assert.equal(requests.length,2)
  let deliver
  server.fetch = () => new Promise(resolve => { deliver = resolve })
  retryProfile()
  await nextTick()
  server.fetch = ready
  target.value = batch[2]
  await settle()
  assert.ok(requests[2].signal.aborted)
  deliver(ready(batch[1]))
  await settle()
  assert.equal(profile.value.t,batch[2].t)
})
