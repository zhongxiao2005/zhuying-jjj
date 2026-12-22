// node scripts/check_field_batch.cjs http://127.0.0.1:5173/
// 使用真实机位目录和本机图片。拦截预报、第三方地图和写操作，不触发天气刷新。
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { chromium } = require(require.resolve('playwright-core', {
  paths: [__dirname, join(__dirname, '../.tools/browser-test')],
}))
const batch = require('../data/field-notes.json')
const url = process.argv[2] || 'http://127.0.0.1:5173/'
const plan = id => url + '?spot=' + id + '&at=2026-12-22T09:13&mode=2d'
const guideLinks = guide => [guide.source, ...guide.additional_sources.map(s => s.url)]
// 以首批 B1 表的作品地址独立核对，连同东灵山的指定场景参数一起验收。
const online = {
  9:'https://www.720yun.com/vr/078j55saeu2',
  1:'https://www.720yun.com/t/12vkz7p7rd9?scene_id=81275544',
  2:'https://www.720yun.com/vr/6e2jzzkOvk3',
  16:'https://www.720yun.com/vr/888jzOmukw9',
  18:'https://www.720yun.com/vr/ca9jtOhwef3',
}

async function checkOnline(scope, expected, location) {
  const links = scope.locator('a.online-panorama')
  const actual = await links.evaluateAll(nodes => nodes.map(a => ({
    url:a.getAttribute('href'), target:a.target, rel:[...a.relList],
  })))
  assert.deepEqual(actual.map(s => s.url).sort(), [...expected].sort(), location + ' 在线全景缺失、重复或串到其他机位')
  for (const [i,link] of actual.entries()) {
    assert.ok(await links.nth(i).isVisible(), location + ' 全景入口不可见')
    assert.match(await links.nth(i).innerText(), /限时试看.*广告或付费/)
    assert.equal(link.target, '_blank')
    assert.ok(link.rel.includes('noopener') && link.rel.includes('noreferrer'), link.url + ' 外链保护缺失')
  }
}

async function checkGuide(detail, id, name, apiGuide) {
  const panel = detail.locator('details.shooting-guide')
  const toggle = panel.locator('summary')
  const reviewed = panel.locator('.guide-reviewed')
  await toggle.click()
  if (id === 7) {
    assert.ok(!apiGuide, '国贸未录入首批摄影攻略')
    await panel.locator('.guide-pending').waitFor()
    assert.equal(await reviewed.count(), 0)
    await toggle.click()
    return 0
  }
  const guide = batch.find(row => row.spot_id === id)?.guide
  assert.ok(guide && apiGuide, name + ' 缺少摄影攻略')
  assert.equal(apiGuide.source, guide.source)
  assert.deepEqual(apiGuide.additional_sources, guide.additional_sources)
  await reviewed.waitFor()
  const text = await reviewed.innerText()
  assert.match(text, /景区参考/, name + ' 缺少攻略适用范围')
  for (const key of ['access','exposure','lens','checked','composition']) {
    assert.ok(guide[key] && text.includes(guide[key]), name + ' 攻略字段不符 ' + key)
  }
  const links = await reviewed.locator('a').evaluateAll(items => items.map(a => ({
    url:a.getAttribute('href'), label:a.innerText.trim(), target:a.target, rel:[...a.relList],
  })))
  assert.deepEqual(links.map(s => s.url).sort(), guideLinks(guide).sort(), name + ' 攻略来源缺失或混入其他机位')
  for (const link of links) {
    assert.equal(link.target, '_blank')
    assert.ok(link.rel.includes('noreferrer'), link.url + ' 缺少 noreferrer')
    const extra = guide.additional_sources.find(s => s.url === link.url)
    if (extra) assert.ok(link.label.includes(extra.label), link.url + ' 来源标注不匹配')
  }
  await toggle.click()
  return links.length
}

