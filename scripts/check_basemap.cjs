// 仅访问 check_browser.py 的隔离站点。拦截外部影像，验证断网时二维、三维可独立使用。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const url = process.argv[2]

// 国贸西侧，避开面板、机位标记和图例。抽查实际画面，避免仅状态栏切回普通地图。
async function sampleMap(page) {
  const shot = await page.screenshot({clip:{x:460,y:335,width:300,height:240}})
  return page.evaluate(async png=>{
    const bytes = Uint8Array.from(atob(png),c=>c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes],{type:'image/png'}))
    const ctx = new OffscreenCanvas(60,48).getContext('2d')
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image,0,0,60,48)
    image.close()
    return [...ctx.getImageData(0,0,60,48).data]
  },shot.toString('base64'))
}

async function checkImageChange(page, original, changed, message) {
  // MapLibre 修改图层可见性后，浏览器合成帧可能稍晚于状态栏更新。
  const until = Date.now()+5000
  let difference
  do {
    const current = await sampleMap(page)
    difference = current.reduce((sum,value,i)=>sum + Math.abs(value-original[i]),0)/(current.length*0.75)
    if (changed ? difference>10 : difference<10) return current
    await page.waitForTimeout(100)
  } while (Date.now()<until)
  assert.fail(message+'，平均 RGB 通道变化 '+difference.toFixed(1))
}

