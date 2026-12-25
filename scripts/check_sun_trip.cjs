// 隔离服务提供的固定天气，地形、天文、出行榜和详情走实际计算。
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const url = process.argv[2]

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  assert.equal(env.WEATHER_OFFLINE, '1')
  assert.match(DATABASE_URL, /search_path=ui_zhuying_[a-f0-9]{32},public/)
  const browser = await chromium.launch({channel:'chrome',headless:true,env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  const page = await browser.newPage({viewport:{width:1520,height:940},timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
  const errors = []
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => errors.push(error.message))
  let ranks = 0, details = 0
  await page.route('**/*', route => {
    const req = route.request()
    if (!req.url().startsWith(url) || req.method() !== 'GET') return route.abort()
    if (req.url().startsWith(url + 'api/spots/ranking?')) ranks++
    if (req.url().startsWith(url + 'api/spots/1/astro-window?')) details++
    return route.continue()
  })
  const el = s => page.locator(s)
  const check = name => page.getByRole('checkbox',{name})
  const button = name => page.getByRole('button',{name})
  const rows = el('.rankings button')
  const time = () => el('.time-head strong').innerText()
  async function visible() {
    await el('.sun-choice').filter({hasText:'连续 16 个整分钟'}).waitFor()
    assert.equal(await time(),'08:11')
    assert.match(await el('.detail .best').innerText(),/82 分.*08:04–08:19/s)
    assert.match(await el('.timeline .best-period').getAttribute('aria-label'),/地形可见窗口 12月23日 08:04–08:19/)
  }
  try {
    await page.goto(url + '?at=2026-12-22T02:00&mode=2d',{waitUntil:'domcontentloaded'})
    await page.getByText(/机位库 ·/).waitFor()
    await el('.filter-head').click()
    await page.getByLabel('机位排序').selectOption('sunrise')
    await rows.filter({hasText:'东灵山'}).waitFor()
    assert.match(await rows.innerText(),/山体遮挡.*100 分/s)
    assert.match(await rows.locator('.score-gap').innerText(), /阵风/)
    const midpoint = check('只看中点太阳上缘可见的机位')
    const strict = check('按太阳上缘可见分钟重选')
    await midpoint.check()
    await rows.waitFor({state:'detached'})
    await strict.check()
    assert.equal(await midpoint.isChecked(),false)
    assert.match(await rows.innerText(),/地形可见 · 16 分钟.*82 分/s)
    const options = page.getByLabel('选择机位').locator('option')
    assert.equal(await options.count(),2)
    assert.match(await options.last().innerText(),/82 分.*东灵山/)
    await rows.click()
    await visible()
    for (const selector of ['.detail .score-gap','.detail .window-gap']) {
      assert.match(await el(selector).first().innerText(), /降水.*阵风/s)
    }
    console.log('PASS 缺测项随推荐窗口与当前整点分别标明，榜单、详情和窗口均能辨认缺报')
    await el('.terrain summary').click()
    assert.match(await el('.terrain').innerText(),/08:11 · 太阳上缘可能可见/)
    console.log('PASS 模拟天气经隔离缓存，原推荐中点被挡，重选可见分钟改为较低分并同步详情和时间轴')
    await button('查看原推荐时段').click()
    assert.match(await el('.detail .best').innerText(),/100 分/)
    assert.match(await el('.detail').innerText(),/窗口中点预计有山体遮日/)
    await button(/转到地形可见时段/).click()
    await visible()
    await button('返回机位题材').click()
    await el('.sun-choice').waitFor({state:'detached'})
    await el('.terrain .visible-trip').filter({hasText:'日出'}).click()
    await visible()
    assert.equal(ranks,1)
    assert.equal(details,1)
    assert.deepEqual(errors,[])
    console.log('PASS 可见时段与原推荐互切，从地形详情重新定位，不重复查询或移动时间轴起点')
    await page.goto(url + '?at=2026-12-22T12:00&start=2026-12-22T02:00&mode=2d',{waitUntil:'domcontentloaded'})
    await page.getByText(/机位库 ·/).waitFor()
    await el('.filter-head').click()
    const pick = async (mode, label, window) => {
      await page.getByLabel('机位排序').selectOption(mode)
      const item = rows.filter({hasText:'东灵山'})
      const score = parseInt(await item.locator('b').innerText(),10)
      assert.ok(Number.isFinite(score))
      await item.click()
      await el('.detail .scores em').filter({hasText:label}).waitFor()
      assert.equal(await el('.detail .scores strong').innerText(),String(score))
      assert.match(await el('.detail .best').innerText(),window)
      assert.equal(await time(),'12:00')
      return score
    }
    const day = await pick('day','日景',/日出最佳窗口/)
    const night = await pick('night','星空',/星空最佳窗口/)
    assert.notEqual(day,night)
    assert.deepEqual(errors,[])
    console.log('PASS 同机位切换日景与星空榜，详情主分和窗口题材跟榜单一致，时间轴停在原时刻')
  } catch (error) {
    console.error(errors, (await el('body').innerText()).slice(0,1250))
    throw error
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
