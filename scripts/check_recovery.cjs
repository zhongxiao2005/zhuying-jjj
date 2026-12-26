// node scripts/check_recovery.cjs http://127.0.0.1:5173/
// 仅加载本机前端。所有 API 在隔离浏览器内模拟，只接受风云启动通知，禁止实际写入和采集。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const driver = path.join(__dirname, '..', '.tools', 'browser-test', 'node_modules', 'playwright-core')
const { chromium } = require(fs.existsSync(driver) ? driver : 'playwright-core')
const url = process.argv[2] || 'http://127.0.0.1:5173/'
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)

const now = Date.parse('2026-12-23T00:00:00Z')
const step = 3 * 3600_000
const grid = {width:3, height:3, bounds:[115.4,39.4,117.6,41.1]}
const frames = Array.from({length:18}, (_,i) => ({
  ...grid, run:now-2*step, t:now+i*step, total:Array(9).fill(64),
  low:Array(9).fill(30), mid:Array(9).fill(45), high:Array(9).fill(25),
}))
const responses = {
  '/api/health':{service:'zhuying',status:'ok'},
  '/api/zones':{type:'FeatureCollection',features:[{
    type:'Feature',
    geometry:{type:'Polygon',coordinates:[[[116,39],[117,39],[117,40],[116,40],[116,39]]]},
    properties:{id:1,name:'重连测试区',color:'#ff6245',
      observation:{period:'2025-12',units:'nW cm⁻² sr⁻¹',median:1.2,usable:12,cells:16}},
  }]},
  '/api/spots':{type:'FeatureCollection', features:[{
    type:'Feature', geometry:{type:'Point',coordinates:[116.4,39.9]},
    properties:{id:10001, name:'重连测试机位', region:'北京', themes:['城市'], elevation:40,
      bortle_level:7, difficulty:'简单', is_custom:true, revision:'1'},
  }]},
  '/api/clouds/forecast':{source:'forecast', frames, checked:now, revision:'test', ready:18, expected:18},
  '/api/clouds/profiles':{frames:[], ready:0, expected:0, refreshing:false},
  '/api/clouds/fy4b':{source:'fy4b', status:'manual', frames:[]},
  '/api/clouds/satellite':{source:'satellite', frames:[{...grid,t:now,ir:Array(9).fill(90)}]},
}

async function run() {
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({
    channel:process.env.MAP_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    headless:true, env, args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader'],
  })
  try {
    const page = await browser.newPage({viewport:{width:1440,height:860},serviceWorkers:'block'})
    page.setDefaultTimeout(45_000)
    await page.clock.install({time:now})
    const errors = []
    const attempts = {503:[], 200:[]}
    const startup = url + 'api/clouds/fy4b/start'
    const starts = []
    let disconnected = true
    let documents = 0
    page.on('pageerror', error => errors.push(error.message))
    page.on('crash', () => errors.push('页面崩溃'))
    page.on('dialog', dialog => {
      errors.push('意外对话框 ' + dialog.type())
      return dialog.dismiss()
    })
    page.on('popup', popup => {
      errors.push('意外弹出窗口')
      return popup.close()
    })
    await page.context().route('**/*', route => {
      const req = route.request()
      const {pathname} = new URL(req.url())
      if (req.method() === 'POST' && req.url() === startup) {
        if (disconnected || !attempts[200].includes('/api/spots')) errors.push('机位库恢复前发送了风云启动通知')
        starts.push(req)
        return route.fulfill({json:responses['/api/clouds/fy4b']})
      }
      if (req.method() !== 'GET') {
        errors.push(req.method() + ' ' + pathname)
        return route.abort()
      }
      if (!req.url().startsWith(url)) return route.abort()
      if (req.resourceType() === 'document') documents++
      if (!pathname.startsWith('/api/')) return route.continue()
      if (disconnected) {
        attempts[503].push(pathname)
        return route.fulfill({status:503, json:{detail:'模拟本机后端临时中断'}})
      }
      if (!responses[pathname]) {
        errors.push('未模拟的本机接口 ' + pathname)
        return route.abort()
      }
      attempts[200].push(pathname)
      return route.fulfill({json:responses[pathname]})
    })

    const button = name => page.getByRole('button',{name,exact:true})
    const panel = page.locator('.weather')
    await page.goto(url+'?mode=3d',{waitUntil:'domcontentloaded'})
    await page.locator('.map-status').filter({hasText:'高程', hasNotText:'加载中'}).waitFor()
    await button('重连机位库').waitFor()
    await page.locator('.filter-head').click()
    await button('地图图层').click()
    await page.getByRole('checkbox',{name:'光污染示意'}).check()
    await page.locator('.filter-head').click()
    const zones = page.locator('.zone-stats')
    await page.locator('.night-key').filter({hasText:'等待机位库连接'}).waitFor()
    assert.ok(await zones.isHidden(),'断网时示意区不能伪装为卫星观测')
    await button('天气云图').click()
    await button('分层预报').click()
    await panel.locator('.cloud-retry').filter({hasText:'本地连接中断'}).waitFor()
    assert.match(await page.locator('.brand').innerText(), /机位库离线/)

    // 只恢复模拟服务，不点击重试、不刷新、不切换页面或触发网络恢复事件。
    assert.equal(starts.length, 0)
    const start = Date.now()
    disconnected = false
    await Promise.all([
      page.waitForResponse(r => r.url() === startup && r.request().method() === 'POST'),
      button('添加机位').waitFor(),
      page.locator('.filter-head small').filter({hasText:/^1\s*\/\s*1$/}).waitFor(),
      panel.locator('.readout').filter({hasText:'预报'}).waitFor(),
      panel.locator('.summary').filter({hasText:'64%'}).waitFor(),
      zones.locator('summary').filter({hasText:'分区夜光 · 2025-12'}).waitFor(),
    ])
    for (const endpoint of ['/api/spots','/api/clouds/forecast']) {
      assert.ok(attempts[503].includes(endpoint), endpoint+' 未经历 503')
      assert.ok(attempts[200].includes(endpoint), endpoint+' 未自动重连')
    }
    assert.equal(await button('添加机位').isEnabled(), true)
    assert.equal(await button('重连机位库').count(), 0)
    assert.doesNotMatch(await page.locator('.brand').innerText(), /离线|正在读取机位/)
    assert.doesNotMatch(await panel.innerText(), /本地天气服务未连接|本地连接中断/)
    assert.ok(attempts[200].includes('/api/zones'),'重连后未自动获取分区夜光')
    await zones.locator('summary').click()
    const zone = zones.locator('div').filter({hasText:'重连测试区'})
    assert.match(await zone.innerText(),/1\.20/)
    assert.match(await zone.innerText(),/75%/)
    assert.equal(await page.locator('[role="dialog"]:visible, dialog[open]').count(), 0)
    assert.equal(documents, 1, '页面发生重载')
    assert.equal(starts.length, 1, '机位库恢复后应仅通知一次风云启动')
    assert.match(starts[0].headers()['content-type'], /^application\/json(?:;|$)/i)
    assert.deepEqual(starts[0].postDataJSON(), {})
    assert.deepEqual(errors, [])
    console.log('机位库、分区夜光和分层预报已自动恢复，模拟风云启动通知一次，无刷新、实际写入或弹窗，耗时', Date.now()-start, 'ms')
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
