// 由 check_browser.py 传入隔离的本机服务。使用已有构建，不写机位，不访问外部地图或天气。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const publicCount = require('../data/spots.json').length
const url = process.argv[2]
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function coveredControls(page) {
  return page.locator('.filter-head, .mode-switch button, .map-tools button, .timeline input, .timeline button')
    .evaluateAll(controls => controls.flatMap(el => {
      const { x, y, width, height } = el.getBoundingClientRect()
      if (el.disabled || !width || !height || getComputedStyle(el).visibility === 'hidden') return []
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

async function detailLayout(page) {
  // 带全景入口和旋转按钮的机位会占用最长的工具栏。
  await page.goto(url + '?spot=27&mode=3d&at=2026-12-22T08:04', { waitUntil: 'domcontentloaded' })
  await page.locator('.detail .terrain').waitFor()
  await page.locator('.map-tools .pano-tool').waitFor()
  await page.locator('.map-status').filter({hasText:'高程',hasNotText:'加载中'}).waitFor()
  for (const [width, height] of [[1366,768],[1024,768],[921,630],[800,600],[620,570],[390,844],[320,640],
    [844,390],[667,375],[640,320],[568,320]]) {
    await page.setViewportSize({width, height})
    assert.ok((await page.locator('.detail').boundingBox()).height >= 120, width + 'px 机位详情高度不足')
    assert.ok((await page.locator('.weather').boundingBox()).height >= 35, width + 'px 天气入口高度不足')
    assert.deepEqual(await coveredControls(page), [], width + 'px 按钮遮挡')
    const errors = await page.locator('.detail,.timeline,.map-tools,.map-status,.ray-key,.retry-images')
      .evaluateAll(nodes => {
        const failures = [], boxes = []
        for (const node of nodes) {
          const r = node.getBoundingClientRect()
          if (!r.width || !r.height) continue
          if (r.left < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1)
            failures.push(node.className + ' 超出视口')
          for (const [name, b] of boxes) {
            if (Math.min(b.right,r.right) - Math.max(b.left,r.left) > 1 &&
                Math.min(b.bottom,r.bottom) - Math.max(b.top,r.top) > 1)
              failures.push(name + ' 与 ' + node.className + ' 重叠')
          }
          boxes.push([node.className,r])
        }
        return failures
      })
    assert.deepEqual(errors, [], width + 'px 详情布局')
  }
  console.log('PASS 投影、平板和窄屏的详情、图例、状态、工具栏和时间轴互不遮挡')
}

async function hitTargets(page) {
  const tap = async el => {
    const r = await el.boundingBox()
    await page.touchscreen.tap(r.x+r.width/2, r.y+r.height/2)
  }
  const size = (width,height) => page.setViewportSize({width,height})
  const selectedVisible = () => page.waitForFunction(() => {
    const pin = document.querySelector('.marker.selected')
    const r = pin?.getBoundingClientRect()
    return r && r.top >= 0 && r.bottom < innerHeight &&
      pin.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2))
  })
  await page.goto(url+'?mode=2d&at=2026-12-22T08:04',{waitUntil:'domcontentloaded'})
  const head = page.locator('.filter-head')
  await head.filter({hasText:`${publicCount} / ${publicCount}`}).waitFor()
  await button(page,'空间分析').waitFor()
  await page.locator('.actions button').filter({hasText:'对比'}).tap()
  for (const id of ['1','32','27']) await page.getByLabel('添加对比机位').selectOption(id)
  const compare = page.locator('.compare')
  await compare.locator('thead').waitFor()
  for (const [width,height] of [[1366,768],[320,640],[360,800],[390,844]]) {
    await size(width,height)
    await compare.evaluate(el=>el.scrollTop=el.scrollHeight)
    const columns = await compare.locator('.close, thead .chosen').evaluateAll(items=>items.map(el=>{
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    }))
    assert.deepEqual(columns,[true,true,true,true],width+'px 对比标题或关闭按钮被遮挡')
  }
  await tap(button(page,'关闭机位对比'))
  await compare.waitFor({state:'hidden'})
  assert.equal(await button(page,'二维地图').getAttribute('aria-pressed'),'true')
  console.log('PASS 桌面和手机对比表滚到底，三列机位名及关闭键可用，触摸关闭不切换地图')

  await size(360,740)
  await head.tap()
  await tap(head.locator('svg').last())
  await page.locator('.filter-body').waitFor({state:'hidden'})
  await button(page,'天气云图').tap()
  await head.tap()
  await page.locator('.layers-head').tap()
  await page.getByLabel('卫星夜光',{exact:true}).check()
  await page.getByLabel('选择机位').selectOption('1')
  await page.locator('.detail .terrain').waitFor()
  assert.equal(await button(page,'天气云图').getAttribute('aria-expanded'),'false')
  await size(320,640)
  await button(page,'关闭机位详情').tap()
  await button(page,'定位当前机位').tap()
  await page.waitForTimeout(500)
  await page.locator('.reopen').tap()
  await selectedVisible()
  await page.locator('.night-key summary').tap()
  await page.locator('.night-legend').waitFor()
  await page.locator('.night-key summary').tap()
  await button(page,'三维地形').tap()
  await button(page,'定位当前机位').tap()
  await page.waitForTimeout(500)
  await selectedVisible()
  await button(page,'二维地图').tap()
  await page.waitForTimeout(500)
  await selectedVisible()
  await size(844,390)
  await selectedVisible()
  await size(320,640)
  await selectedVisible()
  await button(page,'地图选拍摄目标').tap()
  await button(page,'取消选目标').tap()
  await button(page,'地图探查').tap()
  await page.locator('.inspect-tip').waitFor()
  await page.touchscreen.tap(160,320)
  await page.locator('.detail h2').filter({hasText:'临时取景点'}).waitFor()
  await selectedVisible()
  console.log('PASS 触摸筛选箭头、天气展开选点、图例开合、重新定位、选择目标和中心探查')

  await size(568,320)
  await button(page,'空间分析').tap()
  const panel = page.locator('.spatial-panel')
  await button(panel,'多边形').tap()
  assert.ok(await head.isDisabled())
  await tap(head)
  await page.touchscreen.tap(97,170)
  await panel.getByText(/已选 1 点/).waitFor()
  await button(panel,'取消').tap()
  await button(panel,'关闭工具箱').tap()
  await panel.waitFor({state:'hidden'})
  await button(page,'天气云图').tap()
  await page.locator('.weather-body').waitFor()
  console.log('PASS 横屏触摸禁用筛选不穿透，可绘图、退出工具箱和展开天气')
  await size(320,640)
  await page.goto(url+'?mode=2d&spot=1',{waitUntil:'domcontentloaded'})
  await page.locator('.detail .terrain').waitFor()
  await selectedVisible()
  console.log('PASS 竖屏直达、横竖屏切换及二三维转换后定位点可见')
}

async function lowSamples(page) {
  // 北京全量资料均达到 3 夜门槛，仅在当前浏览器响应中模拟一处观测不足。
  await page.route(url+'api/spots', async route => {
    const response = await route.fetch({maxRedirects:0})
    const json = await response.json()
    const sample = json.features.find(s=>s.properties.id===5).properties.nightlight
    assert.ok(sample.nights >= 3 && sample.quality === 'valid')
    sample.nights = 2
    sample.quality = 'low'
    await route.fulfill({response,json})
  })
  await page.goto(url+'?mode=2d',{waitUntil:'domcontentloaded'})
  await page.getByText(/机位库 ·/).waitFor()
  await page.locator('.filter-head').click()
  await page.getByLabel('机位排序').selectOption('radiance')
  const ranking = page.locator('.rankings.radiance')
  await ranking.getByText('密云黑龙潭').waitFor()
  assert.match(await ranking.innerText(), new RegExp('2025-12 · '+(publicCount-1)+' 个机位'))
  assert.doesNotMatch(await ranking.innerText(),/白河峡谷/)
  assert.match(await page.getByLabel('选择机位').locator('option').last().innerText(),/样本少.*白河峡谷/)
  console.log('PASS 隔离模拟白河峡谷只有 2 夜有效观测，保留低样本说明并排除出榜')
}

async function ranking(page) {
  let requests = 0
  await page.route(url + 'api/spots/ranking**', route => {
    requests++
    const start = new URL(route.request().url()).searchParams.get('at')
    if (requests === 2) return route.fulfill({ json: { start, items: [], total: publicCount } })
    const row = (id, day, night) => ({
      id, fetched_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600000).toISOString(),
      day: Array(49).fill(day), night: Array(49).fill(night),
    })
    const items = [row(1, 88, 99), row(3, 0, 87), row(4, 71, 22), row(49, 96, 12)]
    items.forEach((item, i) => {
      item.windows = { sunrise:{start:'2028-03-01T07:10:00+08:00',end:'2028-03-01T07:40:00+08:00',
        score:94+i,terrain_status:['visible','blocked','unknown','below_horizon'][i]} }
    })
    // 密云黑龙潭按日景，东灵山与百花山按星空，箭扣长城按日景。
    items[3].day[48] = 100
    return route.fulfill({ json: { start, items, total: publicCount } })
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
  assert.deepEqual((await names()).slice(0,2),['白河峡谷','密云黑龙潭'])
  assert.match(await page.locator('.radiance').innerText(), new RegExp(`2025-12 · ${publicCount} 个机位`))
  assert.doesNotMatch(await page.locator('.radiance').innerText(),/样本少/)
  const previousTime = await page.locator('.timeline input[type=range]').inputValue()
  await rows.first().click()
  await page.getByRole('heading',{name:'白河峡谷'}).waitFor()
  assert.equal(await page.locator('.timeline input[type=range]').inputValue(),previousTime)
  assert.equal(requests,0)
  console.log('PASS 北京 30 个机位夜光按观测排序，不请求天气排名或改变时间')
  const hide = page.getByRole('checkbox',{name:/隐藏海拔待核对机位/})
  const choices = page.getByLabel('选择机位').locator('option')
  assert.match(await rows.first().innerText(),/核对站位/)
  assert.match(await choices.filter({hasText:'东灵山'}).innerText(),/核对站位.*查通行限制/)
  const warnings = choices.filter({hasText:/核对站位|站位冲突/})
  const warnedIds = () => warnings.evaluateAll(options => options.map(o => Number(o.value)).sort((a,b) => a-b))
  assert.deepEqual(await warnedIds(), [1,3,5])
  await hide.check()
  assert.equal(await choices.count(),publicCount + 1 - 3)
  assert.ok(!(await names()).includes('东灵山'))
  assert.deepEqual(await warnedIds(),[])
  // 未现场确认的参考位置不可因估高接近就当作已核实，也不能被海拔差筛选误删。
  assert.equal(await choices.filter({hasText:'密云黑龙潭'}).count(),1)
  await hide.uncheck()
  assert.equal(await choices.count(),publicCount + 1)
  assert.deepEqual(await warnedIds(), [1,3,5])
  console.log('PASS 站位偏差提示及筛选，隐藏 3 个海拔差异较大机位后可恢复')
  await order.selectOption('day')
  await rows.first().waitFor()
  assert.deepEqual(await names(), ['密云黑龙潭', '东灵山', '箭扣长城', '百花山'])
  assert.deepEqual(await scores(), ['96 分', '88 分', '71 分', '0 分'])
  await order.selectOption('night')
  assert.deepEqual(await scores(), ['99 分', '87 分', '22 分', '12 分'])
  await order.selectOption('auto')
  assert.deepEqual(await scores(), ['99 分', '96 分', '87 分', '71 分'])
  await page.locator('.timeline input[type=range]').press('End')
  await rows.first().getByText('密云黑龙潭').waitFor()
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
  const district = page.getByLabel('行政区',{exact:true})
  await district.selectOption('门头沟区')
  assert.deepEqual(await names(), ['东灵山', '百花山'])
  await district.selectOption('怀柔区')
  assert.deepEqual(await names(), ['箭扣长城'])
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
  const { DATABASE_URL, ...env } = process.env
  assert.ok(env.WEATHER_OFFLINE === '1' && /-csearch_path=ui_zhuying_[a-f0-9]{32},public/.test(DATABASE_URL || ''),
    '请从 check_browser.py 的临时离线服务运行')
  const browser = await chromium.launch({ channel: 'chrome', headless: true, env,
    args: ['--disable-background-networking', '--enable-webgl', '--enable-unsafe-swiftshader'] })
  try {
    for (const scenario of [mobile, detailLayout, hitTargets, ranking, lowSamples]) {
      const phone = scenario === mobile || scenario === hitTargets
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
        if (req.method() === 'POST' && req.url() === url + 'api/clouds/fy4b/start')
          return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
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
