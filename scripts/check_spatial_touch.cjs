// check_browser.py 提供临时库和本机服务。用真实触摸事件验收，不写机位或访问外站。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const catalog = require('../data/spots.json')
const publicCount = catalog.length
const meanElevation = (catalog.reduce((sum, spot) => sum + spot.elevation, 0) / publicCount).toFixed(2)
const url = process.argv[2]
const button = (root,name) => root.getByRole('button',{name,exact:true})

async function checkControls(page,selector) {
  const covered = await page.locator(selector).evaluateAll(items => items.flatMap(el => {
    if (el.disabled || !el.getClientRects().length) return []
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)
    return el.contains(hit) ? [] : [(el.ariaLabel || el.innerText) + ' 被 ' + (hit?.className || '视口边缘') + ' 遮挡']
  }))
  assert.deepEqual(covered,[])
}

async function checkWidth(panel) {
  const size = await panel.evaluate(el => {
    const {left,right} = el.getBoundingClientRect()
    return {left,right,viewport:innerWidth,width:el.clientWidth,content:el.scrollWidth}
  })
  assert.ok(size.left>=0 && size.right<=size.viewport && size.content<=size.width, JSON.stringify(size))
}

async function swipePanel(page,panel) {
  const box = await panel.boundingBox()
  const cdp = await page.context().newCDPSession(page)
  const point = step => ({x:Math.round(box.x+box.width/2),y:Math.round(box.y+box.height*(0.84-0.06*step))})
  const send = (type,...touchPoints) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints})
  try {
    await send('touchStart',point(0))
    for (let i=1; i<=10; i++) {
      await send('touchMove',point(i))
      await page.waitForTimeout(18)
    }
    await send('touchEnd')
    await page.waitForFunction(() => document.querySelector('.spatial-panel').scrollTop>40)
    // 等到触摸惯性滚动停稳。滚动途中第一次轻触只会停下滚动。
    await panel.evaluate(el => new Promise(resolve => {
      let timer
      const done = () => { el.removeEventListener('scroll', settle); resolve() }
      function settle() { clearTimeout(timer); timer = setTimeout(done,150) }
      el.addEventListener('scroll',settle)
      settle()
    }))
  } finally {
    await cdp.detach()
  }
}

