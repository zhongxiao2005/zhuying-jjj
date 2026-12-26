// 仅使用本地测试站点。外网失败和恢复均由请求拦截模拟，严禁向外站发请求。
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { chromium } = require('playwright-core')
const publicCount = require('../data/spots.json').length
const url = process.argv[2]

// 1680×940 北京全貌。东灵山现位于约 (299,349)，检测其西侧与房山外缘，另查北侧。
async function checkMask(page) {
  const shot = await page.screenshot({path:process.env.MAP_MASK_SCREENSHOT})
  const {outside,inside} = await page.evaluate(async data => {
    const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,'+data)).blob())
    const ctx = new OffscreenCanvas(bitmap.width,bitmap.height).getContext('2d')
    ctx.drawImage(bitmap,0,0)
    bitmap.close()
    function count(x,y,w,h) {
      const pixels = ctx.getImageData(x,y,w,h).data
      let colored = 0
      for (let i=0;i<pixels.length;i+=4) {
        if (Math.abs(pixels[i]-8)+Math.abs(pixels[i+1]-19)+Math.abs(pixels[i+2]-33)>12) colored++
      }
      return colored/(w*h)
    }
    return {outside:count(32,294,172,90)+count(16,394,126,222)+count(504,76,214,36),
      inside:count(596,394,132,102)}
  },shot.toString('base64'))
  assert.ok(outside<0.004,'区外出现残影 '+outside)
  assert.ok(inside>0.94,'模型未加载 '+inside)
}

