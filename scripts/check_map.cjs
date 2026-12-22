// 仅使用本地测试站点。外网失败和恢复均由请求拦截模拟，严禁向外站发请求。
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { chromium } = require('playwright-core')
const url = process.argv[2]

// 从地图截图抽样。两处矩形在固定视角下均远离模型，第一处是曾出现山脊拖影的西侧。
async function checkMask(page) {
  const shot = await page.screenshot()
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
    return {outside:count(175,340,172,90)+count(504,76,214,36),inside:count(596,394,132,102)}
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
    let good = false, requests = 0, dem = 0, imagery = 0, first = null
    const errors = []
    const jpg = readFileSync(join(__dirname,'../frontend/public/terrain/eox-2020.bin'))
    const end = 4+jpg.readUInt32LE(0)
    const [offset,size] = JSON.parse(jpg.toString('utf8',4,end))['8/210/97']
    page.on('pageerror',e=>errors.push(e.message))
    page.on('crash',()=>errors.push('页面崩溃'))
    page.on('response',r=>{
      if (r.url().includes('terrain/tiles/') && r.status()===206) dem++
      if (r.url().includes('/terrain/eox-2020.bin') && r.ok()) imagery++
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
        if (good) return route.fulfill({contentType:'image/jpeg',headers:{'Access-Control-Allow-Origin':'*'},
          body:jpg.subarray(end+offset,end+offset+size)})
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
    await page.goto(url+'?spot=1&at=2026-12-22T09:17&mode=3d',{waitUntil:'domcontentloaded'})
    await button('重试高清影像').waitFor()
    await settled()
    assert.equal(first,'local')
    assert.ok(dem>0 && imagery===1 && requests>0)
    const before = requests
    good = true
    await button('重试高清影像').click()
    await button('重试高清影像').waitFor({state:'hidden'})
    assert.ok(requests>before)
    await button('京津冀全貌').click()
    await settled()
    await checkMask(page)
    console.log('PASS 本地底图和高程优先，断网重试恢复高清，东灵山返回全貌区外无拖影')
    const canvas = page.locator('.region-map canvas')
    const ext = await canvas.evaluateHandle(el=>el.getContext('webgl2').getExtension('WEBGL_lose_context'))
    await ext.evaluate(e=>e.loseContext())
    await page.locator('.map-recovery').waitFor()
    await page.waitForTimeout(150)
    await ext.evaluate(e=>e.restoreContext())
    await ext.dispose()
    await button('定位当前机位').waitFor()
    await settled()
    await checkMask(page)
    assert.equal(await page.locator('.time-head strong').innerText(),'09:17')
    assert.equal(await page.locator('.marker.selected span').innerText(),'东灵山')
    await button('定位当前机位').click()
    await settled()
    assert.deepEqual(errors,[])
    console.log('PASS 模拟 WebGL 中断后重建裁剪与贴图，保留机位、时间与全貌视角')
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e);process.exitCode=1})
