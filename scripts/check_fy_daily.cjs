// node scripts/check_fy_daily.cjs http://127.0.0.1:5173/
// 隔离 Edge 仅向本机加载静态页面。全部 API（包括启动、确认更新）由路由模拟，不启动采集器。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const driver = path.join(__dirname, '..', '.tools', 'browser-test', 'node_modules', 'playwright-core')
const { chromium } = require(fs.existsSync(driver) ? driver : 'playwright-core')
const url = process.argv[2] || 'http://127.0.0.1:5173/'
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)

const day = '2026-12-23'
const now = Date.parse(day+'T00:00:00Z')
const minute = 60_000
const revision = '1234567890abcdef1234567890abcdef'
const fy = '/api/clouds/fy4b'
const scans = [30,45].map(age => {
  const t = now-age*minute
  return {t,start:t+2000,end:t+13*minute,produced:t+17*minute}
})
const grid = {width:3,height:3,bounds:[112,35,121,44]}
const frames = Array.from({length:18}, (_,i) => ({
  ...grid,run:now-360*minute,t:now+i*180*minute,total:Array(9).fill(64),
  low:Array(9).fill(30),mid:Array(9).fill(45),high:Array(9).fill(25),
}))
const fixtures = {
  '/api/health':{service:'zhuying',status:'ok'},
  '/api/zones':{type:'FeatureCollection',features:[]},
  '/api/zones':{type:'FeatureCollection',features:[]},
  '/api/spots':{type:'FeatureCollection',features:[{
    type:'Feature',geometry:{type:'Point',coordinates:[116.4,39.9]},
    properties:{id:1,name:'测试机位',region:'北京',themes:['城市'],elevation:40,bortle_level:7},
  }]},
  '/api/clouds/forecast':{source:'forecast',frames,checked:now,revision:'f',ready:18,expected:18},
  '/api/clouds/profiles':{offline:false,refreshing:false,frames:[],ready:0,expected:0},
  '/api/clouds/satellite':{source:'satellite',frames:[{...grid,t:now,ir:Array(9).fill(90)}]},
}

