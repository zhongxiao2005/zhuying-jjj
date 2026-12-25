// 分别验证按需读取、预载与插值、缺帧重试。地形和 WebGL 渲染走真实路径。
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const url = process.argv[2]
const now = Date.parse('2026-12-23T00:00:00Z')
const step = 3 * 3600_000
const run = now - 2 * step
const grid = {run, width:73, height:74, bounds:[112,34.9375,121,44.0625]}
const size = grid.width * grid.height
const satellite = [{t:now,width:3,height:3,bounds:grid.bounds,ir:[100,130,150,180,140,160,115,90,135]}]

function profile(t) {
  const hpa = [1000,950,900,850,800,700,600,500,400,300,250,200]
  const heights = [90,530,960,1420,1930,2980,4210,5560,7190,9150,10400,11800]
  const density = [0,0,150,240,0,0,450,300,0,160,80,0]
  // 总云量在所有时次保持一致，只有剖面中的水凝物每三小时在东西两侧交替。
  const [x,y] = (t - now) / step % 2 === 0 ? [24,46] : [45,32]
  const field = Array.from({length:size}, (_,i) => {
    const d = Math.hypot(i % grid.width - x, Math.floor(i / grid.width) - y)
    return Math.max(0, 1 - (d / 14) ** 2)
  })
  const levels = hpa.map((p,k) => ({hpa:p, height:Array(size).fill(heights[k]),
    water:field.map(weight => Math.round(density[k] * weight))}))
  return {...grid,t,levels}
}

// 截取画布中央并隐藏 DOM 标记，避免把城市读数和悬浮提示当成云。
const clip = {x:320,y:106,width:840,height:500}
const width = 210
async function pixels(page) {
  await page.waitForFunction(() => {
    const text = document.querySelector('.map-status')?.innerText
    return text?.includes('高程') && !text.includes('加载中')
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const png = await page.screenshot({clip,style:'.maplibregl-marker,.cloud-probe,.cloud-stem{visibility:hidden!important}'})
  const rgba = await page.evaluate(async ({data,width}) => {
    const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
    const height = Math.round(bitmap.height * width / bitmap.width)
    const ctx = new OffscreenCanvas(width,height).getContext('2d')
    ctx.drawImage(bitmap,0,0,width,height)
    bitmap.close()
    // 一张采样图约 10 万个通道。按字节传输，避免 Playwright 逐个序列化数值。
    const bytes = ctx.getImageData(0,0,width,height).data
    let binary = ''
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i,i+8192))
    }
    return btoa(binary)
  },{data:png.toString('base64'),width})
  const buffer = Buffer.from(rgba,'base64')
  assert.equal(buffer.length,width * Math.round(clip.height*width/clip.width) * 4)
  return buffer
}

function difference(a,b) {
  let changed = 0, x = 0, y = 0
  for (let i = 0; i < a.length; i += 4) {
    const distance = Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2])
    if (distance < 36) continue
    changed++
    x += i / 4 % width
    y += Math.floor(i / 4 / width)
  }
  return {area:changed * 4 / a.length, center:x / Math.max(1,changed) / width, row:y / Math.max(1,changed)}
}

