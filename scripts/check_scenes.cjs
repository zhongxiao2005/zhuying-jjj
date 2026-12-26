// check_browser.py 的隔离服务。只允许本机 GET，确保实景目录不加载外站素材。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const url = process.argv[2]

async function check(page, mobile) {
  const errors = [], media = []
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('crash', () => errors.push('浏览器页面崩溃'))
  await page.routeWebSocket('**/*', socket => socket.close())
  await page.route('**/*', route => {
    const req = route.request()
    if (!req.url().startsWith(url) || req.method() !== 'GET') return route.abort()
    const path = new URL(req.url()).pathname
    if (/^\/(photos|panoramas)\//.test(path)) media.push(path)
    return route.continue()
  })

  const button = name => page.getByRole('button', { name, exact: true })
  const gallery = page.getByRole('dialog', { name: '实景地图' })
  const { spots } = await import('../frontend/src/demo.js')
  const { hasPanorama, extraPanoramas } = await import('../frontend/src/preview/panoramas.js')
  const catalog = [...spots.filter(hasPanorama), ...extraPanoramas]
  assert.deepEqual(spots.filter(hasPanorama).map(s => s.id), [27,28,29])
  assert.equal(extraPanoramas.length, 4)
  assert.equal(new Set(catalog.map(s => s.id)).size, 7)
  const panoramaLabels = async () => (await gallery.getByRole('button').allInnerTexts())
    .filter(label => catalog.some(spot => label.includes(spot.name)))
  const checkDirectory = async () => {
    await gallery.getByRole('button', { name:/百花山/ }).waitFor()
    await gallery.getByRole('heading', {name:'景区在线全景（6）'}).waitFor()
    await gallery.getByRole('heading', {name:'实拍照片（6 个机位 · 8 张）'}).waitFor()
    const labels = await panoramaLabels()
    assert.equal(labels.length, catalog.length)
    for (const spot of catalog) assert.ok(labels.some(label => label.includes(spot.name)), spot.name)
  }
  // 只用机位坐标独立估算短距离，避免用待测的排序函数生成期望值。
  const origin = spots.find(s => s.id === 7)
  const nearby = catalog.filter(s => s.region === origin.region).map(s => ({
    name:s.name,
    km:111.2 * Math.hypot(s.lat - origin.lat, (s.lng - origin.lng) * Math.cos((s.lat + origin.lat) * Math.PI / 360)),
  })).filter(s => s.km <= 20).sort((a,b) => a.km - b.km).slice(0,3)
  const viewer = page.getByRole('dialog', { name: '摄影师全景取景器' })
  const station = viewer.getByLabel('切换全景机位')
  const ready = viewer.locator('canvas.ready')
  const open = button('实景地图')
  const back = button('返回地图')
  const at = '2026-12-22T09:13'
  const plan = url + '?at=' + at + '&mode=2d'
  // 浏览器为 UTC。仅替换 Date，不接管地图渲染、网络超时和秒表的真实定时器。
  await page.clock.setFixedTime(new Date('2027-12-31T15:59:59Z'))
  await page.goto(plan, { waitUntil:'domcontentloaded' })
  await page.getByText(/机位库 ·/).waitFor()
  const live = page.locator('time.live-clock')
  await live.waitFor()
  assert.equal(await live.getAttribute('datetime'), '2027-12-31T23:59:59+08:00')
  await page.clock.setFixedTime(new Date('2027-12-31T16:00:00Z'))
  await live.filter({ hasText:/2028-01-01\s*00:00:00/ }).waitFor()
  assert.equal(await live.getAttribute('datetime'), '2028-01-01T00:00:00+08:00')
  assert.equal(await page.locator('.time-head strong').innerText(), '09:13')
  assert.equal(await page.getByLabel('选择拍摄日期').inputValue(), '2026-12-22')
  assert.equal(page.url(), plan)
  console.log('PASS', mobile ? '手机' : '桌面', '北京时间秒级跨年，规划链接与时间轴保持原时刻')

  if (mobile) await open.tap()
  else await open.click()
  await gallery.waitFor()
  await checkDirectory()
  assert.deepEqual(media, [], '目录不预加载大图')
  await gallery.getByRole('button', { name:/国贸 CBD 观景位/ }).click()
  const checkPhoto = async () => {
    const image = gallery.locator('article img')
    await image.evaluate(img => img.decode())
    assert.equal(await image.getAttribute('src'), '/photos/7.jpg')
    assert.match(await gallery.locator('article img + p').innerText(), /未确认同一机位/)
    assert.equal(await gallery.locator('article a:not(.online-panorama)').count(), 2)
    assert.equal(await gallery.locator('article a.online-panorama').getAttribute('href'),
      'https://www.skypixel.com/photo360s/c878d5af-c401-4691-8973-fe578794a808')
    const labels = await panoramaLabels()
    assert.equal(labels.length, nearby.length, '国贸只显示同区域 20 公里内最近的三处全景')
    assert.match(labels[0], /正阳门广场/)
    for (const [i, spot] of nearby.entries()) {
      assert.ok(labels[i].includes(spot.name), labels[i] + ' 应为 ' + spot.name)
      const km = Number(labels[i].match(/(\d+(?:\.\d+)?)\s*(?:公里|km)/i)?.[1])
      assert.ok(km <= 20 && Math.abs(km - spot.km) < 0.6, '距离缺失或错误 ' + labels[i])
    }
  }
  await checkPhoto()
  await back.click()
  await page.locator('.filter-head').click()
  const choose = page.getByLabel('选择机位')
  await choose.selectOption('3')
  await open.click()
  await gallery.getByRole('heading', { name:'百花山' }).waitFor()
  assert.equal(await gallery.locator('article img').getAttribute('src'), '/photos/3.jpg')
  assert.match(await gallery.innerText(), /暂无/)
  assert.match(await gallery.innerText(), /20\s*公里/)
  assert.deepEqual(await panoramaLabels(), [], '百花山不推荐无关地点的全景')
  await button('实景目录').click()
  await checkDirectory()
  await back.click()
  console.log('PASS', mobile ? '手机' : '桌面', '百花山无近邻时提示范围，主动返回全量目录，国贸按距离展示附近全景')
  if (mobile) await page.locator('.filter-head').click()
  await choose.selectOption('7')
  await page.waitForURL(u => u.searchParams.get('spot') === '7')
  const before = page.url()
  await open.click()
  await checkPhoto()
  await back.click()
  await button('查看实景 · 单张原片').click()
  await checkPhoto()
  assert.ok(!media.some(path => path.startsWith('/panoramas/')))

  await gallery.getByRole('button', { name:/正阳门广场/ }).click()
  await ready.waitFor()
  assert.equal(await station.inputValue(), '28')
  const extra = await station.locator('option').evaluateAll(options =>
    options.find(option => !/^\d+$/.test(option.value))?.value)
  const next = extra || '29'
  await station.selectOption(next)
  await ready.waitFor()
  assert.equal(await station.inputValue(), next)
  if (extra) assert.match(await viewer.innerText(), /独立全景/)
  assert.equal(await viewer.locator('footer a[href]').count(), 2)
  const zoom = viewer.locator('.tools b')
  const scale = await zoom.innerText()
  await button('全景放大').click()
  assert.notEqual(await zoom.innerText(), scale)
  if (!mobile) {
    for (const s of catalog) {
      await station.selectOption(String(s.id))
      await ready.waitFor()
      assert.equal(await station.inputValue(),String(s.id))
      assert.equal(await viewer.locator('footer a[href]').count(),2)
      const direction = viewer.locator('.tools span')
      const heading = await direction.innerText()
      await ready.press('ArrowRight')
      assert.notEqual(await direction.innerText(),heading,s.name + ' 转动后角度应改变')
      const beforeZoom = await zoom.innerText()
      await button('全景放大').click()
      assert.notEqual(await zoom.innerText(),beforeZoom,s.name)
      console.log('PASS 本地全景',s.name,'渲染、转向、缩放及来源入口')
    }
  }
  await button('实景目录').click()
  await gallery.waitFor()
  await back.click()
  assert.equal(page.url(), before)
  assert.deepEqual(errors, [])
  console.log('PASS', mobile ? '手机' : '桌面', '目录按需加载，国贸实拍来源、全景切换与变焦、返回保留机位')

  if (!mobile) {
    const previous = media.filter(path => path.startsWith('/panoramas/')).length
    await choose.selectOption('27')
    await button('摄影师视角 · 360°').waitFor()
    assert.equal(media.filter(path => path.startsWith('/panoramas/')).length, previous)
    await open.click()
    await ready.waitFor()
    assert.equal(await station.inputValue(), '27')
    const extension = await ready.evaluateHandle(canvas => canvas.getContext('webgl2').getExtension('WEBGL_lose_context'))
    if (await extension.evaluate(ext => !!ext)) {
      await extension.evaluate(ext => ext.loseContext())
      await viewer.getByText(/全景显示中断/).waitFor()
      await extension.evaluate(ext => ext.restoreContext())
      await ready.waitFor()
      assert.equal(await station.inputValue(), '27')
      console.log('PASS 模拟全景 WebGL 中断后重建取景器，恢复到原站位')
    }
    await extension.dispose()
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state:'hidden' })
    await page.getByRole('heading', { name:'颐和园谐趣园' }).waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS 选中全景机位不预加载原图，主页直达所选机位，Esc 保留详情')
  }
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  assert.ok(env.WEATHER_OFFLINE === '1' && /-csearch_path=ui_zhuying_[a-f0-9]{32},public/.test(DATABASE_URL || ''),
    '请从 check_browser.py 的临时离线服务运行')
  const browser = await chromium.launch({ channel:'chrome', headless:true, env,
    args:['--disable-background-networking', '--enable-webgl', '--enable-unsafe-swiftshader'] })
  try {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({
        viewport:mobile ? { width:390, height:844 } : { width:1520, height:940 },
        timezoneId:'UTC', isMobile:mobile, hasTouch:mobile, serviceWorkers:'block',
      })
      try { await check(page, mobile) } finally { await page.close() }
    }
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