async function run() {
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  const {DATABASE_URL,...env} = process.env
  const browser = await chromium.launch({channel:process.env.MAP_TEST_BROWSER || 'chrome',headless:true,env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1680,height:940},serviceWorkers:'block'})
    page.setDefaultTimeout(20000)
    const errors = [], terrain = [], chunks = {streets:0, buildings:0}
    const button = name => page.getByRole('button',{name,exact:true})
    const retry = button('重试高清影像')
    page.on('pageerror',e=>errors.push(e.message))
    page.on('crash',()=>errors.push('页面崩溃'))
    page.on('response',response=>{
      const path = new URL(response.url()).pathname
      const match = /^\/(streets|buildings)\/tiles\.bin$/.exec(path)
      if (!match) return
      const range = response.request().headers().range
      const returned = response.headers()['content-range']
      if (response.status() !== 206 || !/^bytes=\d+-\d+$/.test(range) ||
          !returned?.startsWith(range.replace('=', ' ')+'/')) {
        errors.push([path,response.status(),range,returned])
      } else chunks[match[1]]++
    })
    await page.route('**/*',route=>{
      const request = route.request()
      const {hostname,pathname} = new URL(request.url())
      if (pathname.startsWith('/terrain/') || ['services.arcgisonline.com','tiles.maps.eox.at'].includes(hostname)) {
        terrain.push(hostname+pathname)
      }
      if (request.url().startsWith(url) && request.method()==='GET') return route.continue()
      return route.abort()
    })
    async function settled(mode, buildings=false) {
      await page.waitForFunction(({mode,buildings})=>{
        const status = document.querySelector('.map-status')?.innerText
        return status?.includes(mode==='2d' ? '普通地图' : '高程') && !status.includes('加载中') &&
          status.includes('部分建筑按层数估高')===buildings
      },{mode,buildings})
      assert.equal(await button(mode==='2d' ? '二维地图' : '三维地形').getAttribute('aria-pressed'),'true')
      if (mode==='2d') assert.ok(await retry.isHidden(),'普通地图不应显示卫星影像重试')
    }
    async function checkPlan(mode) {
      await page.waitForURL(u=>u.searchParams.get('spot')==='7' && u.searchParams.get('mode')===mode)
      assert.equal(new URL(page.url()).searchParams.get('at'),'2026-12-22T09:17')
      assert.equal(await page.locator('.time-head strong').innerText(),'09:17')
      const pin = page.locator('.region-map .marker.selected')
      assert.match(await pin.locator('span').innerText(),/国贸/)
      // 避免仅切换详情文字，地图却跳回全貌或丢失选中的机位。
      await page.waitForFunction(()=>{
        const pin = document.querySelector('.region-map .marker.selected')?.getBoundingClientRect()
        const scale = document.querySelector('.region-map .maplibregl-ctrl-scale')?.textContent
        if (!pin || !scale) return false
        const meters = parseFloat(scale) * (scale.includes('km') ? 1000 : 1)
        return meters < 5000 && Math.abs(pin.x+pin.width/2-innerWidth/2)<innerWidth*0.1 &&
          Math.abs(pin.y+pin.height/2-innerHeight/2)<innerHeight*0.1
      })
    }

    await Promise.all([
      page.waitForResponse(r=>r.url()===url+'streets/tiles.bin' && r.status()===206),
      page.goto(url+'?at=2026-12-22T09:17&mode=2d',{waitUntil:'domcontentloaded'}),
    ])
    await settled('2d')
    assert.ok(chunks.streets>0)
    assert.equal(chunks.buildings,0,'全貌不应读取建筑分块')
    assert.deepEqual(terrain,[],'直接打开普通地图不应请求高程或影像')
    const filters = page.getByRole('button',{name:/机位筛选/})
    await filters.click()
    await page.getByLabel('选择机位',{exact:true}).selectOption('7')
    await checkPlan('2d')
    await settled('2d')
    await button('地图图层').click()
    const buildings = page.getByRole('checkbox',{name:'三维建筑',exact:true})
    const local = page.getByRole('checkbox',{name:'仅用 2025 底图',exact:true})
    const daily = page.getByRole('checkbox',{name:'单日真彩色',exact:true})
    const status = text => page.locator('.map-status').filter({hasText:text}).waitFor()
    const dailyUrl = url+'terrain/viirs-noaa21-2026-12-23.webp'
    const dailyLabel = 'NOAA-21 真彩色 · 2026-12-23'
    const localLabel = '本地卫星底图 · 2025'
    for (const layer of [buildings,local,daily]) assert.ok(await layer.isDisabled())
    assert.deepEqual(terrain,[],'二维定位国贸不应请求高程或影像')
    const streets = await sampleMap(page)
    console.log('PASS 普通地图按需读取街道分块，全貌与国贸均不加载卫星和高程')

    await button('三维地形').click()
    await retry.waitFor()
    await settled('3d',true)
    await checkPlan('3d')
    assert.ok(chunks.buildings>0,'国贸近景未读取建筑分块')
    assert.ok(terrain.some(path=>path.endsWith('/terrain/eox-2025.bin')),'缺少本地卫星底图')
    assert.ok(!terrain.some(path=>path.endsWith(new URL(dailyUrl).pathname)),'未启用单日图层就请求了影像')
    assert.ok(await buildings.isChecked())
    await buildings.uncheck()
    await settled('3d')
    await local.check()
    await status(localLabel)
    assert.ok(await retry.isHidden())
    const annual = await sampleMap(page)
    const remoteRequests = () => terrain.filter(path=>!path.startsWith('127.0.0.1/')).length
    const before = remoteRequests()

    // HTTP 200 也可能是坏图。回退后重新打开，应能加载正常的本地单日影像。
    await page.route(dailyUrl,route=>route.fulfill({contentType:'image/webp',body:'broken'}),{times:1})
    await daily.check()
    await status('单日影像加载失败，显示 2025 底图')
    assert.ok(!await local.isChecked())
    await checkImageChange(page,annual,false,'损坏影像遮住了年度底图')
    await local.check()
    await status(localLabel)
    assert.ok(!await daily.isChecked())
    const [response] = await Promise.all([page.waitForResponse(dailyUrl),daily.check()])
    assert.equal(response.status(),200)
    await status(dailyLabel)
    await settled('3d')
    assert.ok(!await local.isChecked())
    const trueColor = await checkImageChange(page,annual,true,'单日影像未显示')
    console.log('PASS 本地年度底图与单日真彩色互斥，损坏影像回退，重试后实际画面已更新')

    await buildings.check()
    await settled('3d',true)
    await button('二维地图').click()
    await settled('2d')
    await checkPlan('2d')
    for (const layer of [buildings,local,daily]) assert.ok(await layer.isDisabled())
    assert.doesNotMatch(await page.locator('.map-status').innerText(),/真彩色|卫星底图/)
    await checkImageChange(page,streets,false,'切回二维后路网仍被影像遮挡')
    await button('三维地形').click()
    await status(dailyLabel)
    await settled('3d',true)
    await checkPlan('3d')
    assert.ok(await daily.isChecked())
    assert.ok(!await local.isChecked())
    assert.ok(await retry.isHidden())
    await buildings.uncheck()
    await settled('3d')
    await checkImageChange(page,trueColor,false,'切回三维后单日图层未恢复')
    assert.equal(remoteRequests(),before,'仅用本地影像时不应发起高清图块请求')
    await page.setViewportSize({width:1366,height:768})
    await page.getByRole('checkbox',{name:'光污染示意'}).check()
    await page.locator('.zone-stats summary').click()
    const statusBox = await page.locator('.map-status').boundingBox()
    const timeline = await page.locator('.timeline').boundingBox()
    assert.ok(statusBox.y+statusBox.height <= timeline.y || statusBox.y >= timeline.y+timeline.height,
      '同时显示单日影像和分区说明时，状态行与时间轴重叠')
    assert.deepEqual(errors,[])
    console.log('PASS 国贸建筑分块与开关，二维路网无遮挡，返回三维恢复单日影像、机位、近景和规划时间')
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e);process.exitCode=1})