async function checkSiteReview(detail, id, name, local, review) {
  const panel = detail.locator('details.site-review')
  if (id === 7) {
    assert.ok(!review, '国贸未参与首批站位核查')
    assert.equal(await panel.count(), 0)
    return
  }
  assert.ok(local && review, name + ' 缺少站位核查资料')
  for (const key of ['status','station_note','target_note','access_note','checked','sources','terrain']) {
    assert.deepEqual(review[key] ?? null, local[key] ?? null, name + ' 站位核查接口与目录不一致 ' + key)
  }
  const toggle = panel.locator('summary')
  const summary = await toggle.innerText()
  assert.ok(summary.includes(id === 2 ? '站位有冲突' : '站位待核实'), name + ' 站位结论错误')
  assert.equal(summary.includes('可能遮挡'), id !== 16, name + ' 未按候选峰证据提示遮挡')
  await toggle.click()
  const text = await panel.innerText()
  for (const key of ['station_note','target_note','access_note']) {
    assert.ok(review[key] && text.includes(review[key]), name + ' 缺少核查说明 ' + key)
  }
  if (id === 16) {
    assert.ok(!review.terrain, '狼牙山候选峰冲突，不应给出地形数值')
    assert.doesNotMatch(text, /\d+(?:\.\d+)?\s*°|(?:净空|遮挡点)[^。\n]*\d/)
  } else {
    const t = review.terrain
    assert.ok(t?.candidate_name && text.includes(t.candidate_name), name + ' 未展示候选峰名')
    assert.ok(t.distance_m > t.obstruction_distance_m && t.obstruction_distance_m > 0 &&
      t.min_clearance_m < 0 && t.azimuth_deg >= 0 && t.azimuth_deg < 360, name + ' 地形剖面数值无效')
  }
  const urls = await panel.locator('a').evaluateAll(nodes => nodes.map(a => a.getAttribute('href')))
  assert.ok(urls.length, name + ' 缺少核查来源')
  assert.deepEqual(urls.sort(), review.sources.map(s => s.url).sort(), name + ' 核查来源不匹配')
  await toggle.click()

  // 只展开本机提示，绝不点击对外发送坐标的确认按钮。
  const nav = detail.getByRole('button', {name:'高德导航', exact:true})
  const confirm = detail.locator('.spot-actions .confirm')
  await nav.click()
  assert.ok((await confirm.innerText()).includes(review.access_note), name + ' 导航前缺少通行提醒')
  await nav.click()
  await confirm.waitFor({state:'hidden'})
}

async function localOnly(page, errors) {
  const sourceHosts = new Set(batch.flatMap(row => [
    ...(row.guide ? guideLinks(row.guide) : []),
    ...(row.site_review?.sources || []).map(s => s.url),
  ]).map(href => new URL(href).hostname))
  page.setDefaultTimeout(14000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('浏览器页面崩溃'))
  await page.routeWebSocket('**/*', socket => {
    if (socket.url().startsWith(url.replace('http:', 'ws:'))) socket.connectToServer()
    else socket.close()
  })
  page.context().on('page', () => errors.push('没有点击外链却打开了新页面'))
  await page.context().route('**/*', route => {
    const request = route.request()
    const { pathname, hostname } = new URL(request.url())
    if (request.method() !== 'GET') {
      errors.push('出现非只读请求 ' + pathname)
      return route.abort()
    }
    if (!request.url().startsWith(url)) {
      if (sourceHosts.has(hostname) || /(^|\.)(wikimedia\.org|creativecommons\.org|720yun\.com|uri\.amap\.com)$/.test(hostname)) {
        errors.push('未点击就访问了来源站点 ' + hostname)
      }
      return route.abort()
    }
    if (pathname.startsWith('/api/') && !['/api/spots', '/api/health'].includes(pathname)) {
      return route.fulfill({status:503, json:{detail:'实拍验收期间停用预报及其他查询'}})
    }
    return route.continue()
  })

}

