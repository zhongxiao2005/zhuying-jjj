import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

// 独立于 HTTP 请求。每 5 秒仅检查本版本状态文件，正常运行时不额外访问数据库。
// 最终依据是 Python 进程锁。主动停止、未启动过、同端口被占用都不能接管。
export function watchGuard(root, major, {interval = 5000, stale = 15000, launch = spawn} = {}) {
  const state = join(root, '.tools', 'backend', 'v' + major + '.json')
  const python = join(root, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
  let stopped = false, busy = false, retry = 0
  async function check() {
    if (stopped || busy || Date.now() < retry) return
    busy = true
    try {
      const file = await stat(state)
      if (stopped || !file.isFile() || Date.now() - file.mtimeMs < stale) return
      retry = Date.now() + 30_000
      const { DATABASE_URL, ...env } = process.env
      const child = launch(python, ['scripts/backend_guard.py', 'recover'],
        {cwd:root, env, windowsHide:true, stdio:'ignore'})
      child.once('error', () => console.warn('本机守护无法恢复，请运行 start.bat。'))
      child.unref()
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('无法核对后台状态，请检查本机接口。')
    } finally {
      busy = false
    }
  }
  const timer = setInterval(check, interval)
  timer.unref()
  return () => { stopped = true; clearInterval(timer) }
}
