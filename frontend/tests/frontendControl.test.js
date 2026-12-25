import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

// 在独立目录加载控制器，保留真实文件信号和命令行入口，不占用开发端口。
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zhuying frontend-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const scripts = join(root, 'scripts')
  mkdirSync(scripts)
  const controller = join(scripts, 'frontend-control.cjs')
  copyFileSync(new URL('../../scripts/frontend-control.cjs', import.meta.url), controller)
  const { register } = createRequire(import.meta.url)(controller)
  const folder = join(root, '.tools')
  const state = join(folder, 'vite-5173.id')
  function listen(port = 5173) {
    const httpServer = new EventEmitter()
    httpServer.address = () => ({ port })
    const close = t.mock.fn(async () => httpServer.emit('close'))
    register({ httpServer, close })
    httpServer.emit('listening')
    return { httpServer, close }
  }
  function stop(probe = "require('node:fs').existsSync('.tools/vite-5173.id') ? 10 : 0") {
    writeFileSync(join(scripts, 'wait-frontend.cjs'), 'exports.check = async () => ' + probe)
    return promisify(execFile)(process.execPath, [controller, 'stop'], {
      cwd:root, windowsHide:true, timeout:5000,
    })
  }
  return { listen, stop, state, folder, id: () => readFileSync(state, 'ascii') }
}

test('其他端口不注册，晚退出的旧实例不删除新实例标识', t => {
  const { listen, state, id } = fixture(t)
  const other = listen(5174)
  assert.equal(existsSync(state), false)
  const old = listen()
  const oldId = id()
  const current = listen()
  const currentId = id()
  assert.notEqual(oldId, currentId)
  old.httpServer.emit('close')
  assert.equal(id(), currentId)
  current.httpServer.emit('close')
  assert.equal(existsSync(state), false)
  assert.equal(other.close.mock.callCount(), 0)
})

test('停止命令只关闭当前实例，清理信号，重复停止仍成功', async t => {
  const { listen, stop, folder } = fixture(t)
  const old = listen()
  const current = listen()
  await stop()
  assert.equal(current.close.mock.callCount(), 1)
  assert.equal(old.close.mock.callCount(), 0)
  old.httpServer.emit('close')
  assert.deepEqual(readdirSync(folder), [])
  await stop()
  assert.deepEqual(readdirSync(folder), [])
})

test('端口身份异常或实例标识损坏时拒绝发送停止信号', async t => {
  const { listen, stop, state, folder, id } = fixture(t)
  const server = listen()
  const original = id()
  await assert.rejects(stop("Promise.reject(new Error('Unrecognized page'))"), /Unrecognized page/)
  assert.equal(id(), original)
  writeFileSync(state, 'invalid')
  await assert.rejects(stop(), /not managed/)
  assert.deepEqual(readdirSync(folder), ['vite-5173.id'])
  assert.equal(server.close.mock.callCount(), 0)
  server.httpServer.emit('close')
})
