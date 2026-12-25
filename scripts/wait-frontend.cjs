// 与 Vite 分开运行。只访问回环地址，不使用系统代理、跟随重定向或请求机位信息。
const { major } = require('../api-version.json')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8')
const title = html.match(/<title>.*?<\/title>/)?.[0]

function read(port, endpoint, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port, path: endpoint, agent: false,
      signal: AbortSignal.timeout(timeout),
    }, res => {
      const buffer = Buffer.alloc(endpoint === '/' ? 65536 : 4096)
      let length = 0
      res.on('data', chunk => {
        if (length + chunk.length > buffer.length) return res.destroy(new Error('Unexpected local response size.'))
        length += chunk.copy(buffer, length)
      })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, body: buffer.toString('utf8', 0, length) }))
    })
    req.on('error', reject)
  })
}

async function check(port = 5173, timeout = 5000) {
  let page
  try {
    page = await read(port, '/', timeout)
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return 0
    throw err
  }
  if (page.status !== 200 || !title || !page.body.includes(title) || !page.body.includes('/@vite/client')) {
    throw new Error('Port ' + port + ' is occupied by an unrecognized page.')
  }
  return 10
}

async function wait(port = 5173, timeout = 40000) {
  const deadline = Date.now() + timeout
  const remaining = limit => Math.max(1, Math.min(limit, deadline - Date.now()))
  let failures = 0
  while (Date.now() < deadline) {
    let api
    try {
      if (await check(port, remaining(5000)) === 10) {
        // 代理在旧版共存时先后检查最多四个端口，每个最多 3 秒。
        api = await read(port, '/api/health', remaining(12500))
      }
    } catch (error) {
      // 短时间内重启服务，首个连接可能在监听就绪时被重置。只重试只读探测。
      if (!['ECONNRESET', 'EPIPE', 'ECONNREFUSED'].includes(error.code)) throw error
    }
    if (api) {
      let info
      try {
        info = JSON.parse(api.body)
      } catch {
        throw new Error('Local API did not return a valid health response.')
      }
      // 启动阶段仅重试临时 503。连续三次不可用则保留离线浏览入口。
      if (api.status === 503 && typeof info?.detail === 'string') {
        failures++
        const backoff = 150 * failures
        if (failures < 3 && Date.now() + backoff + 100 < deadline) {
          await delay(backoff)
          continue
        }
        console.warn('Map ready in offline mode. Reconnect after the API is available.')
        return 0
      }
      const version = info?.version
      if (api.status !== 200 || info?.service !== 'zhuying' || info.status !== 'ok' || typeof version !== 'string' ||
          !/^\d+\.\d+\.\d+$/.test(version) || Number(version.split('.')[0]) < major) {
        throw new Error('Unexpected API behind the local map. Check the WEBGIS proxy.')
      }
      console.log('Map ready: http://127.0.0.1:' + port + '/ (API ' + version + ')')
      return 0
    }
    await delay(200)
  }
  throw new Error('Timed out waiting for the WEBGIS map on port ' + port + '.')
}

module.exports = { check, wait }
if (require.main === module) {
  const command = process.argv[2]
  if (command !== 'check' && command !== 'wait') process.exit(1)
  module.exports[command]().then(code => { process.exitCode = code }).catch(err => {
    console.error('WEBGIS frontend:', err.message)
    process.exitCode = 1
  })
}
