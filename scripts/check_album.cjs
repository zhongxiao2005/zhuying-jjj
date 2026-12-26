// 仅在 check_browser.py 的隔离服务中回放审核资料。所有图片均复用本地国贸原片。
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { chromium } = require('playwright-core')
const url = process.argv[2]
const at = '2026-12-22T09:13'
const plan = id => url + '?spot=' + id + '&at=' + at + '&mode=2d'
const bytes = readFileSync(join(__dirname,'../frontend/public/photos/7.jpg'))
const local = name => ({name, mimeType:'image/jpeg', buffer:bytes})
const peak = {id:7, name:'测试取景目标', lng:116.475,lat:39.908}
const guide = {
  themes:'测试城市题材', seasons:'测试季节', light:'测试侧光', composition:'测试前景',
  lens:'测试画幅', exposure:'测试包围曝光', difficulty:'中等', access:'测试开放限制',
  precautions:'测试天气提醒', source:'https://example.org/guide', checked:'2026-11-01', note:'测试备注',
}
const photo = {
  id:'07_P01', src:'/photos/07_P01.jpg', title:'测试审核照片', scope:'测试城市天际线',
  author:'测试署名', license:'测试许可', url:'https://example.org/image',
  licenseUrl:'https://example.org/license', date:'2026-01-01', relation:'同景区', distance_km:1.5,
  settings:'测试 ISO 200', scene:'测试晴天', group:'07_G01',
}