async function scenario(browser, lostResponse) {
  const page = await browser.newPage({viewport:{width:1440,height:860},serviceWorkers:'block'})
  page.setDefaultTimeout(20_000)
  await page.clock.install({time:now})
  const errors = [], starts = [], updates = [], polls = []
  let state = 'idle'
  let checked = now-minute
  const failure = '模拟更新回执中断'
  function catalog() {
    const busy = state === 'pending' || state === 'updating'
    const status = busy ? 'updating' : ['login','error'].includes(state) ? state : 'ok'
    const daily = {day,state,checked:busy || state === 'idle' ? 0 : checked,
      requested:state === 'idle' ? 0 : now-minute,canRequest:state === 'idle',
      nextEligible:state === 'idle' || busy ? 0 : now+5*minute,revision:state === 'idle' ? revision : 'b'.repeat(32)}
    // 后续查询失败或要求登录，仍应保留此前已成功发布的帧。
    const received = !lostResponse && !busy && state !== 'idle'
    return {source:'fy4b',status,daily,frames:received ? scans : scans.slice(1),checked:now,nextCheck:0}
  }
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('页面崩溃'))
  page.on('dialog', dialog => { errors.push('意外对话框'); return dialog.dismiss() })
  page.on('popup', popup => { errors.push('意外打开新页面'); return popup.close() })
  await page.context().route('**/*', route => {
    const req = route.request()
    if (!req.url().startsWith(url)) return route.abort()
    const {pathname} = new URL(req.url())
    const send = json => route.fulfill({json})
    if (req.method() === 'POST' && pathname === fy+'/start') {
      starts.push(req.postDataJSON())
      return send(catalog())
    }
    if (req.method() === 'POST' && pathname === fy+'/refresh') {
      updates.push(req.postDataJSON())
      state = 'pending'
      if (lostResponse) return route.fulfill({status:503,json:{detail:failure}})
      return send(catalog())
    }
    if (req.method() === 'GET') {
      if (!pathname.startsWith('/api/')) return route.continue()
      // 无剖面缓存时立体云仍能操作风云采集，不能向真实预报服务取数。
      if (pathname === '/api/clouds/profile')
        return route.fulfill({status:503,json:{detail:'本次隔离验收未提供立体云剖面'}})
      if (pathname === fy) {
        polls.push(state)
        return send(catalog())
      }
      const frame = scans.find(f => pathname === fy+'/'+f.t)
      if (frame) return send({...frame,width:168,height:160,row0:336,col0:1530,
        mask:Array(168*160).fill(0),top:Array(168*160).fill(4200)})
      if (fixtures[pathname]) return send(fixtures[pathname])
    }
    errors.push(req.method()+' '+pathname)
    return route.abort()
  })

  const button = name => page.getByRole('button',{name,exact:true})
  const daily = page.locator('.fy-daily')
  const status = hasText => daily.filter({hasText}).waitFor()
  const time = hasText => page.locator('.weather .readout strong').filter({hasText}).waitFor()
  const confirm = button('确认更新')
  await page.goto(url+'?mode=3d',{waitUntil:'domcontentloaded'})
  await button('天气云图').click()
  await time('07:15')
  await button('更新风云').click()
  await confirm.waitFor()
  assert.match(await daily.innerText(), /17\s*MB/)
  assert.match(await daily.innerText(), /额度/)
  assert.match(await daily.innerText(), /无新配对不重复下载/)
  await button('取消').click()
  await confirm.waitFor({state:'hidden'})
  assert.deepEqual(updates, [], '取消后不应提交更新')

  await button('立体云').click()
  await button('更新风云').click()
  await confirm.waitFor()
  await button('卫星云图').click()
  await confirm.waitFor({state:'hidden'})
  assert.deepEqual(updates, [], '切换图层时不能沿用或提交待确认操作')
  await time('07:15')
  await button('更新风云').click()
  await confirm.click()
  await status(lostResponse ? failure : '正在检查')
  if (lostResponse) assert.match(await daily.getByRole('alert').innerText(), /不会自动重试/)
  assert.deepEqual(updates, [{day,revision,confirm:true}])
  await time('07:15') // 等候回执时保留已核验的旧帧
  if (!lostResponse) {
    // 仅改变服务端状态，等待应用自行 GET 目录和新帧。
    state = 'updated'
    await status('更新完成')
    await time('07:30')
    assert.ok(polls.includes('updated'))
  } else {
    // 模拟服务端已接收但浏览器拿到 503，后续查询应读取结果，不能重发。
    state = 'unchanged'
  }
  await page.locator('.time-track input').press('ArrowRight')
  await page.locator('.weather .readout').filter({hasText:'预报'}).waitFor()
  // 切回卫星时页面会先显示上次结果。用新目录的检查时刻确认 GET 已完成、
  // 下一次轮询已排定，再推进模拟时钟，避免跳过尚未注册的 45 秒定时器。
  checked = now
  await button('现在').click()
  await status(lostResponse ? '08:00 暂无新配对' : '08:00 风云更新完成')
  await time(lostResponse ? '07:15' : '07:30')
  assert.ok(polls.includes(state))
  assert.equal(await button('更新风云').isDisabled(), true)
  state = 'error'
  await page.clock.fastForward(46_000)
  await status('更新失败')
  state = 'login'
  await page.clock.fastForward(15_000)
  await status('上次风云更新未完成')
  await page.locator('.weather [role="status"]').filter({hasText:/手动验证.*login-fy4b\.bat/}).waitFor()
  await time(lostResponse ? '07:15' : '07:30')
  assert.deepEqual(updates, [{day,revision,confirm:true}], '轮询、拖动时间轴或恢复连接时重复提交')
  assert.deepEqual(errors, [])
  console.log(lostResponse ? '回执 503 后只读恢复' : '正常更新并读取新帧', '启动',starts.length,'确认',updates.length,'目录',polls)
  await page.context().close()
  return starts
}

async function run() {
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({
    channel:process.env.MAP_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    headless:true,env,args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader'],
  })
  try {
    const normal = await scenario(browser, false)
    const interrupted = await scenario(browser, true)
    assert.deepEqual([normal,interrupted], [[{}],[{}]], '每次打开页面只发一次启动检查')
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