async function scenario(page,width,height) {
  const size = width+'×'+height
  await page.setViewportSize({width,height})
  await page.goto(url+'?spot=7&at=2026-12-22T08:04&mode=2d',{waitUntil:'domcontentloaded'})
  // 带机位的深链接会直接显示预报来源，核对目录计数和机位详情。
  await page.locator('.filter-head').filter({hasText:`${publicCount} / ${publicCount}`}).waitFor()
  await page.locator('.detail h2').filter({hasText:'国贸'}).waitFor()
  await button(page,'空间分析').waitFor()
  assert.deepEqual(await page.evaluate(() => [innerWidth,innerHeight,matchMedia('(pointer:coarse)').matches]),
    [width,height,true])
  const range = page.locator('.timeline input[type=range]')
  const time = await range.inputValue()
  const panel = page.locator('.spatial-panel')
  const controls = '.map-tools button,.mode-switch button'
  await checkControls(page,controls)
  await button(page,'空间分析').tap()
  await panel.waitFor()
  await range.waitFor({state:'hidden'})
  await checkWidth(panel)
  await checkControls(page,controls+',.tool-head button,.spatial-panel nav button')

  // 在顶栏与浮动地图工具之间取两点。绘制模式应让点位标签和探查让出点击。
  const top = await page.locator('.mode-switch').boundingBox()
  const bottom = await page.locator('.map-tools').boundingBox()
  const y = Math.round((top.y+top.height+bottom.y)/2)
  const tapMap = async (x,y) => {
    assert.equal(await page.evaluate(([x,y])=>document.elementFromPoint(x,y)?.tagName,[x,y]),'CANVAS')
    await page.touchscreen.tap(x,y)
  }
  await button(panel,'多边形').tap()
  await page.locator('.region-map.drawing').waitFor()
  assert.ok(await button(page,'地图探查').isDisabled())
  await tapMap(Math.round(width*0.32),y)
  await panel.getByText(/已选 1 点/).waitFor()
  await tapMap(Math.round(width*0.69),y+24)
  await panel.getByText(/已选 2 点/).waitFor()
  await button(panel,'撤销').tap()
  await panel.getByText(/已选 1 点/).waitFor()
  await button(panel,'取消').tap()
  await page.locator('.region-map.drawing').waitFor({state:'hidden'})
  assert.ok(await button(page,'地图探查').isEnabled())
  assert.equal(new URL(page.url()).searchParams.get('spot'),'7')
  console.log('PASS',size,'触屏打开工具箱、双点拾取、撤销和取消，未误触探查或替换机位')

  await button(panel,'周边').tap()
  await button(panel,'地图选中心').tap()
  await tapMap(Math.round(width/2),y)
  await panel.getByText('球面估算',{exact:true}).waitFor()
  await panel.getByText(/地图中心.*20 公里/).waitFor()
  const result = await panel.locator('[aria-live=polite] b').innerText()
  assert.match(result,/命中 [1-9]\d* 个机位/)
  for (const mode of ['三维地形','二维地图']) {
    await button(page,mode).tap()
    assert.equal(await button(page,mode).getAttribute('aria-pressed'),'true')
    assert.equal(await panel.locator('[aria-live=polite] b').innerText(),result)
    await checkWidth(panel)
  }
  await button(panel,'全部可见').tap()
  await panel.getByText(`命中 ${publicCount} 个机位`,{exact:true}).waitFor()
  await panel.getByText(meanElevation,{exact:true}).waitFor()
  await panel.getByText(`去重覆盖 ${publicCount} / ${publicCount}`,{exact:true}).waitFor()
  assert.deepEqual(await panel.locator('.metrics').filter({hasText:'在线全景'}).locator('b').allTextContents(),
    ['26','3','28'], '参考照、本地全景、在线全景各按机位统计')
  await checkWidth(panel)
  assert.ok(await panel.evaluate(el=>el.scrollHeight>el.clientHeight))
  await swipePanel(page,panel)
  await checkControls(page,'.tool-head button')
  await button(panel,'关闭工具箱').tap()
  await panel.waitFor({state:'hidden'})
  assert.equal(await page.locator('.marker.spatial-hit').count(),0)
  console.log('PASS',size,`触屏自选周边中心、二维三维切换、${publicCount} 点统计、滑动与顶部关闭键`)

  await range.waitFor()
  assert.equal(await range.inputValue(),time)
  await button(page,'关闭机位详情').tap()
  await checkControls(page,controls+',.timeline input,.timeline button')
  await range.tap()
  assert.notEqual(await range.inputValue(),time)
  await button(page,'定位当前机位').tap()
  await page.waitForFunction(() => {
    const r = document.querySelector('.region-map .marker.selected')?.getBoundingClientRect()
    return r && Math.abs(r.x+r.width/2-innerWidth/2)<8 && Math.abs(r.y+r.height/2-innerHeight/2)<8
  })
  await button(page,'地图探查').tap()
  await page.locator('.inspect-tip').waitFor()
  await tapMap(width/2+45,height/2+15)
  await page.locator('.detail h2').filter({hasText:'临时取景点'}).waitFor()
  await page.locator('.inspect-tip').waitFor({state:'hidden'})
  assert.equal(await button(page,'空间分析').getAttribute('aria-pressed'),'false')
  console.log('PASS',size,'关闭后保留计划时刻，时间轴可操作，地图探查恢复')
}

async function run() {
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  const browser = await chromium.launch({channel:'chrome',headless:true,
    args:['--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({isMobile:true,hasTouch:true,timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
    page.setDefaultTimeout(14000)
    const errors = []
    page.on('pageerror',e=>errors.push(e.message))
    page.on('response',r=>{
      if (r.url().startsWith(url+'api/') && !r.ok()) errors.push(r.status()+' '+new URL(r.url()).pathname)
    })
    await page.route('**/*', route => {
      const req = route.request()
      if (!/^https?:/.test(req.url())) return route.continue()
      if (!req.url().startsWith(url)) return route.abort()
      if (req.method() === 'POST' && req.url() === url + 'api/clouds/fy4b/start')
        return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
      if (['GET','HEAD'].includes(req.method()) || (req.method()==='POST' && req.url()===url+'api/spots/preview' &&
          req.postDataJSON().online===false)) return route.continue()
      errors.push('拒绝未预期请求 '+req.method()+' '+new URL(req.url()).pathname)
      return route.abort()
    })
    for (const [width,height] of [[390,844],[320,640]]) {
      try {
        await scenario(page,width,height)
        assert.deepEqual(errors,[])
      } catch (error) {
        console.error('触屏空间分析异常',width,height,errors,(await page.locator('body').innerText()).slice(0,800))
        throw error
      }
    }
  } finally {
    await browser.close()
  }
}
run().catch(error=>{console.error(error);process.exitCode=1})