async function run() {
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  const {DATABASE_URL,...env} = process.env
  const browser = await chromium.launch({channel:process.env.MAP_TEST_BROWSER || 'chrome',headless:true,env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1680,height:940},serviceWorkers:'block'})
    page.setDefaultTimeout(15000)
    let satellite = 'offline', requests = 0, dem = 0, imagery = 0, first = null
    const broken = new Set(), recovered = new Set()
    const errors = []
    const jpg = readFileSync(join(__dirname,'../frontend/public/terrain/eox-2025.bin'))
    const end = 4+jpg.readUInt32LE(0)
    const [offset,size] = JSON.parse(jpg.toString('utf8',4,end))['8/210/97']
    page.on('pageerror',e=>errors.push(e.message))
    page.on('crash',()=>errors.push('页面崩溃'))
    page.on('response',r=>{
      if (r.url().includes('terrain/tiles/') && r.status()===206) dem++
      if (r.url().includes('/terrain/eox-2025.bin') && r.ok()) imagery++
    })
    await page.route('**/*',route=>{
      const u = route.request().url()
      if (u.startsWith(url) && route.request().method()==='GET') {
        if (u.includes('terrain/tiles/')) first ??= 'local'
        return route.continue()
      }
      if (u.startsWith('https://services.arcgisonline.com/')) {
        first ??= 'online'
        requests++
        if (satellite === 'corrupt') broken.add(u)
        if (satellite === 'ok' && broken.has(u)) recovered.add(u)
        if (satellite !== 'offline') return route.fulfill({
          contentType:'image/jpeg',headers:{'Access-Control-Allow-Origin':'*'},
          body:satellite === 'corrupt' ? Buffer.from('bad jpeg') : jpg.subarray(end+offset,end+offset+size),
        })
      }
      return route.abort()
    })
    const button = name => page.getByRole('button',{name,exact:true})
    async function settled() {
      await page.waitForFunction(()=> {
        const status = document.querySelector('.map-status')?.innerText
        return status?.includes('高程') && !status.includes('加载中')
      })
      await page.waitForTimeout(300)
    }
    async function overview() {
      await button('北京全貌').click()
      // 返回北京全貌的缩放跨度小于 4 级时会经过 450 ms 动画。
      // 等局部视角退出、全貌标注重排后再核对截图。
      await page.waitForFunction(() => {
        const status = document.querySelector('.map-status')?.innerText
        return status?.includes('本地卫星底图') && !status.includes('加载中') &&
          [...document.querySelectorAll('.region-map .marker:not(.selected)')].every(el=>el.classList.contains('dot-only'))
      })
      await settled()
    }
    await page.goto(url+'?spot=1&at=2026-12-22T09:17&mode=3d',{waitUntil:'domcontentloaded'})
    await button('重试高清影像').waitFor()
    await settled()
    assert.equal(first,'local')
    assert.ok(dem>0 && imagery===1 && requests>0)
    const before = requests
    satellite = 'ok'
    await button('重试高清影像').click()
    await button('重试高清影像').waitFor({state:'hidden'})
    assert.ok(requests>before)
    await settled()

    // 进入此前未请求的近景级别。HTTP 200 仍可能是损坏的图块，必须保留重试能力。
    const metersPerPixel = () => page.locator('.region-map .maplibregl-ctrl-scale').evaluate(el => {
      const label = el.textContent
      return parseFloat(label) * (label.includes('km') ? 1000 : 1) / parseFloat(el.style.width)
    })
    const startScale = await metersPerPixel()
    async function zoom(name) {
      await button(name).click()
      await page.waitForTimeout(350) // MapLibre 默认缩放动画为 300 ms，动画结束后才检查瓦片。
      await settled()
    }
    await zoom('放大')
    satellite = 'corrupt'
    await zoom('放大')
    assert.ok(await metersPerPixel() < startScale*0.5, '地图未实际放大')
    assert.ok(broken.size > 0,'未请求新的高清图块')
    await button('重试高清影像').waitFor()
    satellite = 'ok'
    await page.evaluate(()=>window.dispatchEvent(new Event('online')))
    await button('重试高清影像').waitFor({state:'hidden'})
    await settled()
    assert.ok(recovered.size > 0,'恢复后没有重新请求损坏的图块')
    await zoom('缩小')
    await zoom('缩小')
    assert.ok(await metersPerPixel() > startScale*0.7,'地图未实际缩小')
    const pin = page.locator('.region-map .marker.selected')
    const initialX = (await pin.boundingBox()).x
    await page.mouse.move(1020,530)
    await page.mouse.down()
    await page.mouse.move(910,530,{steps:5})
    await page.mouse.up()
    await settled()
    assert.ok((await pin.boundingBox()).x < initialX-40,'拖动地图后机位没有跟随移动')
    assert.equal(await pin.locator('span').innerText(),'东灵山')
    assert.equal(await page.locator('.time-head strong').innerText(),'09:17')
    assert.equal(imagery,1,'缩放时重新下载了整份本地底图')
    assert.equal(await button('三维地形').getAttribute('aria-pressed'),'true')
    console.log('PASS 三维近景放大、坏图重连恢复、缩小和拖动，保留机位与规划时间并复用底图')
    await overview()
    await checkMask(page)
    console.log('PASS 本地底图和高程优先，断网重试恢复高清，东灵山返回全貌区外无拖影')
    await button('空间分析').click()
    await button('多边形').click()
    const filter = page.locator('.filter-head')
    assert.ok(await filter.isDisabled())
    const head = await filter.boundingBox()
    await page.mouse.click(head.x + head.width/2,head.y + head.height/2)
    assert.equal(await filter.getAttribute('aria-expanded'),'false')
    await page.mouse.click(620,380)
    await page.locator('.spatial-panel').getByText(/已选 1 点/).waitFor()
    console.log('PASS 桌面绘图点禁用筛选不穿透，再点画布只新增一个顶点')
    assert(await button('地图探查').isDisabled())
    const canvas = page.locator('.region-map canvas')
    const ext = await canvas.evaluateHandle(el=>el.getContext('webgl2').getExtension('WEBGL_lose_context'))
    await ext.evaluate(e=>e.loseContext())
    await page.locator('.map-recovery').waitFor()
    await page.waitForTimeout(150)
    await ext.evaluate(e=>e.restoreContext())
    await ext.dispose()
    await button('定位当前机位').waitFor()
    await settled()
    await page.locator('.spatial-panel').waitFor({state:'detached'})
    assert(await button('地图探查').isEnabled())
    assert.equal(await page.locator('.marker.spatial-hit').count(),0)
    await checkMask(page)
    assert.equal(await page.locator('.time-head strong').innerText(),'09:17')
    assert.equal(await page.locator('.marker.selected span').innerText(),'东灵山')
    await button('定位当前机位').click()
    await settled()
    console.log('PASS 模拟 WebGL 中断后重建裁剪与贴图，保留机位、时间与全貌视角')
    // 直接点击屏幕坐标，避免自动化框架绕开遮挡或替我们挑选一个可用位置。
    await page.goto(url+'?mode=3d',{waitUntil:'domcontentloaded'})
    await settled()
    const pins = page.locator('.region-map .marker')
    assert.equal(await pins.count(),publicCount)
    assert.deepEqual(await pins.evaluateAll(items=>items.flatMap(el=>{
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)
      return el.contains(hit) ? [] : [el.title+' 被 '+(hit?.closest('.marker')?.title || hit?.className || '视口边缘')+' 遮挡']
    })),[])
    for (const name of ['东灵山','箭扣长城','景山公园万春亭','北京古观象台']) {
      const p = await pins.filter({hasText:name}).boundingBox()
      await page.mouse.click(p.x+p.width/2,p.y+p.height/2)
      await page.locator('.detail h2').filter({hasText:name}).waitFor()
      await button('关闭机位详情').click()
      await overview()
    }
    assert.deepEqual(errors,[])
    console.log(`PASS 三维全貌 ${publicCount} 个机位中心均命中，四处密集机位实际点击无误选`)
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e);process.exitCode=1})
