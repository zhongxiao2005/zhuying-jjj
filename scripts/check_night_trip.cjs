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
  const button = name => page.getByRole('button',{name,exact:true})
  async function active(minutes) {
    await el('.moonless-choice button[aria-pressed=true]').filter({hasText:minutes+' 分钟'}).waitFor()
    assert.match(await el('.timeline .best-period').getAttribute('aria-label'),new RegExp('连续无月黑夜 '+minutes+' 分钟'))
    assert.match(await el('.moonless-choice .moonless-summary').innerText(),/最高云量 .*最大风速 8 km\/h.*卫星夜光/s)
  }
  try {
    await page.goto(url + '?at=2026-12-12T02:00&mode=2d',{waitUntil:'domcontentloaded'})
    await page.getByText(/机位库 ·/).waitFor()
    await el('.filter-head').click()
    await page.getByLabel('机位排序').selectOption('stars')
    await page.getByLabel('连续无月黑夜',{exact:true}).selectOption('60')
    const row = el('.rankings button').filter({hasText:'东灵山'})
    await row.locator('.moonless-summary').waitFor()
    assert.match(await row.innerText(),/最高云量 .*最大风速 8 km\/h.*卫星夜光/s)
    await row.click()
    await active(60)
    for (const n of [30,90]) {
      await el('.moonless-choice button').filter({hasText:n+' 分钟'}).click()
      await active(n)
    }
    assert.equal(ranks,1)
    assert.equal(details,1)
    console.log('PASS 当晚连续无月黑夜榜单、详情、时间轴切换 30/60/90 分钟，最高云量与最大风速可核查')
    const before = await el('.time-head strong').innerText()
    await button('拍摄计划与收藏').click()
    await button('保存计划').click()
    await el('.library').getByText(/已保存/).waitFor()
    await page.reload({waitUntil:'domcontentloaded'})
    await el('.moonless-choice').waitFor()
    await button('拍摄计划与收藏').click()
    await el('.library article').getByText('恢复').click()
    await active(90)
    assert.equal(await el('.time-head strong').innerText(),before)
    await button('查看原推荐时段').click()
    await el('.moonless-choice .moonless-summary').waitFor({state:'detached'})
    assert.match(await el('.timeline .best-period').getAttribute('aria-label'),/^最佳窗口/)
    console.log('PASS 本机重开无月计划时重新取数，可切回普通星空推荐')
    assert.deepEqual(errors,[])
  } catch (e) {
    console.error(errors,(await el('body').innerText()).slice(0,1100))
    throw e
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e);process.exitCode=1})
