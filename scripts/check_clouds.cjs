// 默认使用隔离库 + 固定测试格网。显式 --live 时只读本机真实云图，需预先取齐当前批次。
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const url = process.argv[2] || 'http://127.0.0.1:5173/'
const live = process.argv.includes('--live')
const directory = live ? process.argv[4] : null
const hour = 3600_000
function fixture(source) {
  const now = Math.floor(Date.now()/hour)*hour
  const first = Math.floor(now/(3*hour))*3*hour
  // 中心点落在北京内。当前低云为零、红外较弱，另设有信号的前后时次检查跳转。
  const sample = {width:3,height:3,bounds:[112,36,121,44]}
  const frames = source === 'forecast'
    ? Array.from({length:18},(_,i)=>({...sample,run:first-6*hour,t:first+i*3*hour,
        total:[64,75,64,50,70,50,75,90,64],low:i < 2 ? Array(9).fill(0) : [10,15,30,20,55,10,15,30,10],
        mid:[40,30,20,20,30,40,30,20,40],high:Array(9).fill(30+i)}))
    : Array.from({length:6},(_,i)=>({...sample,t:now-(5-i)*hour,ir:[10,60,100,120,i===5 ? 42 : 160+i,150+i,120,40,60]}))
  return {source,frames,revision:source,checked:now,expected:frames.length,ready:frames.length}
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({ channel:process.env.MAP_TEST_BROWSER || 'chrome', env, headless:true,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader'] })
  const page = await browser.newPage({viewport:{width:1440,height:860},serviceWorkers:'block'})
  page.setDefaultTimeout(30000)
  const errors = []
  const queries = []
  let disconnect = false
  page.on('pageerror', e => errors.push(e.message))
  page.on('crash', () => errors.push('页面崩溃'))
  page.on('console', msg => {
    if (/WebGL: INVALID|GL_INVALID|Vue warn|Uncaught/.test(msg.text())) errors.push(msg.text().slice(0,200))
  })
  await page.route('**/*', route => {
    const req = route.request()
    if (req.method() === 'POST' && req.url() === url + 'api/clouds/fy4b/start')
      return route.fulfill({json:{source:'fy4b',status:'manual',frames:[]}})
    if (req.url().startsWith(url+'api/clouds/')) {
      // 独立的立体云清单会随页面预热。这里仍检查开启云图前没有其他天气请求。
      if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/clouds/profiles')
        return route.fulfill({json:{offline:true,refreshing:false,frames:[],expected:0,ready:0}})
      // 本脚本验证红外及其离线回退，风云配对由 check_fy4b.cjs 独立验证。
      if (new URL(req.url()).pathname === '/api/clouds/fy4b')
        return route.fulfill({json:{source:'fy4b',status:'manual',frames:[]}})
      queries.push(req.url())
      if (disconnect) return route.abort()
      if (!live) return route.fulfill({json:fixture(new URL(req.url()).pathname.split('/').at(-1))})
    }
    if (req.url().startsWith(url) && req.method() === 'GET') return route.continue()
    return route.abort()
  })
  const panel = page.locator('.weather')
  const click = name => page.getByRole('button',{name,exact:true}).click()
  const slider = page.locator('.time-track input')
  async function setInput(input, n) {
    await input.evaluate((el,v) => {
      el.value = v
      el.dispatchEvent(new Event('input',{bubbles:true}))
    },n)
  }
  async function snapshot(name) {
    await page.waitForTimeout(650)
    if (directory) await page.screenshot({path:path.join(directory,name+'.png')})
    console.log(name, await page.locator('.map-status').innerText(),
      (await panel.locator('.readout,.warning').allInnerTexts()).join(' ').replaceAll('\n',' '))
  }
  async function ready(key) {
    await page.locator('.readout').filter({hasText:key}).waitFor()
  }
  try {
    await page.goto(url,{waitUntil:'domcontentloaded'})
    await page.waitForFunction(()=>document.querySelector('.map-status')?.innerText.includes('高程') &&
      !document.querySelector('.map-status').innerText.includes('加载中'))
    assert.equal(queries.length,0)
    await snapshot('off')
    await click('天气云图')
    await ready('红外观测')
    await snapshot('infrared')
    const readings = page.locator('.city-label[data-cloud]')
    const probe = page.locator('.cloud-probe')
    await page.mouse.move(690,340)
    await probe.filter({hasText:'红外强度'}).waitFor()
    assert.ok(!(await probe.innerText()).includes('%'))
    assert.equal(await readings.count(),0)
    if (!live) {
      await panel.getByText(/本帧信号较弱/).waitFor()
      await panel.locator('.compare-cloud').click()
      await panel.locator('.summary').filter({hasText:'164'}).waitFor()
      await click('回到现在')
    }
    await click('空间分析')
    await panel.waitFor({state:'hidden'})
    await click('空间分析')
    await ready('红外观测')
    await page.getByLabel('选择拍摄日期').fill('2001-01-01')
    await page.getByText(/可查看过去 24 小时/).waitFor()
    await click('回到现在')
    await ready('红外观测')
    const history = page.getByLabel('回看卫星观测')
    assert.ok(await history.locator('option').count() >= 3)
    const past = await history.locator('option').last().getAttribute('value')
    await history.selectOption(past)
    assert.equal(await slider.inputValue(),past)
    await snapshot('history')
    await click('现在')
    const anchor = Number(await slider.inputValue())
    await click('分层预报')
    await ready('预报')
    await click('低云')
    await readings.first().waitFor({state:'attached'})
    assert.deepEqual(await readings.allTextContents(),[
      '北京','门头沟','房山','通州','顺义','昌平','大兴','怀柔','平谷','密云','延庆',
    ])
    await page.mouse.move(690,340)
    await probe.filter({hasText:/低云 \d+%/}).waitFor()
    if (!live) {
      await panel.getByText(/预报值全部为零/).waitFor()
      assert.equal(await readings.first().getAttribute('data-cloud'),'0%')
      await panel.locator('.compare-cloud').click()
      await panel.locator('.summary').filter({hasText:'55%'}).waitFor()
      assert.ok(Number(await slider.inputValue()) > anchor)
      assert.equal(await panel.locator('.bands [aria-pressed=true]').innerText(),'低云')
    }
    await click('总云')
    await setInput(slider,anchor+hour)
    await ready('预报')
    await snapshot('forecast')
    for (const band of ['低云','中云','高云','叠加']) {
      await click(band)
      assert.equal(await panel.getByText(band,{exact:true}).first().getAttribute('aria-pressed'),'true')
    }
    await setInput(slider,anchor+24*hour)
    await snapshot('layers')
    await setInput(slider,anchor+48*hour)
    await ready('预报')
    await snapshot('end')
    await click('二维地图')
    await page.waitForFunction(()=>document.querySelector('.map-status')?.innerText.includes('普通地图'))
    await snapshot('flat')
    await click('关闭天气图层')
    await click('天气云图')
    await ready('预报')
    await click('三维地形')
    const mapClip = {x:400,y:145,width:620,height:385}
    await setInput(page.getByLabel('云图不透明度'),0)
    await snapshot('transparent')
    assert.equal(await readings.count(),0)
    assert.ok(await probe.isHidden())
    const clear = await page.screenshot({clip:mapClip})
    await setInput(page.getByLabel('云图不透明度'),100)
    await snapshot('opaque')
    if (!live) assert.ok(!clear.equals(await page.screenshot({clip:mapClip})), '开关云量须改变地图像素')
    await page.getByLabel('选择拍摄日期').fill('2098-10-11')
    await page.getByText(/可查看过去 24 小时/).waitFor()
    await snapshot('missing')
    disconnect = true
    await click('回到现在')
    await panel.getByText(/使用有效缓存/).waitFor()
    await ready('红外观测')
    await snapshot('offline')
    disconnect = false
    await click('重试')
    await panel.getByText(/使用有效缓存/).waitFor({ state:'hidden' })
    await click('分层预报')
    await page.locator('.filter-head').click()
    await page.getByLabel('选择机位',{exact:true}).selectOption('1')
    await page.locator('.filter-head').click()
    await panel.locator('.grid-values').filter({hasText:'东灵山'}).waitFor()
    await page.locator('.map-status').filter({hasText:'缩小地图查看'}).waitFor()
    await panel.locator('.zoom-out').waitFor()
    assert.equal(await readings.count(),0)
    assert.equal(await panel.locator('.grid-values b').count(),4)
    await snapshot('spot')
    await panel.locator('.zoom-out').click()
    await page.locator('.map-status').filter({hasText:'缩小地图查看'}).waitFor({state:'hidden'})
    await page.setViewportSize({width:390,height:844})
    await ready('预报')
    await snapshot('phone')
    await page.locator('.filter-head').click()
    await page.getByLabel('选择机位',{exact:true}).selectOption('3')
    await page.locator('.detail').waitFor()
    assert.equal(await page.getByRole('button',{name:'天气云图'}).getAttribute('aria-expanded'),'false')
    const box = await panel.boundingBox()
    const detail = await page.locator('.detail').boundingBox()
    assert.ok(detail.y >= box.y+box.height, '手机选点后，天气控件不应遮挡机位详情')
    await snapshot('phone-detail')
    await click('关闭天气图层')
    assert.ok(await panel.locator('.readout').isHidden())
    if (!live) {
      const old = fixture('satellite')
      old.frames = old.frames.slice(0,2)
      await page.route('**/api/clouds/satellite?*',route => route.fulfill({json:old}))
      await page.goto(url+'?mode=2d',{waitUntil:'domcontentloaded'})
      await click('天气云图')
      await panel.getByText(/最近一次红外观测距今/).waitFor()
      assert.ok(await panel.locator('.readout').isHidden())
      await panel.getByRole('button',{name:/回看最近观测/}).click()
      await ready('红外观测')
      assert.equal(await slider.inputValue(),String(old.frames.at(-1).t))
      console.log('PASS 过期卫星图不冒充当前观测，手机端可回到最后一次有数据的时刻')
    }
    assert.ok(await page.locator('.map-recovery').isHidden())
    assert.deepEqual(errors,[])
    console.log('云图联动检查通过',queries.length,'次本机请求')
  } catch (e) {
    console.error('天气面板',await panel.textContent({timeout:2000}).catch(()=>null),errors)
    if (directory) await page.screenshot({path:path.join(directory,'error.png')}).catch(()=>{})
    throw e
  } finally {
    await browser.close()
  }
}
run().catch(e=>{ console.error(e); process.exitCode = 1 })
