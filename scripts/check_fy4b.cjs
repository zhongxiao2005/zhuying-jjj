// node scripts/check_fy4b.cjs http://127.0.0.1:5173/ [--volume] [--play]
// 只读本机已发布的两帧风云观测。固定隔离浏览器时钟，禁止测试触发下载或登录。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const cache = path.join(__dirname, '..', '.tools', 'weather')
const driver = path.join(__dirname, '..', '.tools', 'browser-test', 'node_modules', 'playwright-core')
const { chromium } = require(fs.existsSync(driver) ? driver : 'playwright-core')
const args = process.argv.slice(2)
const playback = args.includes('--play')
const volume = playback || args.includes('--volume')
const url = args.find(a => !a.startsWith('--')) || 'http://127.0.0.1:5173/'
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
const minute = 60000, hour = 60*minute, step = 3*hour
const label = t => new Date(t+8*hour).toISOString().slice(5,16).replace('T',' ')
const read = file => JSON.parse(fs.readFileSync(path.join(cache,file),'utf8'))

async function observations() {
  async function local(suffix = '') {
    const response = await fetch(url+'api/clouds/fy4b'+suffix, {redirect:'error',signal:AbortSignal.timeout(16000)})
    assert.equal(response.status,200,'风云本地 API '+suffix)
    return response.json()
  }
  const catalog = await local()
  assert.equal(catalog.source,'fy4b')
  const frames = catalog.frames.sort((a,b) => b.t-a.t).slice(0,2)
  assert.equal(frames.length,2,'验收需本地 API 发布至少两帧完整的风云配对')
  const images = await Promise.all(frames.map(async meta => {
    assert.ok(Number.isSafeInteger(meta.t) && meta.t % (15*minute) === 0)
    const image = await local('/'+meta.t)
    for (const key of ['t','start','end','produced']) assert.equal(image[key],meta[key])
    assert.equal(image.mask.length,168*160)
    assert.equal(image.top.length,image.mask.length)
    return image
  }))
  const [latest,prior] = frames
  const now = Math.max(latest.t+30*minute, ...frames.map(f => Math.ceil(f.produced/minute)*minute))
  assert.ok(now-latest.t <= 90*minute && now-prior.t < 24*hour && prior.t < latest.t,'两帧不在回放窗口内')
  console.log('本机风云 API',frames.map(f => label(f.t)), '测试时钟',label(now))
  return {now,latest,prior,catalog:{...catalog,frames},images}
}

function forecastData(now) {
  const forecast = [], profiles = []
  if (volume) {
    // 优先读与观测同时段的剖面。缓存已滚动时，仅平移测试响应的时次，保留起报间隔和全部格点。
    const dir = path.join(cache,'volume')
    const available = fs.readdirSync(dir).filter(f => /^profile-\d{13}-\d{13}\.json$/.test(f) &&
      fs.existsSync(path.join(cache,f.replace('profile-','forecast-'))))
    const start = Math.floor(now/step)*step
    const offsets = [0,step,2*step]
    const first = available.map(f => f.match(/\d{13}/g).map(Number))
      .filter(([run,t]) => t >= run && now-start+t-run <= 24*hour &&
        offsets.every(dt => available.includes('profile-'+run+'-'+(t+dt)+'.json')))
      .sort((a,b) => Math.abs(a[1]-start)-Math.abs(b[1]-start) || b[0]-a[0])[0]
    assert.ok(first,'--volume 需要同批连续三个时次的本地分层预报和剖面')
    const [run,t] = first
    const shift = start-t
    console.log('本机预报起报',label(run),'剖面首帧',label(t),'测试平移分钟',shift/minute)
    for (const dt of offsets) {
      const suffix = '-'+run+'-'+(t+dt)+'.json'
      const meta = {run:run+shift,t:start+dt}
      forecast.push({...read('forecast'+suffix),...meta})
      profiles.push({...read('volume/profile'+suffix),...meta})
    }
  }
  const ir = fs.readdirSync(cache).filter(f => /^satellite-0-\d{13}\.json$/.test(f)).sort().at(-1)
  const image = ir ? read(ir) : {width:3,height:3,bounds:[112,35,121,44],ir:[10,60,100,120,80,150,120,40,60]}
  const satellite = [{...image,t:Math.floor(now/hour)*hour}]
  console.log('红外回归',ir || '固定测试格网')
  return {forecast,profiles,satellite}
}

