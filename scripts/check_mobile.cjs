// 由 check_browser.py 传入隔离的本机服务。使用已有构建，不写机位，不访问外部地图或天气。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const url = process.argv[2]
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function coveredControls(page) {
  return page.locator('.filter-head, .mode-switch button, .map-tools button, .timeline input, .timeline button')
    .evaluateAll(controls => controls.flatMap(el => {
      const { x, y, width, height } = el.getBoundingClientRect()
      if (el.disabled || !width || !height) return []
      const hit = document.elementFromPoint(x + width / 2, y + height / 2)
      if (el.contains(hit)) return []
      return [(el.ariaLabel || el.innerText.split('\n')[0]) + ' 被 ' + (hit?.className || '视口边缘') + ' 遮挡']
    }))
}

async function swipe(page, panel, up) {
  const box = await panel.boundingBox()
  const x = Math.round(box.x + box.width / 2)
  const cdp = await page.context().newCDPSession(page)
  const point = t => ({ x, y: Math.round(box.y + box.height * (up ? 0.8 - t : 0.2 + t)) })
  const send = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  try {
    await send('touchStart', point(0))
    for (let i = 1; i <= 10; i++) {
      await send('touchMove', point(i * 0.06))
      await page.waitForTimeout(18)
    }
    await send('touchEnd')
  } finally {
    await cdp.detach()
  }
}

async function mobile(page) {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.getByText(/机位库 ·/).waitFor()
  await button(page, '地图探查').waitFor()
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, matchMedia('(pointer: coarse)').matches]),
    [390, 844, true])
  assert.equal(await button(page, '三维地形').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await coveredControls(page), [])
  await page.locator('.filter-head').tap()
  await page.getByLabel('选择机位').selectOption('1')
  const detail = page.locator('.detail')
  await detail.getByRole('heading', { name: '东灵山' }).waitFor()
  await detail.locator('.terrain').waitFor()
  assert.equal(await detail.locator('.best').count(),0)
  assert.equal(await page.locator('.filter-head').getAttribute('aria-expanded'), 'false')
  await button(page, '二维地图').tap()
  assert.equal(await button(page, '二维地图').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await coveredControls(page), [])
  console.log('PASS 手机触屏选点、自动收起筛选、查看详情和切换二维')

  const date = page.getByLabel('选择拍摄日期')
  await date.fill('2026-12-22')
  await page.waitForURL(u => u.searchParams.get('at')?.startsWith('2026-12-22T') && u.searchParams.get('mode') === '2d')
  await detail.locator('.terrain summary').filter({ hasText: '首露 08:04' }).waitFor()
  assert.equal(await date.inputValue(), '2026-12-22')
  const range = page.locator('.timeline input[type=range]')
  assert.equal(Number(await range.getAttribute('min')), Date.parse('2026-12-22T00:00:00+08:00'))
  assert.ok(await detail.evaluate(el => el.scrollHeight > el.clientHeight))
  await swipe(page, detail, true)
  await page.waitForFunction(() => document.querySelector('.detail').scrollTop > 60)
  const scroll = await detail.evaluate(el => el.scrollTop)
  await swipe(page, detail, false)
  await page.waitForFunction(before => document.querySelector('.detail').scrollTop < before, scroll)
  await button(page, '关闭机位详情').tap()
  await detail.waitFor({ state: 'hidden' })
  await page.locator('.reopen').tap()
  await detail.getByRole('heading', { name: '东灵山' }).waitFor()
  await button(page, '关闭机位详情').tap()
  console.log('PASS 手机选日期、触摸滚动详情、关闭与重新打开')

  await button(page, '地图探查').tap()
  await page.locator('.inspect-tip').waitFor()
  // 探查是一次性的。记录提示条遮挡，不让该项阻断后续实际触屏选点和桌面验收。
  const covered = await coveredControls(page)
  assert.deepEqual(covered, [], '手机探查提示不能遮挡模式切换和机位筛选')
  // 地图已聚焦到东灵山，偏离中心标记，直接在画布上轻触。
  await page.touchscreen.tap(245, 430)
  await detail.getByRole('heading', { name: /临时取景点/ }).waitFor()
  await button(page, '保存为正式机位').waitFor()
  await page.locator('.inspect-tip').waitFor({ state: 'hidden' })
  await button(page, '关闭机位详情').tap()
  await button(page, '三维地形').tap()
  assert.equal(await button(page, '三维地形').getAttribute('aria-pressed'), 'true')
  console.log('PASS 手机地图探查临时点、关闭面板和返回三维')

  await date.fill('2099-12-31')
  assert.equal(Number(await range.getAttribute('max')), Date.parse('2099-12-31T23:59:00+08:00'))
  await range.press('End')
  await page.waitForURL(u => u.searchParams.get('at') === '2099-12-31T23:59' &&
    u.searchParams.get('start') === '2099-12-31T00:00' && u.searchParams.get('mode') === '3d')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText(/机位库 ·/).waitFor()
  assert.equal(await date.inputValue(), '2099-12-31')
  assert.equal(await page.locator('.time-head strong').innerText(), '23:59')
  assert.equal(Number(await range.getAttribute('min')), Date.parse('2099-12-31T00:00:00+08:00'))
  console.log('PASS 手机日期上限及刷新恢复时间轴起点和末端')
}

