// 仅接受本工程在 5173 注册的本地停止信号，不通过网页公开停机接口。
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const root = path.resolve(__dirname, '..')
const folder = path.join(root, '.tools')
const state = path.join(folder, 'vite-5173.id')
const signal = id => path.join(folder, 'vite-' + id + '.stop')
function current() {
  try { return fs.readFileSync(state,'ascii') }
  catch (e) { if (e.code !== 'ENOENT') throw e }
}
function register(server) {
  const http = server.httpServer
  http.once('listening', () => {
    if (http.address()?.port !== 5173) return
    const id = randomUUID()
    fs.mkdirSync(folder,{recursive:true})
    fs.writeFileSync(state,id)
    const timer = setInterval(async () => {
      if (!fs.existsSync(signal(id))) return
      clearInterval(timer)
      await server.close()
    },400)
    timer.unref()
    http.once('close', () => {
      clearInterval(timer)
      if (current() === id) fs.rmSync(state,{force:true})
      fs.rmSync(signal(id),{force:true})
    })
  })
}
async function stop() {
  const { check } = require('./wait-frontend.cjs')
  const id = current()
  if (await check() === 0) return
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw Error('This frontend is not managed by the project controller.')
  fs.writeFileSync(signal(id),'stop')
  try {
    for (let i=0; i<60; i++) {
      await delay(200)
      if (current() !== id && await check() === 0) return
    }
    throw Error('Frontend did not stop.')
  } finally { fs.rmSync(signal(id),{force:true}) }
}
function start() {
  fs.mkdirSync(folder,{recursive:true})
  const log = fs.openSync(path.join(folder,'frontend.log'),'w')
  const child = spawn(process.execPath,['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','5173','--strictPort'],{
    // 没有终端时 stdin 立即结束，Vite 默认会将它视为退出信号。
    env: { ...process.env, CI: 'true' },
    cwd:path.join(root,'frontend'), detached:true, windowsHide:true, stdio:['ignore',log,log],
  })
  fs.closeSync(log)
  child.unref()
}
module.exports = { register }
if (require.main === module) {
  if (process.argv[2] === 'start') start()
  else if (process.argv[2] === 'stop') stop().catch(e => {console.error(e.message);process.exitCode=1})
  else process.exitCode=1
}
