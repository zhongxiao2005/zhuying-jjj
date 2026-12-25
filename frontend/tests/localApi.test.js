import { test } from 'node:test'
import assert from 'node:assert/strict'
import http, { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { Readable } from 'node:stream'
import { localApi } from '../localApi.js'
import api from '../../api-version.json' with { type:'json' }

async function listen(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}
const healthy = {service:'zhuying', status:'ok', version:`${api.major}.0.0`}
async function fixture(t, count = 2) {
  const sent = []
  const health = [healthy, healthy]
  const service = i => listen(t, async (req,res) => {
    if (req.url === '/api/health') return res.end(JSON.stringify(health[i]))
    let body = ''
    for await (const chunk of req) body += chunk
    sent.push({i, body, path:req.url, cookies:req.headers.cookie})
    if (req.url === '/api/stop') return res.destroy()
    if (req.url === '/api/move') {
      res.writeHead(307,{location:'/api/another'})
      return res.end()
    }
    res.writeHead(201,{'content-type':'application/json'})
    res.end(JSON.stringify({ok:true}))
  })
  const app = localApi(...await Promise.all(Array.from({length:count}, (_, i) => service(i))))
  const port = await listen(t,(req,res) => app(req,res,() => res.end('web')))
  function call(path = '/api/spots?example=1', origin) {
    return fetch('http://127.0.0.1:'+port+path,{ method:'POST',
      body:'{"local":true}',headers:{cookie:'local=example','content-type':'application/json',
        origin:origin ?? 'http://127.0.0.1:'+port} })
  }
  return { sent, health, call }
}

test('优先新版主接口，有旧进程时仅转到已核验的并行接口，故障恢复不重启前端', async t => {
  const {health, sent, call} = await fixture(t)
  assert.equal(await (await call('/')).text(),'web')
  assert.equal((await call()).status,201)
  assert.deepEqual(sent[0],{i:0,body:'{"local":true}',path:'/api/spots?example=1',cookies:undefined})
  health[0] = {service:'zhuying',status:'ok'}
  health[1] = {}
  assert.equal((await call()).status,503)
  assert.equal(sent.length,1)
  health[1] = healthy
  assert.deepEqual(await (await call()).json(),{ok:true})
  assert.equal(sent.at(-1).i,1)
  health[0].version = '1.0.0'
  assert.equal((await call()).status,201)
  assert.equal(sent.at(-1).i,1)
  health[0] = healthy
  assert.equal((await call()).status,201)
  assert.equal(sent.at(-1).i,0)
})
test('旧版仅探测健康状态，机位和对比请求仅交给兼容服务', async t => {
  const {health, sent, call} = await fixture(t)
  for (const version of ['8.0.0','18.0.0','28.0.0',`${api.major-1}.9.9`]) {
    health[0] = {...healthy, version}
    health[1] = {...healthy, version:`${api.major-1}.0.0`}
    const count = sent.length
    assert.equal((await call()).status,503)
    assert.equal(sent.length,count)
    health[1] = healthy
    assert.equal((await call()).status,201)
    assert.equal(sent.at(-1).i,1)
  }
})
test('服务身份异常、较低版本、非本机页面均不接收坐标或表单', async t => {
  const {health, sent, call} = await fixture(t)
  assert.equal((await call('/api/spots','http://localhost:2001')).status,403)
  for (const invalid of [{service:'other'}, {status:'error'}, {version:'5.0.0'}, {version:'bad'}, {version:null}]) {
    health[0] = {...healthy,...invalid}
    assert.equal((await call()).status,503)
  }
  assert.equal(sent.length,0)
})
test('两个旧版共存时才探测第三端口，身份不符或全为旧版时拒绝转发', async t => {
  const {health, sent, call} = await fixture(t, 3)
  health[0] = {...healthy,version:'18.0.0'}
  health[1] = {...healthy,version:`${api.major-1}.0.0`}
  health[2] = healthy
  assert.equal((await call()).status, 201)
  assert.equal(sent.at(-1).i, 2)
  health[1] = {status:'ok',service:'unknown'}
  assert.equal((await call()).status, 503)
  health[1] = health[2] = health[0]
  assert.equal((await call()).status, 503)
  assert.equal(sent.length, 1)
})
test('默认第四端口仅在前三个端口均为已知旧版时探测，不越过未知服务', async t => {
  // 拦截默认端口的健康检查，不访问或绑定工作站上的实际端口。
  const attempts = []
  const versions = ['42.0.0', '45.0.0', '47.0.0', healthy.version]
  const get = t.mock.method(http, 'get', ({hostname, port, path}, reply) => {
    assert.equal(hostname, '127.0.0.1')
    assert.equal(path, '/api/health')
    attempts.push(port)
    const body = JSON.stringify({...healthy, version:versions[port-8000]})
    const response = Readable.from([Buffer.from(body)])
    reply(Object.assign(response, {statusCode:200, headers:{}}))
    return response
  })
  syncBuiltinESMExports()
  try {
    const app = localApi()
    const req = {method:'GET', headers:{host:'127.0.0.1:5173'}, url:'/api/health'}
    const res = {writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) }}
    await app(req,res)
    assert.deepEqual(attempts,[8000,8001,8002,8003])
    assert.equal(res.status,200)
    assert.deepEqual(res.body,healthy)
    attempts.length = 0
    versions[2] = 'invalid'
    await app(req,res)
    assert.deepEqual(attempts,[8000,8001,8002])
    assert.equal(res.status,503)
  } finally {
    get.mock.restore()
    syncBuiltinESMExports()
  }
})
test('低位端口释放后仍能重连守护中的新版，返回故障状态的服务不能跳过', async t => {
  const transient = createServer((req, res) => { res.writeHead(503); res.end() })
  await new Promise(resolve => transient.listen(0, '127.0.0.1', resolve))
  const first = transient.address().port
  const active = await listen(t, (req, res) => res.end(JSON.stringify(healthy)))
  const app = localApi(first, active)
  const port = await listen(t, (req, res) => app(req, res))
  const url = 'http://127.0.0.1:' + port + '/api/health'
  try {
    assert.equal((await fetch(url)).status, 503)
  } finally {
    await new Promise(resolve => transient.close(resolve))
  }
  assert.deepEqual(await (await fetch(url)).json(), healthy)
})