async function ranking(page) {
  let requests = 0
  await page.route(url + 'api/spots/ranking**', route => {
    requests++
    const start = new URL(route.request().url()).searchParams.get('at')
    if (requests === 2) return route.fulfill({ json: { start, items: [], total: 29 } })
    const row = (id, day, night) => ({
      id, fetched_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600000).toISOString(),
      day: Array(49).fill(day), night: Array(49).fill(night),
    })
    const items = [row(1, 88, 99), row(3, 0, 87), row(4, 71, 22), row(9, 99, 12)]
    items.forEach((item, i) => {
      item.windows = { sunrise:{start:'2028-03-01T07:10:00+08:00',end:'2028-03-01T07:40:00+08:00',
        score:94+i,terrain_status:['visible','blocked','unknown','below_horizon'][i]} }
    })
    items[3].night[48] = 100
    return route.fulfill({ json: { start, items, total: 29 } })
  })
  await page.goto(url + '?at=2028-02-29T00:00&mode=2d', { waitUntil: 'domcontentloaded' })
  await page.getByText(/机位库 ·/).waitFor()
  await page.locator('.filter-head').click()
  const order = page.getByLabel('机位排序')
  const rows = page.locator('.rankings button')
  const scores = async () => rows.locator('b').allTextContents()
  const names = async () => rows.locator('.name').allTextContents()
  await order.selectOption('radiance')
  await rows.first().waitFor()
  assert.deepEqual((await names()).slice(0,2),['丰宁坝上','白河峡谷'])
  assert.match(await page.locator('.radiance').innerText(), /2025-12 · 28 个机位/)
  assert.match(await page.getByLabel('选择机位').locator('option').last().innerText(),/样本少.*阿那亚礼堂/)
  const previousTime = await page.locator('.timeline input[type=range]').inputValue()
  await rows.first().click()
  await page.getByRole('heading',{name:'丰宁坝上'}).waitFor()
  assert.equal(await page.locator('.timeline input[type=range]').inputValue(),previousTime)
  assert.equal(requests,0)
  console.log('PASS 卫星夜光按观测排序，低样本不入榜，不请求天气排名或改变时间')
  const hide = page.getByRole('checkbox',{name:/隐藏海拔待核对机位/})
  const choices = page.getByLabel('选择机位').locator('option')
  assert.match(await rows.nth(1).innerText(),/核对站位/)
  assert.match(await choices.filter({hasText:'东灵山'}).innerText(),/核对站位.*查通行限制/)
  assert.match(await page.getByLabel('选择机位').locator('option[value="2"]').innerText(),/站位冲突.*查通行限制/)
  await hide.check()
  assert.equal(await choices.count(),20)
  assert.ok(!(await names()).includes('东灵山'))
  assert.doesNotMatch(await page.getByLabel('选择机位').innerText(),/核对站位/)
  await hide.uncheck()
  assert.equal(await choices.count(),30)
  console.log('PASS 站位偏差提示及筛选，隐藏 10 个海拔差异较大机位后可恢复')
  await order.selectOption('day')
  await rows.first().waitFor()
  assert.deepEqual(await names(), ['小五台山', '东灵山', '箭扣长城', '百花山'])
  assert.deepEqual(await scores(), ['99 分', '88 分', '71 分', '0 分'])
  await order.selectOption('night')
  assert.deepEqual(await scores(), ['99 分', '87 分', '22 分', '12 分'])
  await order.selectOption('auto')
  assert.deepEqual(await scores(), ['99 分', '87 分', '71 分', '12 分'])
  await page.locator('.timeline input[type=range]').press('End')
  await rows.first().getByText('小五台山').waitFor()
  assert.deepEqual(await scores(), ['100 分', '99 分', '87 分', '71 分'])
  await order.selectOption('sunrise')
  assert.deepEqual(await scores(),['97 分','96 分','95 分','94 分'])
  await page.getByLabel('只看中点太阳上缘可见的机位').check()
  await rows.first().getByText('东灵山',{exact:false}).waitFor()
  assert.deepEqual(await scores(),['94 分'])
  await rows.first().click()
  await page.getByRole('heading',{name:'东灵山'}).waitFor()
  assert.equal(await page.locator('.time-head strong').innerText(),'07:25')
  assert.equal(await page.getByLabel('选择拍摄日期').inputValue(),'2028-03-01')
  await page.getByLabel('按太阳上缘可见分钟重选').check()
  assert.equal(await page.getByLabel('只看中点太阳上缘可见的机位').isChecked(),false)
  await page.getByText(/当前后端版本未提供可见分钟窗口/).waitFor()
  assert.equal(await rows.count(),0)
  await page.getByLabel('按太阳上缘可见分钟重选').uncheck()
  assert.deepEqual(await scores(),['97 分','96 分','95 分','94 分'])
  console.log('PASS 旧版缺少可见窗口时提示更新，不将未知时段误作山体遮挡或可见')
  await order.selectOption('auto')
  await page.locator('.timeline input[type=range]').press('End')
  assert.equal(requests, 1, '切换题材和小时应复用同一份模拟排名')
  await page.locator('.region').getByText('北京').click()
  assert.deepEqual(await names(), ['东灵山', '百花山', '箭扣长城'])
  await page.getByLabel('搜索机位').fill('长城')
  assert.deepEqual(await names(), ['箭扣长城'])
  await rows.first().click()
  await page.getByRole('heading', { name: '箭扣长城' }).waitFor()
  console.log('PASS 桌面模拟排名、零分、题材切换、48 小时末端、筛选与点选')
  await page.getByLabel('选择拍摄日期').fill('2028-03-03')
  await page.getByText(/该时段暂无完整有效预报/).waitFor()
  assert.deepEqual(await names(), [])
  await button(page, '重新查询').click()
  await rows.first().getByText('箭扣长城').waitFor()
  assert.equal(requests, 3)
  console.log('PASS 模拟排名跨日清空、无有效预报与手动重试')
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--enable-webgl', '--enable-unsafe-swiftshader'] })
  try {
    for (const scenario of [mobile, ranking]) {
      const phone = scenario === mobile
      const page = await browser.newPage({
        viewport: phone ? { width: 390, height: 844 } : { width: 1520, height: 940 },
        isMobile: phone, hasTouch: phone, timezoneId: 'Asia/Shanghai', serviceWorkers: 'block',
      })
      page.setDefaultTimeout(14000)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      page.on('response', r => {
        if (r.url().startsWith(url + 'api/') && !r.ok()) errors.push(r.status() + ' ' + new URL(r.url()).pathname)
      })
      await page.route('**/*', route => {
        const req = route.request()
        if (!/^https?:/.test(req.url())) return route.continue()
        if (!req.url().startsWith(url)) return route.abort()
        if (req.method() === 'GET' || req.method() === 'HEAD' ||
            (req.url() === url + 'api/spots/preview' && req.method() === 'POST' && req.postDataJSON().online === false)) {
          return route.continue()
        }
        errors.push('拒绝未预期的写入或联网查询 ' + req.method() + ' ' + new URL(req.url()).pathname)
        return route.abort()
      })
      try {
        await scenario(page)
        assert.deepEqual(errors, [])
      } catch (error) {
        console.error(scenario.name, errors, (await page.locator('body').innerText()).slice(0, 600))
        throw error
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