// 排除面板、标记、读数和时间轴，只比较地形中央像素，避免把 DOM 变化算成渲染成功。
async function pixels(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  const png = await page.screenshot({clip:{x:320,y:106,width:840,height:500},
    style:'.maplibregl-marker,.cloud-probe,.cloud-stem{visibility:hidden!important}'})
  return page.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes],{type:'image/png'}))
    const ctx = new OffscreenCanvas(420,250).getContext('2d')
    ctx.drawImage(bitmap,0,0,420,250)
    bitmap.close()
    return Array.from(ctx.getImageData(0,0,420,250).data)
  },png.toString('base64'))
}
function difference(a,b) {
  let count = 0
  for (let i=0;i<a.length;i+=4) {
    if (Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]) > 32) count++
  }
  return count
}

async function scenario(page, {now,latest,prior,catalog,images}) {
  const data = forecastData(now)
  const errors = [], seen = new Set()
  page.setDefaultTimeout(30000)
  if (playback) await page.addInitScript(() => {
    // 只在测试页记录实际提交给立体云着色器的不同混合权重，区分滑块变化与渲染更新。
    const gl = WebGL2RenderingContext.prototype
    const location = gl.getUniformLocation, set = gl.uniform1f
    const volumes = new WeakSet(), phases = new WeakSet()
    window.volumePhases = new Set()
    gl.getUniformLocation = function(program, name) {
      const uniform = location.call(this,program,name)
      if (name === 'massA') volumes.add(program)
      if (name === 'phase' && uniform && volumes.has(program)) phases.add(uniform)
      return uniform
    }
    gl.uniform1f = function(uniform, value) {
      if (phases.has(uniform)) window.volumePhases.add(value)
      return set.call(this,uniform,value)
    }
  })
  page.on('pageerror', e => errors.push(e.message))
  page.on('crash', () => errors.push('页面崩溃'))
  page.on('console', msg => {
    if (/WebGL: INVALID|GL_INVALID|CONTEXT_LOST|Vue warn|Uncaught|shader.*(fail|error)/i.test(msg.text()) ||
        (msg.type() === 'error' && !msg.text().includes('Failed to load resource'))) errors.push(msg.text().slice(0,300))
  })
  await page.clock.setFixedTime(now)
  await page.route('**/*', route => {
    const req = route.request()
    if (!req.url().startsWith(url) || req.method() !== 'GET') return route.abort()
    const {pathname,searchParams} = new URL(req.url())
    if (!pathname.startsWith('/api/')) return route.continue()
    const send = json => route.fulfill({json})
    if (pathname === '/api/spots') return send({features:[]}) // 用前端样例库，避免联网查询机位天气。
    if (pathname === '/api/clouds/fy4b') return send(catalog)
    const image = images.find(f => pathname === '/api/clouds/fy4b/'+f.t)
    if (image) {
      seen.add(image.t)
      return send(image)
    }
    if (pathname === '/api/clouds/profile') {
      const frame = data.profiles.find(f => f.t === Number(searchParams.get('t')) && f.run === Number(searchParams.get('run')))
      if (frame) return send({frame,status:'ready',offline:true})
    }
    const source = pathname.split('/').at(-1)
    if (['profiles','forecast','satellite'].includes(source) && pathname === '/api/clouds/'+source) {
      const frames = source === 'profiles' ? data.profiles.map(({run,t}) => ({run,t,status:'ready'})) : data[source]
      return send({source,frames,offline:true,refreshing:false,checked:now,revision:source,
        expected:frames.length,ready:frames.length,issue:false})
    }
    if (pathname.startsWith('/api/clouds/')) errors.push('未预期的云图请求 '+pathname)
    return route.abort()
  })
  const panel = page.locator('.weather')
  const button = name => panel.getByRole('button',{name,exact:true})
  const slider = page.locator('.time-track input')
  const history = panel.getByLabel('回看卫星观测')
  const readout = panel.locator('.readout')
  async function activate(name) {
    await button(name).click()
    assert.equal(await button(name).getAttribute('aria-pressed'),'true',name)
  }
  async function fy(t) {
    await readout.filter({hasText:'风云四号 B 星'}).locator('strong').filter({hasText:label(t)}).waitFor()
    assert.equal(await history.inputValue(),String(t))
    await page.mouse.move(690,340)
    const probe = page.locator('.cloud-probe')
    await probe.filter({hasText:label(t).slice(-5)+' · 风云四号 B 星'}).waitFor()
    assert.match(await probe.innerText(),/有云|晴空|无有效观测/)
    assert.doesNotMatch(await probe.innerText(),/%/)
    console.log('风云读数',label(t),await probe.locator('strong').innerText())
  }
  try {
    await page.goto(url+'?mode=3d',{waitUntil:'domcontentloaded'})
    const map = page.locator('.map-status').filter({hasText:'高程',hasNotText:'加载中'})
    await map.waitFor()
    await button('天气云图').click()
    await activate('卫星云图')
    await activate('云区')
    await fy(latest.t)
    await panel.locator('.fy-legend').filter({hasText:'可能有云'}).waitFor()
    const mask = await pixels(page)
    await activate('云顶高度')
    await fy(latest.t)
    await panel.locator('.fy-legend').filter({hasText:'低于 1 km'}).waitFor()
    const top = await pixels(page)
    await history.selectOption(String(prior.t))
    await fy(prior.t)
    assert.equal(Number(await slider.inputValue()),prior.t)
    assert.equal(seen.size,2)
    await button('回到现在').click()
    await fy(latest.t)
    assert.equal(Number(await slider.inputValue()),now)
    await activate('红外')
    await readout.filter({hasText:'红外观测'}).waitFor()
    await page.mouse.move(690,340)
    await page.locator('.cloud-probe').filter({hasText:/红外强度 \d+ \/ 255/}).waitFor()
    const ir = await pixels(page)
    const changes = {maskToTop:difference(mask,top),topToIr:difference(top,ir)}
    console.log('地图像素变化',changes)
    assert.ok(changes.maskToTop > 10,'云区与云顶高度未明显区分，请核对当前两帧是否全晴')
    assert.ok(changes.topToIr > 10,'红外图未改变地图像素')
    if (volume) {
      await activate('立体云')
      await panel.locator('.volume-progress').filter({hasText:'3/3'}).waitFor()
      const ready = panel.locator('.profile-status[data-status="ready"]')
      await ready.waitFor()
      await activate('仅预报')
      const plain = await pixels(page)
      await activate('卫星约束')
      await panel.locator('.fy-weight').filter({hasText:label(latest.t)}).waitFor()
      const delta = difference(plain,await pixels(page))
      console.log('卫星约束像素变化',delta) // 实际两种产品都晴空时允许零差异。
      await slider.evaluate((el,t) => {
        el.value = t
        el.dispatchEvent(new Event('input',{bubbles:true}))
      },now+step)
      await readout.locator('strong').filter({hasText:label(now+step)}).waitFor()
      await ready.waitFor()
      assert.ok(await button('卫星约束').isDisabled())
      assert.equal(await button('仅预报').getAttribute('aria-pressed'),'true')
      assert.equal(await panel.locator('.fy-weight').count(),0)
      await pixels(page)
      if (playback) {
        // 跨过两个三小时区间的接缝。记录真实浏览器中每次提交的分钟差，避免仅验证计时器。
        const boundary = data.profiles[1].t
        const start = Math.max(now, boundary-10*minute)
        await slider.evaluate((el,t) => {
          el.value = t
          el.dispatchEvent(new Event('input',{bubbles:true}))
        },start)
        await ready.waitFor()
        await page.getByRole('button',{name:'自动播放',exact:true}).click()
        const result = await slider.evaluate(async el => {
          const read = () => Number(el.value)
          const start = performance.now(), first = read()
          const changes = []
          window.volumePhases.clear()
          let last = first
          do {
            await new Promise(resolve => requestAnimationFrame(resolve))
            const value = read()
            if (value !== last) changes.push((value-last)/60000)
            last = value
          } while (performance.now()-start < 4000)
          return {first,last,updates:changes.length,phases:window.volumePhases.size,
            min:Math.min(...changes),max:Math.max(...changes)}
        })
        console.log('立体云 4 秒播放',result)
        assert.ok(result.updates > 5 && result.min >= 1 && result.max <= 2)
        assert.ok(result.phases > 5,'立体云混合权重未连续更新，请核对样本时段内有无云体')
        assert.ok(result.last > boundary)
        await page.getByRole('button',{name:'暂停',exact:true}).click()
        const paused = await slider.inputValue()
        await page.waitForTimeout(350)
        assert.equal(await slider.inputValue(),paused)
        await ready.waitFor()
        await page.getByRole('button',{name:'自动播放',exact:true}).click()
        await slider.evaluate((el,t) => {
          el.value = t
          el.dispatchEvent(new Event('input',{bubbles:true}))
        },now)
        await page.getByRole('button',{name:'自动播放',exact:true}).waitFor()
        await page.waitForTimeout(250)
        assert.equal(Number(await slider.inputValue()),now)
      }
    }
    assert.ok(await map.isVisible() && await page.locator('.map-recovery').isHidden())
    assert.deepEqual(errors,[])
    console.log('PASS 风云云区、云顶高度、两帧回看、红外、WebGL'+(volume ? '、立体云卫星约束切换及 +3 小时退出' : ''))
  } catch (error) {
    console.error('天气面板',await panel.innerText({timeout:1000}).catch(() => '不可用'),'页面错误',errors)
    throw error
  }
}

async function run() {
  const sample = await observations()
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({channel:process.env.MAP_TEST_BROWSER || 'chrome',env,headless:true,
    args:['--disable-background-networking','--no-proxy-server','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:860},serviceWorkers:'block'})
    await scenario(page,sample)
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