async function check(page) {
  const { references } = await import('../frontend/src/preview/photos.js')
  const errors = []
  await localOnly(page, errors)
  const response = page.waitForResponse(url + 'api/spots')
  await page.goto(plan(9), {waitUntil:'domcontentloaded'})
  const catalog = await response
  assert.equal(catalog.status(), 200, '本机机位接口未就绪')
  const spots = (await catalog.json()).features
  const detail = page.locator('.detail')
  const gallery = page.getByRole('dialog', {name:'实景地图'})
  const article = gallery.locator('article')
  const button = (name, scope = page) => scope.getByRole('button', {name, exact:true})
  const choose = page.getByLabel('选择机位', {exact:true})
  await page.locator('.filter-head').click()

  let guideLinkCount = 0
  for (const id of [9, 1, 2, 16, 18, 7]) {
    const feature = spots.find(f => f.properties.id === id)
    assert.ok(feature, '机位接口缺少 #' + id)
    const {name, field_notes: notes} = feature.properties
    const local = batch.find(row => row.spot_id === id)
    const added = local?.photos ?? []
    const expectedOnline = online[id] ? [online[id]] : []
    assert.deepEqual(notes?.online_panorama ?? null, local?.online_panorama ?? null, name + ' 在线全景资料与目录不一致')
    assert.equal(notes?.online_panorama?.url, online[id], name + ' 在线全景未匹配首批作品')
    const expected = id === 7 ? [] : ['02', '03'].map(n => String(id).padStart(2, '0') + '_P' + n)
    assert.deepEqual(added.map(p => p.id).sort(), expected, name + ' 本地目录编号')
    assert.deepEqual((notes?.photos || []).map(p => p.id).sort(), expected, name + ' API 附件编号')
    assert.ok(!notes?.target && !notes?.panorama, name + ' 不能将未核实目标或外链当作本站位实景')
    if (added.length) {
      assert.deepEqual(feature.geometry.coordinates.slice(0,2), [notes.lng, notes.lat])
      for (const p of added) {
        assert.ok(['同景区','周边参考'].includes(p.relation), p.id)
        assert.ok(p.src.startsWith('/photos/' + p.id + '.'), p.id)
      }
    }
    const photos = [...added, {...references.get(id), src:'/photos/' + id + '.jpg'}]
    if (id !== 9) await choose.selectOption(String(id))
    await detail.getByRole('heading', {name, exact:true}).waitFor()
    await page.waitForURL(plan(id))
    assert.equal(await detail.getByRole('button',{name:/使用核实目标|摄影师视角/}).count(), 0)
    await checkSiteReview(detail, id, name, local?.site_review, notes?.site_review)
    await checkOnline(detail, expectedOnline, name + ' 详情')
    guideLinkCount += await checkGuide(detail, id, name, notes?.guide)
    const album = button(added.length ? '查看实景 · 3 张原片' : '查看实景 · 单张原片', detail)
    await album.click()
    await article.getByRole('heading', {name, exact:true}).waitFor()
    await checkOnline(gallery, expectedOnline, name + ' 相册')
    const seen = new Set()
    for (let i=0; i<photos.length; i++) {
      if (i) await button('下一张实拍', article).click()
      const image = article.locator('img')
      await image.evaluate(img => img.decode())
      const src = await image.getAttribute('src')
      const photo = photos.find(p => p.src === src)
      assert.ok(photo && !seen.has(src), name + ' 照片错位或重复 ' + src)
      seen.add(src)
      const text = await article.innerText()
      assert.ok(text.includes(photo.scope) && text.includes(photo.date), src + ' 照片说明或日期不匹配')
      if (photo.relation) assert.ok(text.includes(photo.relation), src + ' 缺少参考范围')
      assert.match(text, /仅供参考|未确认同一机位/, src + ' 未提示站位关系')
      if (id === 9 && photo.relation) {
        assert.equal(await image.evaluate(img => img.naturalWidth), 3840, src + ' 应加载平台预览版')
      }
      const links = await article.locator('a').evaluateAll(items =>
        items.map(a => [a.getAttribute('href'),a.textContent.trim()]))
      for (const [href,label] of [[photo.url,photo.author],[photo.licenseUrl,photo.license]]) {
        assert.ok(links.some(([u,t]) => u === href && t.includes(label)), src + ' 缺少署名或授权 ' + href)
      }
    }
    await button('返回地图', gallery).click()
    if (id === 9) {
      // 详情和实景地图共用当前照片。切换到新增实拍，再从顶部入口核对同一张。
      const target = added[0]
      const selected = detail.locator('.photo-picker .filename')
      for (let i=0; i<2 && await selected.getAttribute('title') !== target.title; i++) {
        await button('下一张实拍', detail).click()
      }
      assert.equal(await selected.getAttribute('title'), target.title)
      await button('放大实拍取景', detail).click()
      const view = page.locator('.viewfinder')
      await button('实拍原片', view).click()
      await view.locator('button:enabled').filter({hasText:'保存'}).waitFor()
      assert.ok((await view.innerText()).includes(target.relation))
      assert.match(await view.innerText(), /未确认同一机位/)
      assert.equal(await view.locator('a').first().getAttribute('href'), target.url)
      await button('收起实拍取景', view).click()
      await button('实景地图').click()
      assert.equal(await article.locator('img').getAttribute('src'), target.src)
      await checkOnline(gallery, expectedOnline, name + ' 顶部入口')
      await button('实景目录', gallery).click()
      await gallery.getByRole('heading', {name:'实景地图', exact:true}).waitFor()
      await checkOnline(gallery, batch.filter(row => row.online_panorama).map(row => row.online_panorama.url), '全部实景目录')
      // 在同一弹窗切到东灵山相册，地图仍选中小五台山。
      await gallery.getByRole('button',{name:/东灵山/}).click()
      await article.getByRole('heading',{name:'东灵山',exact:true}).waitFor()
      await checkOnline(gallery, [online[1]], '目录内切换东灵山')
      await button('返回地图', gallery).click()
      await checkOnline(detail, expectedOnline, name + ' 返回地图')
    }
    assert.equal(page.url(), plan(id))
    assert.deepEqual(errors, [])
    console.log('PASS', name, seen.size, '张实拍，切换、参考范围、来源、许可及原计划')
  }
  assert.equal(guideLinkCount, 12)
  console.log('PASS 首批五处景区参考攻略与 12 条来源，切换到国贸后回到待核实提示')
  console.log('PASS 五处景区外链在机位与目录间正确切换，国贸无外链，未自动访问全景页')
  console.log('PASS 四处可能遮挡、海陀山站位冲突、狼牙山保留疑点，逐一核对来源与导航前提醒')
}

