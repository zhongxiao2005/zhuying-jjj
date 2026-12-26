// 仅由 check_browser.py 在本机隔离库运行。只有 online=false 能到达本地预览接口。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const url = process.argv[2]
const preview = url + 'api/spots/preview'
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function inspect(page, landmark) {
  await button(page, '地图探查').click()
  await page.locator('.inspect-tip').waitFor()
  // 借助全域二维地图上的公开标记，在旁边选一个没有其它点位遮挡的画布位置。
  const point = await page.locator('.region-map .marker[title^="' + landmark + '"]').evaluate(el => {
    const box = el.getBoundingClientRect()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    return [26, -26, 36, -36].map(dx => ({ x: x + dx, y }))
      .find(p => document.elementFromPoint(p.x, p.y)?.matches('canvas.maplibregl-canvas'))
  })
  assert.ok(point, '探查位置被控件或其它标记遮挡')
  await page.mouse.click(point.x, point.y)
  await page.locator('.inspect-tip').waitFor({ state: 'hidden' })
  await page.getByRole('heading', { name: /临时取景点/ }).waitFor()
}

async function verify(page) {
  const calls = []
  const errors = []
  let authorized = false, mock = null
  const context = page.context()
  page.on('pageerror', e => errors.push(e.name))
  page.on('response', r => {
    if (r.url().startsWith(url + 'api/') && !r.ok()) errors.push('本机 API 错误 ' + r.status())
  })
  await context.routeWebSocket('**/*', socket => socket.close())
  await context.route('**/*', route => {
    const request = route.request()
    const target = request.url()
    if (/^(data|blob):/.test(target)) return route.continue()
    if (!target.startsWith(url)) return route.abort()
    if (request.method() === 'POST' && target === url + 'api/clouds/fy4b/start')
      return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
    if (target === preview && request.method() === 'POST') {
      const body = request.postDataJSON()
      calls.push(body)
      if (body.online === false) return route.continue()
      // 授权动作只允许一次模拟响应，连本地后端也收不到 online=true。
      if (body.online === true && authorized && mock) {
        authorized = false
        const fetched = Date.now()
        return route.fulfill({ json: {
          ...mock, source: 'open-meteo', is_fallback: false,
          weather_meta: { provider: 'Open-Meteo', step_minutes: 60, reason: '测试模拟响应',
            fetched_at: new Date(fetched).toISOString(), expires_at: new Date(fetched + 3600000).toISOString() },
        } })
      }
    } else if (['GET', 'HEAD'].includes(request.method()) &&
        !/\/api\/spots\/(?:ranking|compare|\d+\/astro-window)/.test(target)) {
      return route.continue()
    }
    errors.push('拒绝未经授权的联网查询或写操作')
    return route.abort()
  })
  const detail = page.locator('.detail')
  const source = detail.locator('.hint.source')
  const privacy = detail.locator('.private-weather summary')
  const range = page.locator('.timeline input[type=range]')
  const patterns = (...expected) => {
    assert.deepEqual(calls.map(c => c.online), expected)
    assert.deepEqual(errors, [])
  }
  async function local(action) {
    const [response] = await Promise.all([page.waitForResponse(preview), action()])
    const data = await response.json()
    assert.equal(response.request().postDataJSON().online, false)
    assert.equal(data.source, 'sample')
    assert.equal(data.is_fallback, true)
    assert.equal(data.weather_meta.retryable, false)
    await source.filter({hasText:'仅天文规划'}).waitFor()
    await privacy.filter({hasText:'查询附近天气'}).waitFor()
    assert.equal(await detail.locator('.scores, .best').count(), 0)
    assert.equal(await page.locator('.timeline .best-period').count(), 0)
    return data
  }

  await page.goto(url + '?at=2027-04-16T06:15&mode=2d', { waitUntil:'domcontentloaded' })
  await page.getByText(/机位库 ·/).waitFor()
  mock = await local(() => inspect(page, '北京园博园'))
  assert.ok(calls[0].id < 0)
  await privacy.click()
  await detail.locator('.private-weather p').filter({hasText:/Open-Meteo.*两位小数/}).waitFor()
  patterns(false)
  console.log('PASS 首次地图探查仅本机计算，展开授权说明不触发在线查询')

  authorized = true
  await button(page, '允许本次查询').click()
  await source.filter({hasText:'Open-Meteo 预报'}).waitFor()
  await detail.locator('.scores').waitFor()
  await privacy.filter({hasText:'本次在线查询范围'}).waitFor()
  patterns(false, true)
  assert.deepEqual(Object.keys(calls[1]).sort(),
    ['id', 'at', 'online', 'lng', 'lat', 'elevation', 'bortle_level', 'themes'].sort())
  assert.ok(['id','at','lng','lat'].every(k => calls[0][k] === calls[1][k]), '授权范围必须为当前点位和时段')
  await range.press('End')
  await page.waitForURL(u => u.searchParams.get('at') === '2027-04-18T06:15')
  await button(page, '关闭机位详情').click()
  await page.locator('.reopen').click()
  await source.filter({hasText:'Open-Meteo 预报'}).waitFor()
  patterns(false, true)
  console.log('PASS 明确授权只模拟一次预报，滑轨末端与重开详情均未续查')

  // 保留固定测试时钟，避免真实日期与时间轴起点重合。
  await page.clock.setFixedTime(new Date('2027-04-16T10:10:00+08:00'))
  await local(() => button(page, '现在').click())
  assert.equal(calls[2].id, calls[0].id)
  assert.equal(calls[2].at, '2027-04-16T10:10:00+08:00')
  await local(() => page.getByLabel('选择拍摄日期').fill('2027-04-20'))
  assert.equal(calls[3].at, '2027-04-20T00:00:00+08:00')
  patterns(false, true, false, false)
  console.log('PASS 跳转时间轴起点和更换日期后恢复本机计算')

  await button(page, '关闭机位详情').click()
  await local(() => inspect(page, '箭扣长城'))
  assert.ok(calls[4].id < 0 && calls[4].id !== calls[0].id)
  assert.ok(calls[4].lng !== calls[0].lng || calls[4].lat !== calls[0].lat, '新取景点不能沿用旧坐标')
  await page.waitForURL(u => u.searchParams.get('at')?.startsWith('2027-04-20T'))
  const plan = new URL(page.url())
  assert.ok(!plan.hash && [...plan.searchParams.keys()].every(k => ['at','start','mode'].includes(k)))
  await page.reload({waitUntil:'domcontentloaded'})
  await page.getByText(/机位库 ·/).waitFor()
  await button(page, '地图探查').waitFor()
  assert.equal(await page.locator('.detail, .reopen').count(), 0)
  patterns(false, true, false, false, false)
  console.log('PASS 关闭后换点不继承授权，刷新不能恢复临时坐标或查询')
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.ok(process.env.WEATHER_OFFLINE === '1' && /ui_zhuying_[a-f0-9]{32}/.test(process.env.DATABASE_URL ?? ''),
    '需要 check_browser.py 创建的离线临时测试库')
  const browser = await chromium.launch({channel:'chrome', headless:true,
    args:['--enable-webgl', '--enable-unsafe-swiftshader', '--disable-background-networking',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
  try {
    const page = await browser.newPage({ viewport:{width:1520,height:940},
      timezoneId:'Asia/Shanghai',serviceWorkers:'block' })
    page.setDefaultTimeout(14000)
    await verify(page)
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