test('对意外跳转与写入中断不重复提交', async t => {
  const {sent, call} = await fixture(t)
  assert.equal((await call('/api/move')).status,502)
  assert.equal((await call('/api/stop')).status,503)
  assert.deepEqual(sent.map(s=>s.path),['/api/move','/api/stop'])
})

test('GET 和 HEAD 复用本次核验的健康响应，旧版共存时每端只查一次', async t => {
  const hits = [0, 0]
  const service = i => listen(t, (req, res) => {
    hits[i]++
    res.end(JSON.stringify(i ? { ...healthy, spots: 29, sequence: hits[i] } : { service:'zhuying', status:'ok' }))
  })
  const app = localApi(await service(0), await service(1))
  const port = await listen(t, (req, res) => app(req, res))
  const url = 'http://127.0.0.1:' + port + '/api/health'
  const first = await fetch(url)
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await first.json(), { ...healthy, spots:29, sequence:1 })
  assert.deepEqual(hits, [1, 1])
  const head = await fetch(url + '?fresh=1', { method:'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.equal(head.headers.get('content-length'), first.headers.get('content-length'))
  assert.deepEqual(hits, [2, 2])
})

test('仅重叠的读取合并探测，写入另行核验，结束后立刻重新探测', async t => {
  const gate = Promise.withResolvers()
  let probes = 0, arrivals = 0, writes = 0
  const target = await listen(t, async (req, res) => {
    if (req.url === '/api/health') {
      probes++
      await gate.promise
      return res.end(JSON.stringify(healthy))
    }
    if (req.method === 'POST') writes++
    res.end('ok')
  })
  const app = localApi(target, target)
  const port = await listen(t, (req, res) => {
    const pending = app(req, res)
    if (++arrivals === 4) gate.resolve()
    return pending
  })
  const call = (path, method = 'GET') => fetch('http://127.0.0.1:' + port + '/api/' + path,
    { method, signal:AbortSignal.timeout(5000) })
  const batch = await Promise.all([call('health'), call('spots'), call('zones'), call('spots', 'POST')])
  assert.deepEqual(batch.map(res => res.status), [200, 200, 200, 200])
  await Promise.all(batch.map(res => res.text()))
  assert.equal(probes, 2)
  assert.equal(writes, 1)
  assert.deepEqual(await (await call('health')).json(), healthy)
  assert.equal(probes, 3)
})

test('只接受 HTTP 200 和不超过 4096 字节的健康数据，拒绝后下一请求立即恢复', async t => {
  const raw = JSON.stringify({ ...healthy, label:'机位' })
  const exact = raw + ' '.repeat(4096 - Buffer.byteLength(raw))
  let status = 200, body = exact, chunks = false, writes = 0
  const target = await listen(t, (req, res) => {
    if (req.url !== '/api/health') {
      writes++
      return res.end('saved')
    }
    res.statusCode = status
    if (chunks) res.write(raw)
    res.end(chunks ? body.slice(raw.length) : body)
  })
  const app = localApi(target, target)
  const port = await listen(t, (req, res) => app(req, res))
  const call = () => fetch('http://127.0.0.1:' + port + '/api/spots', {method:'POST', body:'test'})
  const rejected = [[201, raw], [503, raw], [200, exact + ' '], [200, exact + ' ', true], [200, 'bad']]
  for ([status, body, chunks = false] of rejected) {
    assert.equal((await call()).status, 503)
  }
  assert.equal(writes, 0)
  body = exact
  assert.equal(await (await call()).text(), 'saved')
  assert.equal(writes, 1)
})