async function check(page) {
  page.setDefaultTimeout(14000)
  const errors = []
  let reviewed = false
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('浏览器页面崩溃'))
  await page.routeWebSocket('**/*', socket => socket.close())
  await page.route('**/*', async route => {
    const req = route.request()
    const href = req.url()
    if (req.method() === 'POST' && href === url + 'api/clouds/fy4b/start')
      return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
    if (reviewed && req.method() === 'POST' && href === url+'api/sightline') {
      assert.deepEqual(req.postDataJSON().target, {lng:peak.lng,lat:peak.lat})
      return route.continue()
    }
    if (req.method() !== 'GET' || href.includes('album-private-') || href.startsWith('https://example.org/')) {
      errors.push('出现写请求、发送本地文件名或自动请求来源链接')
      return route.abort()
    }
    if (!href.startsWith(url)) return route.abort()
    if (reviewed && href === url + 'api/spots') {
      const response = await route.fetch({maxRedirects:0})
      const json = await response.json()
      const spot = json.features.find(f => f.properties.id === 7)
      const [lng,lat] = spot.geometry.coordinates
      spot.properties.target_peak = {...peak,approximate:false}
      spot.properties.field_notes = {
        spot_id:7, lng, lat, reviewed_on:'2026-11-03', guide, photos:[photo], panorama:null,
        target:{...peak,station_source:'https://example.org/station',source:'https://example.org/peak',checked:'2026-11-01'},
      }
      return route.fulfill({response,json})
    }
    if (reviewed && href === url + photo.src.slice(1)) {
      return route.fulfill({contentType:'image/jpeg',body:bytes})
    }
    return route.continue()
  })

  const button = (name, scope = page) => scope.getByRole('button', {name,exact:true})
  const detail = page.locator('.detail')
  const input = detail.locator('input[aria-label="选择本地实拍照片"]')
  const gallery = page.getByRole('dialog', {name:'实景地图'})
  const article = gallery.locator('article')
  const fileName = detail.locator('.photo-picker .filename')
  const guideToggle = detail.locator('.shooting-guide summary')
  const seeOriginal = async path => {
    const image = article.locator('img')
    await image.evaluate(img => img.decode())
    const source = await image.getAttribute('src')
    if (path) assert.equal(source,path)
    else assert.match(source,/^blob:/)
  }
  const keepPlan = async id => {
    assert.equal(page.url(),plan(id))
    assert.equal(await page.locator('.time-head strong').innerText(),'09:13')
    assert.equal(await detail.locator('h2').innerText(),id === 7 ? '国贸 CBD 观景位' : '颐和园谐趣园')
    assert.deepEqual(errors,[])
  }

  await page.goto(plan(7),{waitUntil:'domcontentloaded'})
  await guideToggle.click()
  await detail.getByText(/摄影攻略待核实/).waitFor()
  const light = detail.getByRole('group',{name:'所选时刻取景参考'})
  await light.filter({hasText:/09:13.*方位/s}).waitFor()
  const time = page.locator('.timeline input[type=range]')
  await time.press('ArrowRight')
  await light.filter({hasText:/09:14/}).waitFor()
  await time.press('Home')
  await page.waitForURL(plan(7))
  await guideToggle.click()
  assert.ok(await input.evaluate(el=>el.multiple))
  const files = ['album-private-a.jpg','album-private-b.jpg']
  await input.setInputFiles(files.map(local))
  await fileName.filter({hasText:files[0]}).waitFor()
  await button('查看实景 · 3 张原片',detail).click()
  await seeOriginal()
  await button('下一张实拍',article).click()
  await seeOriginal()
  assert.match(await article.innerText(),/自选照片 · album-private-b\.jpg/)
  // 自选照片没有外部署名和来源，机位自身的外站全景入口仍然保留。
  assert.equal(await article.locator('a:not(.online-panorama)').count(),0)
  assert.equal(await article.locator('a.online-panorama').getAttribute('href'),
    'https://www.skypixel.com/photo360s/c878d5af-c401-4691-8973-fe578794a808')
  await button('下一张实拍',article).click()
  await seeOriginal('/photos/7.jpg')
  await button('上一张实拍',article).click()
  await button('返回地图',gallery).click()
  assert.equal(await fileName.innerText(),files[1])
  await button('移除自选照片',detail).click()
  assert.equal(await fileName.innerText(),files[0])
  await button('移除自选照片',detail).click()
  await button('查看实景 · 单张原片',detail).click()
  await seeOriginal('/photos/7.jpg')
  await button('返回地图',gallery).click()
  await keepPlan(7)
  console.log('PASS 无攻略时按所选时刻提示，国贸多选、相册切换、返回同步和逐张移除均保留原计划')

  reviewed = true
  await page.reload({waitUntil:'domcontentloaded'})
  await guideToggle.click()
  const notes = detail.getByLabel('已审核摄影攻略')
  await notes.waitFor()
  const text = await notes.innerText()
  for (const value of [guide.composition,guide.lens,guide.exposure,guide.access,guide.checked,'2026-11-03']) {
    assert.ok(text.includes(value),value)
  }
  assert.equal(await notes.getByRole('link',{name:'攻略来源'}).getAttribute('href'),guide.source)
  await guideToggle.click()
  const aim = button('使用核实目标 · 测试取景目标',detail)
  await aim.click()
  await detail.locator('.aim .target-angle').waitFor()
  assert.equal(await detail.getByRole('link',{name:'站位来源'}).getAttribute('href'),'https://example.org/station')
  assert.equal(await detail.getByRole('link',{name:'目标来源'}).getAttribute('href'),'https://example.org/peak')
  await button('清除目标',detail).click()
  await aim.waitFor()
  console.log('PASS 模拟已核实目标，按提供的坐标请求本地剖面，核对双来源、清除与再次选择入口')
  await button('查看实景 · 2 张原片',detail).click()
  await seeOriginal(photo.src)
  assert.match(await article.innerText(),/同景区 · 距站位约 1\.5 km/)
  assert.match(await article.innerText(),/原片拍摄参数 · 测试 ISO 200/)
  assert.equal(await article.getByText(photo.author).getAttribute('href'),photo.url)
  assert.equal(await article.getByText(photo.license).getAttribute('href'),photo.licenseUrl)
  await button('下一张实拍',article).click()
  await seeOriginal('/photos/7.jpg')
  assert.doesNotMatch(await article.innerText(),/测试 ISO 200|测试署名/)
  await button('上一张实拍',article).click()
  await button('返回地图',gallery).click()
  await button('放大实拍取景',detail).click()
  const view = page.locator('.viewfinder')
  await button('实拍原片',view).click()
  await view.getByText(/拍摄参数 · 测试 ISO 200/).waitFor()
  await view.locator('button:enabled').filter({hasText:'保存'}).waitFor()
  await button('收起实拍取景',view).click()
  await keepPlan(7)
  reviewed = false
  await page.reload({waitUntil:'domcontentloaded'})
  await guideToggle.click()
  await detail.locator('.guide-pending').waitFor()
  assert.equal(await notes.count(),0)
  assert.equal(await aim.count(),0)
  await button('查看实景 · 单张原片',detail).click()
  await seeOriginal('/photos/7.jpg')
  await button('返回地图',gallery).click()
  await keepPlan(7)
  console.log('PASS 拦截模拟已审攻略和相册，核对原片参数、来源、许可、切图及撤回后恢复')

  // 在同一页切换到无实景资料的北京新机位，国贸素材不能随选点转移。
  await page.locator('.filter-head').click()
  await page.getByLabel('选择机位', {exact:true}).selectOption('32')
  await detail.getByRole('heading', {name:'北京古观象台',exact:true}).waitFor()
  await page.waitForURL(plan(32))
  assert.equal(await detail.locator('.online-panorama').count(), 0)
  assert.equal(await detail.getByRole('button',{name:/查看实景|摄影师视角/}).count(), 0)
  await button('实景地图').click()
  await gallery.getByText(/「北京古观象台」暂无站内实拍照片/).waitFor()
  assert.equal(await gallery.locator('article img, a.online-panorama').count(), 0)
  await gallery.getByRole('button',{name:/正阳门广场/}).waitFor()
  await button('返回地图',gallery).click()
  assert.equal(page.url(),plan(32))
  assert.deepEqual(errors,[])
  console.log('PASS 新机位不借用国贸照片或链接，附近正阳门全景单独列出')

  await page.goto(plan(27),{waitUntil:'domcontentloaded'})
  await button('摄影师视角 · 360°',detail).waitFor()
  await input.setInputFiles(local('album-private-c.jpg'))
  await button('查看实景 · 单张原片',detail).click()
  await seeOriginal()
  await button('进入本机位 360° 全景',article).click()
  const viewer = page.getByRole('dialog',{name:'摄影师全景取景器'})
  await viewer.locator('canvas.ready').waitFor()
  assert.equal(await viewer.getByLabel('切换全景机位').inputValue(),'27')
  await button('查看本机位照片',viewer).click()
  await seeOriginal()
  await button('返回地图',gallery).click()
  await button('移除自选照片',detail).click()
  assert.equal(await button('查看实景 · 单张原片',detail).count(),0)
  await button('摄影师视角 · 360°',detail).waitFor()
  await keepPlan(27)
  console.log('PASS 谐趣园照片与全景互切，移除自选照片后保留原全景，无上传')
}

async function run() {
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  const {DATABASE_URL,...env} = process.env
  assert.ok(env.WEATHER_OFFLINE === '1' && /-csearch_path=ui_zhuying_[a-f0-9]{32},public/.test(DATABASE_URL || ''),
    '请从 check_browser.py 的临时离线服务运行')
  const browser = await chromium.launch({channel:'chrome',headless:true,env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1520,height:940},timezoneId:'UTC',serviceWorkers:'block'})
    await check(page)
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