async function scenario(browser, preloaded, retryCase = false, middleGap = false) {
  const times = Array.from({length:retryCase ? 18 : preloaded ? 17 : 2},(_,i) => now + step*i)
  const forecast = times.map(t => ({...grid,t,total:Array(size).fill(75),low:Array(size).fill(30),
    mid:Array(size).fill(55),high:Array(size).fill(40)}))
  const page = await browser.newPage({viewport:{width:1440,height:860},serviceWorkers:'block'})
  page.setDefaultTimeout(25000)
  const errors = [], queries = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('crash', () => errors.push('页面崩溃'))
  page.on('console', msg => {
    const text = msg.text()
    if (/WebGL: INVALID|GL_INVALID|CONTEXT_LOST|Vue warn|Uncaught|shader.*(fail|error)/i.test(text) ||
        (msg.type() === 'error' && !text.includes('Failed to load resource'))) errors.push(text.slice(0,300))
  })
  // 非整点需要第 18 帧覆盖末端。让时钟走动，验证失败后的短暂退避。
  if (retryCase) await page.clock.install({time:now + 60_000})
  else await page.clock.setFixedTime(now)
  const retries = {forecast:0, profiles:0}
  let respond
  const firstRetry = new Promise(resolve => { respond = resolve })
  await page.route('**/*', async route => {
    const req = route.request()
    if (!req.url().startsWith(url) || req.method() !== 'GET') return route.abort()
    const {pathname,searchParams} = new URL(req.url())
    if (!pathname.startsWith('/api/clouds/')) return route.continue()
    const source = pathname.split('/').at(-1)
    if (source === 'fy4b') return route.fulfill({json:{source,status:'manual',frames:[]}})
    if (retryCase && Object.hasOwn(retries,source)) {
      const manual = searchParams.get('retry') === 'true'
      if (manual && ++retries[source] === 1) await firstRetry
      const missing = retries[source] < 2
      const ready = missing ? 17 : 18
      const state = {offline:false,refreshing:false,expected:18,ready,
        retry_after:manual && missing ? 1 : 0}
      if (source === 'profiles') return route.fulfill({json:{...state,
        frames:times.map((t,i) => ({run,t,status:i < ready ? 'ready' : 'unavailable'}))}})
      return route.fulfill({json:{...state,source,checked:now,issue:missing,
        revision:String(ready),frames:forecast.slice(0,ready)}})
    }
    if (source === 'profiles') {
      // 旧服务的清单不符合剖面协议，必须能退回单帧轮询。
      if (!preloaded) return route.fulfill({json:{source,frames:satellite}})
      return route.fulfill({json:{offline:false,refreshing:false,expected:17,ready:middleGap ? 16 : 17,
        frames:times.map(t => ({run,t,status:middleGap && t === now + step ? 'unavailable' : 'ready'}))}})
    }
    if (source === 'profile') {
      const t = Number(searchParams.get('t'))
      if (middleGap && t === now + step)
        return route.fulfill({json:{status:'unavailable',offline:false,reason:'测试帧缺失'}})
      const keys = [...searchParams.keys()].sort().join()
      const cached = preloaded && keys === 'cached,run,t' && searchParams.get('cached') === '1'
      const selected = keys === 'run,t' && (!preloaded || t === now)
      if (Number(searchParams.get('run')) !== run || !times.includes(t) ||
          !(cached || selected)) {
        errors.push('云层剖面请求的批次、时次或查询参数不符')
        return route.fulfill({json:{status:'unavailable',offline:false,reason:'测试帧缺失'}})
      }
      queries.push(t)
      if (!preloaded && queries.length === 1) return route.fulfill({json:{status:'loading',offline:false}})
      return route.fulfill({json:{status:'ready',offline:false,frame:profile(t)}})
    }
    const frames = source === 'forecast' ? forecast : satellite
    return route.fulfill({json:{source,frames,revision:source,checked:now,expected:frames.length,
      ready:frames.length,refreshing:false,offline:false,issue:false}})
  })
  const panel = page.locator('.weather')
  const button = name => page.getByRole('button',{name,exact:true})
  const band = name => panel.getByRole('button',{name,exact:true})
  const status = value => panel.locator('.profile-status[data-status="' + value + '"]')
  const opacity = page.getByLabel('云图不透明度')
  const slider = page.locator('.time-track input')
  async function setInput(input,value) {
    await input.evaluate((el,n) => {
      el.value = n
      el.dispatchEvent(new Event('input',{bubbles:true}))
    },value)
  }
  async function frame(label) {
    await panel.locator('.readout strong').filter({hasText:label}).waitFor()
    await status('ready').waitFor()
    await setInput(opacity,0)
    const clear = await pixels(page)
    await setInput(opacity,100)
    await status('ready').waitFor()
    const delta = difference(clear, await pixels(page))
    assert.ok(delta.area > .01, label + ' 立体云未明显改变地图像素 ' + JSON.stringify(delta))
    return {clear,...delta}
  }
  try {
    // 清单请求必须先于用户打开天气面板。
    await Promise.all([
      page.waitForRequest(req => req.method() === 'GET' && req.url().split('?')[0] === url+'api/clouds/profiles'),
      page.goto(url,{waitUntil:'domcontentloaded'})
    ])
    await page.locator('.map-status').filter({hasText:'高程',hasNotText:'加载中'}).waitFor()
    await button('天气云图').click()
    await panel.locator('.readout').filter({hasText:'红外观测'}).waitFor()
    if (!preloaded) assert.equal(queries.length,0)
    await button('立体云').click()
    if (middleGap) {
      await panel.locator('.volume-progress').filter({hasText:'16/17'}).waitFor()
      for (const [offset,label] of [[-1,'10:59'],[0,'11:00'],[1,'11:01']]) {
        await setInput(slider,now + step + offset*60_000)
        await panel.locator('.readout').filter({hasText:'缺帧过渡'}).filter({hasText:label}).waitFor()
        await panel.getByText('11:00 剖面暂缺',{exact:false}).waitFor()
        await status('ready').waitFor()
        assert.match(await panel.locator('.readout').innerText(),offset > 0 ? /读数取 14:00/ : /读数取 08:00/)
      }
      await setInput(slider,now + step)
      await frame('11:00')
      assert.deepEqual(errors,[])
      console.log('PASS 立体云中间缺一帧，整点前后画面保留、原帧读数和缺帧提示一致')
      return
    }
    if (retryCase) {
      const progress = panel.locator('.volume-progress')
      const notice = panel.locator('.cloud-retry')
      const retry = notice.locator('button')
      await progress.filter({hasText:'17/18'}).waitFor()
      await status('ready').waitFor()
      const initial = await panel.locator('.readout strong').innerText()
      await retry.click()
      try {
        await notice.filter({hasText:/正在重试|重试中/}).waitFor()
        assert.ok(await retry.isDisabled())
        assert.ok(await status('ready').isVisible(),'重试期间当前缓存帧不应消失')
      } finally { respond() }
      await notice.filter({hasText:/1\s*(秒|s)/}).waitFor()
      assert.ok(await retry.isDisabled())
      await retry.click() // Playwright 等待倒计时结束且按钮重新可用。
      await progress.filter({hasText:'18/18'}).waitFor()
      assert.deepEqual(retries,{forecast:2,profiles:2},'每次手动重试都应刷新普通预报与立体云清单')
      assert.deepEqual([...queries].sort((a,b) => a-b),times,'只应补读缺失的末帧')
      assert.equal(await panel.locator('.readout strong').innerText(),initial)
      assert.ok(await status('ready').isVisible())
      assert.deepEqual(errors,[])
      console.log('PASS 立体云 17/18 缺帧、重试反馈、冷却倒计时、保留当前云图并补齐 18/18')
      return
    }
    if (preloaded) {
      await panel.locator('.volume-progress').filter({hasText:'17/17'}).waitFor()
      await status('ready').waitFor()
      assert.deepEqual([...queries].sort((a,b) => a-b),times,'浏览器应完整读取各缓存帧一次')
      const loaded = [...queries]
      const readout = panel.locator('.readout')
      async function seek(t) {
        await setInput(slider,t)
        const label = new Date(t + 8*3600_000).toISOString().slice(5,16).replace('T',' ')
        const kind = (t-now) % step ? '立体云插值' : '立体云预报'
        await readout.filter({hasText:kind}).locator('strong').filter({hasText:label}).waitFor()
        await status('ready').waitFor()
        assert.equal(Number(await slider.inputValue()),t)
      }
      await seek(now)
      await setInput(opacity,0)
      const clear = await pixels(page)
      await setInput(opacity,100)
      const west = await pixels(page)
      // 监视整个拖动过程，防止轮询或重建图层短暂清空读数后又恢复。
      const watch = await panel.evaluateHandle(el => {
        const gaps = []
        const observer = new MutationObserver(() => {
          if (!el.querySelector('.readout') || !el.querySelector('.profile-status[data-status="ready"]'))
            gaps.push(el.innerText.slice(0,150))
        })
        observer.observe(el,{subtree:true,childList:true,attributes:true,attributeFilter:['data-status']})
        return {observer,gaps}
      })
      async function at(t) {
        await seek(t)
        const image = await pixels(page)
        assert.ok(difference(clear,image).area > .01,'命中时间轴缓存时云图空白 ' + t)
        return image
      }
      const half = now + step/2
      const before = await at(half - 60_000)
      const mid = await at(half)
      const after = await at(half + 60_000)
      const east = await at(now + step)
      const westAgain = await at(now + 2*step)
      const centers = [west,mid,east,westAgain].map(image => difference(clear,image).center)
      const [a,m,b,c] = centers
      assert.ok(b-a > .1 && b-c > .1 && a+.02 < m && m < b-.02,
        '前两帧之间应出现中间云区，下一时次应再次西移 ' + JSON.stringify(centers))
      const span = difference(west,east).area
      const jump = difference(before,after).area
      assert.ok(jump < span * .5,'跨过半程时发生整帧跳变 ' + JSON.stringify({jump,span}))
      // 越过原来仅保留三帧的范围，覆盖 48 小时末端和全部实帧的反向回看。
      await at(times.at(-1))
      for (const t of [...times].reverse()) await seek(t)
      await at(now)
      const gaps = await watch.evaluate(({observer,gaps}) => { observer.disconnect(); return gaps })
      await watch.dispose()
      assert.deepEqual(gaps,[],'就绪后切换时间轴不应退回加载或缺失状态')
      assert.deepEqual(queries,loaded,'17 帧到齐后拖动不应再请求单帧')
      assert.ok(await page.locator('.map-recovery').isHidden())
      assert.deepEqual(errors,[])
      console.log('PASS 17 帧预载、48 小时往返、半程连续插值、无额外单帧读取',
        '云区质心',centers.map(x=>x.toFixed(3)),'半程变化',jump.toFixed(3),'整帧变化',span.toFixed(3))
      return
    }
    await status('loading').waitFor()
    const west = await frame('08:00')
    assert.deepEqual(queries,[now,now])
    // 高低层水平分布相同，斜视时应有视差。以无云画布为基准比较像素质心。
    await band('低层').click()
    const low = difference(west.clear,await pixels(page))
    await band('高层').click()
    const high = difference(west.clear,await pixels(page))
    assert.ok(low.area > .01 && high.area > .01 && low.row - high.row > 5,
      '高低层未形成独立高度 ' + JSON.stringify({low,high}))
    console.log('PASS 同一时次高低层视差', ((low.row-high.row)*clip.width/width).toFixed(1), 'px')
    await band('中层').click()
    assert.equal(await band('中层').getAttribute('aria-pressed'),'true')
    await status('ready').filter({hasText:'4210–5560 米'}).waitFor()
    await button('二维地图').click()
    await page.waitForTimeout(380) // 等待 340 ms 的视角切换动画结束。
    await page.locator('.map-status').filter({hasText:'普通地图',hasNotText:'加载中'}).waitFor()
    assert.ok(await button('立体云').isHidden())
    assert.equal(await button('分层预报').getAttribute('aria-pressed'),'true')
    await button('三维地形').click()
    await status('ready').waitFor()
    assert.equal(await button('立体云').getAttribute('aria-pressed'),'true')
    assert.equal(await band('中层').getAttribute('aria-pressed'),'true')
    await band('全部').click()
    await setInput(slider,now + step)
    const east = await frame('11:00')
    assert.deepEqual(queries,[now,now,now + step])
    assert.ok(east.center - west.center > .1, '第二帧的云水分布没有向东移动')
    await button('关闭天气图层').click()
    await panel.locator('.readout').waitFor({state:'hidden'})
    const residual = difference(east.clear, await pixels(page))
    assert.ok(residual.area < east.area * .1, '关闭之后画布残留云层 ' + residual.area)
    assert.ok(await page.locator('.map-recovery').isHidden())
    assert.deepEqual(errors,[])
    console.log('PASS 立体云加载、透明度、二维切换与三维恢复、换帧东移和关闭',
      '改变像素占比',west.area.toFixed(3),east.area.toFixed(3),'关闭残留',residual.area.toFixed(3))
  } catch (error) {
    console.error('立体云检查',queries,errors,await panel.innerText({timeout:1500}).catch(()=>null))
    throw error
  } finally {
    await page.close()
  }
}
async function runChecks() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({channel:process.env.MAP_TEST_BROWSER || 'chrome', headless:true, env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    await scenario(browser,false)
    await scenario(browser,true)
    await scenario(browser,true,true)
    await scenario(browser,true,false,true)
  } finally {
    await browser.close()
  }
}
runChecks().catch(error => { console.error(error); process.exitCode = 1 })