// 只改新页面第一次收到的 JSON 副本。随后刷新直连真实 API，核对资料自动恢复。
async function checkMismatch(page) {
  const errors = []
  await localOnly(page, errors)
  const endpoint = url + 'api/spots'
  const xiaowutai = data => data.features.find(f => f.properties.id === 9)
  const original = batch.find(row => row.spot_id === 9)
  await page.route(endpoint, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch({maxRedirects:0})
    const json = await response.json()
    xiaowutai(json).properties.field_notes.lng += 0.01
    return route.fulfill({response,json})
  }, {times:1})

  const detail = page.locator('.detail')
  const gallery = page.getByRole('dialog', {name:'实景地图'})
  const review = detail.locator('details.site-review')
  const guide = detail.locator('details.shooting-guide')
  for (const mismatch of [true, false]) {
    const response = page.waitForResponse(endpoint)
    if (mismatch) await page.goto(plan(9), {waitUntil:'domcontentloaded'})
    else await page.reload({waitUntil:'domcontentloaded'})
    const feature = xiaowutai(await (await response).json())
    const notes = feature.properties.field_notes
    assert.deepEqual(feature.geometry.coordinates.slice(0,2), [original.lng,original.lat])
    assert.equal(notes.lng, mismatch ? original.lng + 0.01 : original.lng)
    await detail.getByRole('heading', {name:'小五台山',exact:true}).waitFor()
    const links = mismatch ? [] : [online[9]]
    await checkOnline(detail, links, '小五台山资料隔离')
    assert.equal(await review.count(), mismatch ? 0 : 1)
    await guide.locator('summary').click()
    assert.equal(await guide.locator('.guide-reviewed').count(), mismatch ? 0 : 1)
    await guide.locator(mismatch ? '.guide-pending' : '.guide-reviewed').waitFor()
    await guide.locator('summary').click()
    await detail.getByRole('button', {name:mismatch ? '查看实景 · 单张原片' : '查看实景 · 3 张原片', exact:true}).click()
    await gallery.locator('article img').evaluate(img => img.decode())
    await checkOnline(gallery, links, '小五台山相册隔离')
    assert.equal(await gallery.locator('article img').getAttribute('src'), '/photos/9.jpg')
    assert.equal(await gallery.getByRole('button', {name:'下一张实拍'}).count(), mismatch ? 0 : 1)
    if (!mismatch) {
      await gallery.getByRole('button', {name:'下一张实拍'}).click()
      await gallery.locator('article img').evaluate(img => img.decode())
      assert.equal(await gallery.locator('article img').getAttribute('src'), original.photos[0].src)
    }
    await gallery.getByRole('button', {name:'返回地图'}).click()
    assert.equal(page.url(), plan(9))
    assert.deepEqual(errors, [])
  }
  console.log('PASS 仅模拟资料经度错位，保留小五台山原图，隔离攻略、站位与外链，刷新真实接口后恢复')
}

