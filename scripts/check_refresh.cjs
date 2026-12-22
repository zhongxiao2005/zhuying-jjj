// 仅由 check_browser.py 在离线临时 schema 中运行。天气样本来自真实接口，时效由测试控制。
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { chromium } = require('playwright-core')

async function run(url) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  const isolated = /-csearch_path=ui_zhuying_[a-f0-9]{32},public/.test(DATABASE_URL || '')
  assert.ok(env.WEATHER_OFFLINE === '1' && isolated, '请从 check_browser.py 的临时离线服务运行')
  const browser = await chromium.launch({ channel: 'chrome', headless: true, env,
    args: ['--disable-background-networking', '--enable-webgl', '--enable-unsafe-swiftshader'] })
  try {
    const page = await browser.newPage({ viewport: { width: 1520, height: 940 },
      timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' })
    page.setDefaultTimeout(11000)
    const errors = []
    const held = new EventEmitter()
    const next = () => once(held, 'forecast', { signal: AbortSignal.timeout(11000) }).then(([route]) => route)
    const endpoint = url + 'api/spots/1/astro-window?'
    let documents = 0, requests = 0
    page.on('pageerror', error => errors.push(error.message))
    await page.routeWebSocket('**/*', socket => socket.close())
    await page.route('**/*', route => {
      const request = route.request()
      if (!request.url().startsWith(url) || request.method() !== 'GET') return route.abort()
      if (request.isNavigationRequest()) documents++
      if (!request.url().startsWith(endpoint)) return route.continue()
      requests++
      // 各阶段在断言完成后才放行下一条响应，避免用固定延时猜测页面状态。
      if (!held.emit('forecast', route)) {
        errors.push('预报请求意外重复')
        return route.abort()
      }
    })

    const get = selector => page.locator(selector)
    const source = get('.detail .hint.source')
    const retry = page.getByRole('button', { name: '重新获取预报', exact: true })
    const hidden = async () => {
      assert.equal(await get('.detail .scores, .detail .best, .detail .reason, .timeline .best-period').count(), 0)
    }
    const active = async label => {
      await source.filter({ hasText: label }).waitFor()
      await get('.detail .scores strong').waitFor()
      await get('.detail .best').filter({ hasText: '最佳窗口' }).waitFor()
      await get('.timeline .best-period').waitFor()
      await get('.detail .plot svg').waitFor()
      assert.equal(await retry.count(), 0)
      assert.match(await source.innerText(), /获取.*到期/)
      assert.doesNotMatch(await source.innerText(), /过期|示例/)
    }
    // 固定拍摄时间，避免整点、跨日或“现在”的更新干扰过期计时。
    const [first] = await Promise.all([next(),
      page.goto(url + '?spot=1&at=2026-12-22T02%3A14&mode=2d', { waitUntil: 'domcontentloaded' })])
    const response = await first.fetch({ maxRedirects: 0 })
    assert.equal(response.status(), 200)
    const sample = await response.json()
    assert.equal(sample.spot_id, 1)
    assert.equal(sample.source, 'sample')
    assert.ok(sample.best_window && sample.hourly.length === 48 && sample.outlook.length)
    await source.filter({ hasText: /正在读取|加载中/ }).waitFor()
    await hidden()
    assert.equal(await retry.count(), 0)
    assert.equal(await get('.detail .plot').count(), 0)
    assert.equal(await get('.detail h2').innerText(), '东灵山')
    const fulfill = (route, source, expires) => route.fulfill({ json: {
      ...sample, source, is_fallback: false,
      weather_meta: { ...sample.weather_meta, provider: 'Open-Meteo', retryable: true, reason: '',
        fetched_at: new Date(expires - 3600000).toISOString(), expires_at: new Date(expires).toISOString() },
    } })

    const summary = get('.detail summary').filter({ hasText: '逐小时天气' })
    const expiry = await page.evaluate(() => Date.now() + 3500)
    async function showCached() {
      await fulfill(first, 'cache', expiry)
      await active('Open-Meteo 缓存')
      return summary.innerText()
    }
    const refresh = next().then(async route => {
      // 对齐浏览器时钟，避免不同进程时间精度的影响。
      const delta = await page.evaluate(() => Date.now()) - expiry
      assert.ok(delta >= 0, '不应提前请求，浏览器时钟偏差 ' + delta + ' 毫秒')
      return route
    })
    const [second, readings] = await Promise.all([refresh, showCached()])
    assert.ok(readings.includes(sample.hourly[0].temperature + '°C'))
    const stale = async pending => {
      await source.filter({ hasText: pending ? '正在更新' : '连接失败' }).waitFor()
      assert.match(await source.innerText(), /过期/)
      assert.equal(await retry.count(), pending ? 0 : 1)
      await hidden()
      assert.match(await get('.detail .summary').innerText(), /过期/)
      assert.equal(await summary.innerText(), readings)
      assert.equal(await get('.detail .plot svg').count(), 1)
      assert.equal(await get('.detail .terrain').count(), 1)
    }
    await stale(true)
    await Promise.all([page.waitForEvent('requestfailed', req => req === second.request()),
      second.abort('connectionfailed')])
    await stale(false)
    const [third] = await Promise.all([next(), retry.click()])
    await stale(true)
    await fulfill(third, 'open-meteo', Date.now() + 3600000)
    await active('Open-Meteo 预报')
    assert.equal(await get('.time-head strong').innerText(), '02:14')
    assert.equal(await get('.detail h2').innerText(), '东灵山')
    assert.equal(documents, 1, '重试不应刷新页面')
    assert.equal(requests, 3)
    assert.deepEqual(errors, [])
    console.log('PASS 隔离样例首载、到期撤销评分和推荐、刷新失败保留旧天气、原页手动恢复')
  } finally {
    await browser.close()
  }
}

run(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1 })
