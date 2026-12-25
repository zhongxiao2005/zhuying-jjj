import { get, request } from 'node:http'
import { resolve } from 'node:path'
import { watchGuard } from './guardWatch.js'
import controller from '../scripts/frontend-control.cjs'
import api from '../api-version.json' with { type:'json' }

// 与 scripts/backend.py 一致。只读回环地址，拒绝重定向和过大的响应（含分块传输）。
function healthBody(port) {
  return new Promise((resolve, reject) => {
    const req = get({ hostname:'127.0.0.1', port, path:'/api/health', agent:false,
      signal:AbortSignal.timeout(3000) }, response => {
      const buffer = Buffer.alloc(4096)
      let length = 0
      response.on('error', reject)
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > buffer.length) {
        response.destroy()
        return resolve(null)
      }
      response.on('data', chunk => {
        if (length + chunk.length > buffer.length) {
          response.destroy()
          return resolve(null)
        }
        length += chunk.copy(buffer, length)
      })
      response.on('end', () => resolve(buffer.subarray(0, length)))
    })
    req.on('error', reject)
  })
}

// 旧版服务也会返回 ok。转发坐标或表单前确认当前端口提供本项目新版接口。
async function probe(port) {
  try {
    const body = await healthBody(port)
    if (!body) return null
    const data = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(body))
    if (data.service !== 'zhuying' || data.status !== 'ok') return null
    if (!Object.hasOwn(data, 'version')) return 'legacy'
    if (typeof data.version === 'string' && /^\d+\.\d+\.\d+$/.test(data.version)) {
      const major = Number(data.version.split('.')[0])
      // 与启动器共用最低接口版本。旧版不接收坐标和表单。
      if (major === 1 || (major >= 8 && major < api.major)) return 'legacy'
      if (major >= api.major) return { port, body }
    }
  } catch (error) {
    // 守护仍在较高端口时，之前运行旧版的端口可能已经释放。
    if (error?.code === 'ECONNREFUSED') return 'free'
  }
  return null
}

async function resolveBackend(ports) {
  for (const port of ports) {
    const result = await probe(port)
    // 仅跳过空闲端口和已核验的旧版。超时、身份不明或服务故障时停止。
    if (result !== 'legacy' && result !== 'free') return result
  }
  return null
}

function fail(res, status, detail) {
  if (res.destroyed) return
  if (res.headersSent) return res.destroy()
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
  res.end(JSON.stringify({detail}))
}

// 仅同时到达的只读请求共用尚未结束的探测。写请求各自验证，成功和失败均不跨批缓存。
export function localApi(...ports) {
  if (!ports.length) ports = [8000, 8001, 8002, 8003]
  let checking
  return async (req, res, next) => {
    if (!req.url?.startsWith('/api/')) return next()
    const host = req.headers.host
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      return fail(res,403,'仅支持从本机页面访问')
    }
    if (!['GET','HEAD','POST','PUT','DELETE'].includes(req.method)) return fail(res,405,'不支持的操作')
    const readOnly = req.method === 'GET' || req.method === 'HEAD'
    if (readOnly) checking ??= resolveBackend(ports).finally(() => { checking = null })
    const backend = await (readOnly ? checking : resolveBackend(ports))
    if (res.destroyed) return
    if (!backend) return fail(res,503,'本机新版接口暂不可用，请运行 start.bat 后重连机位库。')
    const { port, body } = backend
    // 直接使用已核验的这次响应，避免健康检查再次连库。
    if (readOnly && req.url.split('?')[0] === '/api/health') {
      res.writeHead(200, { 'Content-Type':'application/json; charset=utf-8', 'Content-Length':body.length,
        'Cache-Control':'no-store' })
      return res.end(req.method === 'HEAD' ? undefined : body)
    }
    const headers = {}
    for (const name of ['content-type','content-length','accept','accept-encoding']) {
      if (req.headers[name]) headers[name] = req.headers[name]
    }
    // 只访问上述回环端口。不跟随跳转，不转发 Cookie，连接中断也不重放可能已执行的写请求。
    const upstream = request({hostname:'127.0.0.1', port, method:req.method, path:req.url, headers}, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.resume()
        return fail(res,502,'接口返回了意外跳转，请检查服务版本。')
      }
      const output = {'Cache-Control':'no-store'}
      for (const name of ['content-type','content-encoding','content-length','vary']) {
        if (response.headers[name]) output[name] = response.headers[name]
      }
      res.writeHead(response.statusCode,output)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.setTimeout(25000, () => upstream.destroy())
    upstream.on('error', () => fail(res,503,'本机接口连接中断，请核对当前记录再操作。'))
    res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
    req.pipe(upstream)
  }
}

export function localApiPlugin() {
  function attach(server) {
    server.middlewares.use(localApi())
    if (server.httpServer) {
      controller.register(server)
      const stop = watchGuard(resolve(server.config.root, '..'), api.major)
      server.httpServer.once('close', stop)
    }
  }
  return { name:'zhuying-local-api', configureServer:attach, configurePreviewServer:attach }
}