async function checkMediaFilter(page) {
  const errors = []
  await localOnly(page, errors)
  await page.goto(plan(9), {waitUntil:'domcontentloaded'})
  await page.locator('.detail .site-review').waitFor()
  await page.locator('.filter-head').click()
  const media = page.getByLabel('实景类型', {exact:true})
  const ids = () => page.getByLabel('选择机位', {exact:true}).locator('option:enabled')
    .evaluateAll(options => options.map(o => Number(o.value)).sort((a,b) => a-b))
  await media.selectOption('has_online_panorama')
  assert.deepEqual(await ids(), [1,2,9,16,18])
  await page.locator('.region').getByRole('button',{name:'河北'}).click()
  assert.deepEqual(await ids(), [9,16])
  assert.equal(page.url(),plan(9))
  // 只在响应副本中撤回外链，机位本身的 revision 保持不变。
  await page.route(url + 'api/health', route => route.fulfill({status:503, json:{detail:'模拟掉线'}}), {times:1})
  await page.getByRole('button',{name:'添加机位',exact:true}).click()
  await page.route(url + 'api/spots', async route => {
    const response = await route.fetch({maxRedirects:0})
    const json = await response.json()
    delete json.features.find(f => f.properties.id === 9).properties.field_notes.online_panorama
    return route.fulfill({response,json})
  }, {times:1})
  await page.getByRole('button',{name:'重连机位库',exact:true}).click()
  await page.getByRole('button',{name:'添加机位',exact:true}).waitFor()
  assert.deepEqual(await ids(), [16])
  assert.equal(await page.locator('.detail').count(),0,'撤回后不能仍选中已被过滤的机位')
  assert.equal(new URL(page.url()).searchParams.get('spot'),null)
  assert.equal(new URL(page.url()).searchParams.get('at'),'2026-12-22T09:13')
  console.log('PASS 保持机位版本号，重连后撤回单条外链，同步筛选、详情和链接，保留拍摄时间')
  await media.selectOption('has_panorama')
  assert.deepEqual(await ids(), [])
  await page.locator('.region').getByRole('button',{name:'全部'}).click()
  assert.deepEqual(await ids(), [27,28,29])
  await media.selectOption('has_photo')
  assert.equal((await ids()).length, 26)
  await page.locator('.filter-body .reset').click()
  assert.equal(await media.inputValue(), '')
  assert.equal((await ids()).length, 29)
  assert.deepEqual(errors, [])
  console.log('PASS 实景类型与地区交集，站内 3 处、外站 5 处、参考照 26 处，重置恢复 29 个机位')
}

async function checkOfflineNavigation(page) {
  const errors = []
  await localOnly(page, errors)
  await page.route(url + 'api/spots', route => route.fulfill({status:503, json:{detail:'模拟离线'}}), {times:1})
  await page.goto(plan(9), {waitUntil:'domcontentloaded'})
  const detail = page.locator('.detail')
  const nav = detail.getByRole('button', {name:'高德导航', exact:true})
  const reconnect = page.getByRole('button', {name:'重连机位库', exact:true})
  await reconnect.waitFor()
  await nav.click()
  await detail.getByText(/未取得通行核查资料/).waitFor()
  await nav.click()
  await reconnect.click()
  await detail.locator('.site-review').waitFor()
  await nav.click()
  const note = await detail.locator('.confirm .access-note').innerText()
  assert.ok(note.includes(batch.find(row => row.spot_id === 9).site_review.access_note))
  assert.doesNotMatch(note, /未取得通行核查资料/)
  assert.equal(page.url(), plan(9))
  assert.deepEqual(errors, [])
  console.log('PASS 首次离线保留导航提醒，重连后恢复小五台山通行资料，未访问外部地图')
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({channel:'chrome', headless:true, env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    for (const test of [check, checkMismatch, checkOfflineNavigation, checkMediaFilter]) {
      const page = await browser.newPage({viewport:{width:1520,height:940},timezoneId:'UTC',serviceWorkers:'block'})
      try { await test(page) } finally { await page.close() }
    }
  } finally { await browser.close() }
}
run().catch(error => {console.error(error); process.exitCode = 1})
