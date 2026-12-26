// 隔离验收 python scripts/check_browser.py --only field_batch
// 本机只读核对 node scripts/check_field_batch.cjs http://127.0.0.1:5173/
// 使用真实机位目录和本机图片。拦截预报、第三方地图和写操作，不触发天气刷新。
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { chromium } = require(require.resolve('playwright-core', {
  paths: [__dirname, join(__dirname, '../.tools/browser-test')],
}))
const batch = require('../data/field-notes.json')
const url = process.argv[2] || 'http://127.0.0.1:5173/'
const plan = id => url + '?spot=' + id + '&at=2026-12-22T09:13&mode=2d'
const guideLinks = guide => [guide.source, ...(guide.additional_sources ?? []).map(s => s.url)]
// 从组员索引独立读取作品地址，用编号核对接口和渲染，避免目录与接口同时串位仍通过。
const index = readFileSync(join(__dirname, '../docs/panorama-index.md'), 'utf8')
const online = Object.fromEntries([...index.matchAll(/^\|(\d+)\|[^|]+\|[^|]+\|\[[^\]]+\]\((https:\/\/[^)]+)\)\|/gm)]
  .map(([,id,href]) => [id,href]))
const photoIds = [1,3,4,5,6,7]
const onlineIds = [...photoIds]
const mappedSites = require('../data/spot-sources.json')
assert.deepEqual(mappedSites.map(s => s.spot_id),Array.from({length:21}, (_,i) => i + 32))
assert.deepEqual(Object.keys(online).map(Number), onlineIds)
assert.equal(new Set(Object.values(online)).size, onlineIds.length)
assert.equal(online[5],'https://www.720yun.com/vr/e45jz7yyen2')
assert.equal(online[6],'https://f683ew1y5.wasee.com/wt/f683ew1y5')
const firstBatch = {1:'https://www.skypixel.com/photo360s/11121edd-22e8-4ac0-9152-9b6ebf2d1916'}
for (const [id,href] of Object.entries(firstBatch)) assert.equal(online[id], href)
const records = new Map(batch.map(row => [row.spot_id, row]))
assert.deepEqual([...records.keys()].sort((a,b)=>a-b),onlineIds)
const names = new Map(require('../data/spots.json').map(s => [s.id,s.name]))
const sceneryGuides = new Set([6])
const inline = href => new URL(href).hostname !== 'www.skypixel.com'

async function checkOnline(scope, expected, location, directory = false) {
  const links = scope.locator('a.online-panorama')
  const actual = await links.evaluateAll(nodes => nodes.map(a => ({
    url:a.getAttribute('href'), target:a.target, rel:[...a.relList], text:a.innerText,
  })))
  assert.deepEqual(actual.map(s => s.url).sort(), [...expected].sort(), location + ' 在线全景缺失、重复或串到其他机位')
  if (directory) {
    const group = scope.locator('section:has(a.online-panorama)')
    assert.match(await group.innerText(), /站内看.*新标签页/, location + ' 缺少打开方式说明')
  }
  for (const [i,link] of actual.entries()) {
    assert.ok(await links.nth(i).isVisible(), location + ' 全景入口不可见')
    const id = onlineIds.find(n => online[n] === link.url)
    const item = records.get(id).online_panorama
    assert.ok(link.text.includes(inline(link.url) ? '站内看' : '新标签页'))
    assert.doesNotMatch(link.text, /限时试看|广告或付费/)
    assert.match(link.text, /未确认同一机位/)
    for (const value of [item.title, item.author, ...(directory ? [names.get(id)] : [item.relation, item.note, item.checked])]) {
      assert.ok(value && link.text.includes(value), location + ' 外链缺少 ' + value)
    }
    assert.equal(link.target, '_blank')
    assert.ok(link.rel.includes('noopener') && link.rel.includes('noreferrer'), link.url + ' 外链保护缺失')
  }
}

async function checkGuide(detail, id, name, apiGuide) {
  const panel = detail.locator('details.shooting-guide')
  const toggle = panel.locator('summary')
  const reviewed = panel.locator('.guide-reviewed')
  await toggle.click()
  const guide = records.get(id)?.guide
  assert.equal(!!guide, !!firstBatch[id] || sceneryGuides.has(id), name + ' 攻略收录范围不符')
  if (!guide) {
    assert.ok(!apiGuide, name + ' 误用了其他机位的摄影攻略')
    await panel.locator('.guide-pending').waitFor()
    assert.equal(await reviewed.count(), 0)
    await toggle.click()
    return 0
  }
  assert.ok(apiGuide, name + ' 缺少摄影攻略')
  assert.equal(apiGuide.source, guide.source)
  assert.deepEqual(apiGuide.additional_sources, guide.additional_sources ?? [])
  await reviewed.waitFor()
  const text = await reviewed.innerText()
  assert.match(text, /摄影攻略 · 景区参考/, name + ' 缺少攻略适用范围')
  if (sceneryGuides.has(id)) {
    assert.equal(guide.access, null)
    assert.equal(guide.difficulty, '未知')
    assert.equal(apiGuide.access, null)
    assert.equal(apiGuide.difficulty, '未知')
    assert.match(await toggle.innerText(), /取景参考/)
    assert.match(text, /开放时间和现场通行条件待核实/, name + ' 不能将景观参考当作开放证明')
  } else {
    assert.match(await toggle.innerText(), /开放限制/)
    assert.ok(guide.access && text.includes(guide.access), name + ' 缺少路线与开放限制')
  }
  for (const key of ['exposure','lens','checked','composition']) {
    assert.ok(guide[key] && text.includes(guide[key]), name + ' 攻略字段不符 ' + key)
  }
  const links = await reviewed.locator('a').evaluateAll(items => items.map(a => ({
    url:a.getAttribute('href'), label:a.innerText.trim(), target:a.target, rel:[...a.relList],
  })))
  assert.deepEqual(links.map(s => s.url).sort(), guideLinks(guide).sort(), name + ' 攻略来源缺失或混入其他机位')
  for (const link of links) {
    assert.equal(link.target, '_blank')
    assert.ok(link.rel.includes('noreferrer'), link.url + ' 缺少 noreferrer')
    const extra = guide.additional_sources?.find(s => s.url === link.url)
    if (extra) assert.ok(link.label.includes(extra.label), link.url + ' 来源标注不匹配')
  }
  await toggle.click()
  return links.length
}

async function checkSiteReview(detail, id, name, local, review) {
  const panel = detail.locator('details.site-review')
  if (!firstBatch[id]) {
    assert.ok(!review, name + ' 未参与首批站位核查')
    assert.equal(await panel.count(), 0)
    return
  }
  assert.ok(local && review, name + ' 缺少站位核查资料')
  for (const key of ['status','station_note','target_note','access_note','checked','sources','terrain']) {
    assert.deepEqual(review[key] ?? null, local[key] ?? null, name + ' 站位核查接口与目录不一致 ' + key)
  }
  const toggle = panel.locator('summary')
  const summary = await toggle.innerText()
  assert.ok(summary.includes('站位待核实'), name + ' 站位结论错误')
  assert.equal(summary.includes('可能遮挡'), !!local.terrain, name + ' 未按候选峰证据提示遮挡')
  await toggle.click()
  const text = await panel.innerText()
  for (const key of ['station_note','target_note','access_note']) {
    assert.ok(review[key] && text.includes(review[key]), name + ' 缺少核查说明 ' + key)
  }
  const t = review.terrain
  assert.ok(t?.candidate_name && text.includes(t.candidate_name), name + ' 未展示候选峰名')
  assert.ok(t.distance_m > t.obstruction_distance_m && t.obstruction_distance_m > 0 &&
    t.min_clearance_m < 0 && t.azimuth_deg >= 0 && t.azimuth_deg < 360, name + ' 地形剖面数值无效')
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
    ...(row.online_panorama ? [row.online_panorama.url] : []),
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
  let permitted = null
  page.context().on('page', () => {
    if (!permitted) errors.push('没有点击外链却打开了新页面')
  })
  await page.context().route('**/*', route => {
    const request = route.request()
    const { pathname, hostname } = new URL(request.url())
    if (request.method() === 'POST' && request.url() === url + 'api/clouds/fy4b/start')
      return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
    if (request.method() !== 'GET') {
      errors.push('出现非只读请求 ' + pathname)
      return route.abort()
    }
    if (!request.url().startsWith(url)) {
      if (request.url() === permitted && request.isNavigationRequest()) {
        if (request.headers().referer) errors.push('外链发送了本机规划地址')
        return route.fulfill({contentType:'text/html', body:'<meta charset="utf-8"><title>隔离全景跳转</title><main>隔离全景</main>'})
      }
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

  // 每个在线入口只收到本机隔离响应。逐一测试站内弹窗和原站跳转，不向第三方发送计划。
  return async (scope, href) => {
    permitted = href
    try {
      const entry = scope.locator('a.online-panorama[href="' + href + '"]')
      if (inline(href)) {
        await entry.click()
        const viewer = page.locator('dialog.online-viewer')
        const frame = viewer.locator('iframe')
        await frame.waitFor()
        assert.equal(await frame.getAttribute('src'), href)
        assert.equal(await frame.getAttribute('referrerpolicy'), 'no-referrer')
        assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts allow-same-origin')
        assert.equal(await viewer.locator('a').getAttribute('href'), href)
        const loaded = () => frame.contentFrame().getByText('隔离全景', {exact:true}).waitFor()
        await loaded()
        if (href === online[5]) {
          const original = await frame.elementHandle()
          await viewer.getByLabel('重新加载全景').click()
          await loaded()
          assert.ok(!await original.evaluate(el => el.isConnected))
          await page.keyboard.press('Escape')
        } else await viewer.getByLabel('关闭在线全景').click()
        await viewer.waitFor({state:'detached'})
        await entry.waitFor()
        assert.equal(page.frames().length, 1)
        return
      }
      const [popup] = await Promise.all([
        page.context().waitForEvent('page', {timeout:14000}),
        entry.click(),
      ])
      try {
        await popup.waitForLoadState('domcontentloaded')
        assert.equal(popup.url(), href)
        assert.equal(await popup.title(), '隔离全景跳转')
        assert.ok(await popup.evaluate(() => !document.referrer && !window.opener))
      } finally {
        await popup.close()
      }
    } finally {
      permitted = null
    }
  }
}

async function check(page) {
  const { references } = await import('../frontend/src/preview/photos.js')
  const errors = []
  const checkPopup = await localOnly(page, errors)
  const response = page.waitForResponse(url + 'api/spots')
  await page.goto(plan(1), {waitUntil:'domcontentloaded'})
  const catalog = await response
  assert.equal(catalog.status(), 200, '本机机位接口未就绪')
  const spots = (await catalog.json()).features
  const detail = page.locator('.detail')
  const gallery = page.getByRole('dialog', {name:'实景地图'})
  const article = gallery.locator('article')
  const button = (name, scope = page) => scope.getByRole('button', {name, exact:true})
  const choose = page.getByLabel('选择机位', {exact:true})
  await page.locator('.filter-head').click()

  for (const id of [27,28,29]) {
    const feature = spots.find(f => f.properties.id === id)
    assert.ok(feature && !feature.properties.field_notes?.online_panorama, '#' + id + ' 站内全景不应混入外链')
  }
  assert.ok(!records.get(7)?.guide, '国贸未录入摄影攻略')
  let firstGuideLinks = 0, extraGuideLinks = 0
  for (const id of photoIds) {
    const feature = spots.find(f => f.properties.id === id)
    assert.ok(feature, '机位接口缺少 #' + id)
    const {name, field_notes: notes} = feature.properties
    const local = records.get(id)
    assert.equal(name, names.get(id))
    const added = local?.photos ?? []
    const expectedOnline = [online[id]]
    assert.deepEqual(notes?.online_panorama ?? null, local?.online_panorama ?? null, name + ' 在线全景资料与目录不一致')
    assert.equal(notes?.online_panorama?.url, online[id], name + ' 在线全景未匹配索引作品')
    assert.equal(notes.spot_id,id)
    assert.deepEqual(feature.geometry.coordinates.slice(0,2), [notes.lng, notes.lat])
    const expected = firstBatch[id] ? ['02', '03'].map(n => String(id).padStart(2, '0') + '_P' + n) : []
    assert.deepEqual(added.map(p => p.id).sort(), expected, name + ' 本地目录编号')
    assert.deepEqual((notes?.photos || []).map(p => p.id).sort(), expected, name + ' API 附件编号')
    assert.ok(!notes?.target && !notes?.panorama, name + ' 不能将未核实目标或外链当作本站位实景')
    if (added.length) {
      for (const p of added) {
        assert.ok(['同景区','周边参考'].includes(p.relation), p.id)
        assert.ok(p.src.startsWith('/photos/' + p.id + '.'), p.id)
      }
    }
    const photos = [...added, {...references.get(id), src:'/photos/' + id + '.jpg'}]
    if (id !== 1) await choose.selectOption(String(id))
    await detail.getByRole('heading', {name, exact:true}).waitFor()
    await page.waitForURL(plan(id))
    assert.equal(await detail.getByRole('button',{name:/使用核实目标|摄影师视角/}).count(), 0)
    await checkSiteReview(detail, id, name, local?.site_review, notes?.site_review)
    await checkOnline(detail, expectedOnline, name + ' 详情')
    const sourceCount = await checkGuide(detail, id, name, notes?.guide)
    if (firstBatch[id]) firstGuideLinks += sourceCount
    else extraGuideLinks += sourceCount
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
      assert.match(await article.locator('img + p').innerText(), /仅供参考|未确认同一机位|拍摄点待核对/, src + ' 未提示站位关系')
      if (id === 1 && photo.relation) {
        assert.equal(await image.evaluate(img => img.naturalWidth), 1920, src + ' 应加载东灵山原片')
      }
      const links = await article.locator('a').evaluateAll(items =>
        items.map(a => [a.getAttribute('href'),a.textContent.trim()]))
      for (const [href,label] of [[photo.url,photo.author],[photo.licenseUrl,photo.license]]) {
        assert.ok(links.some(([u,t]) => u === href && t.includes(label)), src + ' 缺少署名或授权 ' + href)
      }
    }
    await button('返回地图', gallery).click()
    if (id === 1) {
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
      await checkOnline(gallery, Object.values(online), '全部实景目录', true)
      for (const n of onlineIds) await checkPopup(gallery, online[n])
      assert.equal(page.url(),plan(1))
      // 在同一弹窗切到百花山相册，地图仍选中东灵山。
      await gallery.getByRole('button',{name:/百花山/}).click()
      await article.getByRole('heading',{name:'百花山',exact:true}).waitFor()
      await checkOnline(gallery, [online[3]], '目录内切换百花山')
      await button('返回地图', gallery).click()
      await checkOnline(detail, expectedOnline, name + ' 返回地图')
    }
    assert.equal(page.url(), plan(id))
    assert.deepEqual(errors, [])
    console.log('PASS', name, seen.size, '张实拍，切换、参考范围、来源、许可及原计划')
  }
  assert.equal(firstGuideLinks, 2)
  assert.equal(extraGuideLinks, 1)
  console.log('PASS 东灵山、万春亭攻略共 3 条来源，国贸保留待核实提示')
  console.log('PASS 6 个在线入口与对应相册，站内重试、Esc、原站跳转均通过，未访问外站')
  console.log('PASS 东灵山地形遮挡提示、通行资料来源与导航前提醒')
}

// 只改新页面第一次收到的 JSON 副本。随后刷新直连真实 API，核对资料自动恢复。
async function checkMismatch(page) {
  const errors = []
  await localOnly(page, errors)
  const endpoint = url + 'api/spots'
  const dongling = data => data.features.find(f => f.properties.id === 1)
  const original = batch.find(row => row.spot_id === 1)
  await page.route(endpoint, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch({maxRedirects:0})
    const json = await response.json()
    dongling(json).properties.field_notes.lng += 0.01
    // 刻意保留国贸的原编号、坐标和外链，仅改为自建标记，不能复用审核资料。
    json.features.find(f => f.properties.id === 7).properties.is_custom = true
    return route.fulfill({response,json})
  }, {times:1})

  const detail = page.locator('.detail')
  const gallery = page.getByRole('dialog', {name:'实景地图'})
  const review = detail.locator('details.site-review')
  const guide = detail.locator('details.shooting-guide')
  for (const mismatch of [true, false]) {
    const response = page.waitForResponse(endpoint)
    if (mismatch) await page.goto(plan(1), {waitUntil:'domcontentloaded'})
    else await page.reload({waitUntil:'domcontentloaded'})
    const feature = dongling(await (await response).json())
    const notes = feature.properties.field_notes
    assert.deepEqual(feature.geometry.coordinates.slice(0,2), [original.lng,original.lat])
    assert.equal(notes.lng, mismatch ? original.lng + 0.01 : original.lng)
    await detail.getByRole('heading', {name:'东灵山',exact:true}).waitFor()
    const links = mismatch ? [] : [online[1]]
    await checkOnline(detail, links, '东灵山资料隔离')
    assert.equal(await review.count(), mismatch ? 0 : 1)
    await guide.locator('summary').click()
    assert.equal(await guide.locator('.guide-reviewed').count(), mismatch ? 0 : 1)
    await guide.locator(mismatch ? '.guide-pending' : '.guide-reviewed').waitFor()
    await guide.locator('summary').click()
    await detail.getByRole('button', {name:mismatch ? '查看实景 · 单张原片' : '查看实景 · 3 张原片', exact:true}).click()
    await gallery.locator('article img').evaluate(img => img.decode())
    await checkOnline(gallery, links, '东灵山相册隔离')
    assert.equal(await gallery.locator('article img').getAttribute('src'), '/photos/1.jpg')
    assert.equal(await gallery.getByRole('button', {name:'下一张实拍'}).count(), mismatch ? 0 : 1)
    if (!mismatch) {
      await gallery.getByRole('button', {name:'下一张实拍'}).click()
      await gallery.locator('article img').evaluate(img => img.decode())
      assert.equal(await gallery.locator('article img').getAttribute('src'), original.photos[0].src)
    }
    await gallery.getByRole('button', {name:'实景目录', exact:true}).click()
    await gallery.getByRole('heading', {name:'实景地图', exact:true}).waitFor()
    const visible = onlineIds.filter(id => !mismatch || (id !== 7 && id !== 1))
    await checkOnline(gallery, visible.map(id => online[id]), '机位错位与自建资料隔离', true)
    await gallery.getByRole('button', {name:'返回地图'}).click()
    assert.equal(page.url(), plan(1))
    assert.deepEqual(errors, [])
  }
  console.log('PASS 模拟资料经度错位和自建机位，隔离攻略、站位与外链，刷新真实接口后恢复')
}

async function checkMediaFilter(page) {
  const errors = []
  await localOnly(page, errors)
  await page.goto(plan(1), {waitUntil:'domcontentloaded'})
  await page.locator('.detail .site-review').waitFor()
  await page.locator('.filter-head').click()
  const media = page.getByLabel('实景类型', {exact:true})
  const ids = () => page.getByLabel('选择机位', {exact:true}).locator('option:enabled')
    .evaluateAll(options => options.map(o => Number(o.value)).sort((a,b) => a-b))
  await media.selectOption('has_online_panorama')
  assert.deepEqual(await ids(), onlineIds)
  const district = page.getByLabel('行政区',{exact:true})
  await district.selectOption('门头沟区')
  assert.deepEqual(await ids(), [1,3])
  assert.equal(page.url(),plan(1))
  // 只在响应副本中撤回外链，机位本身的 revision 保持不变。
  await page.route(url + 'api/health', route => route.fulfill({status:503, json:{detail:'模拟掉线'}}), {times:1})
  await page.getByRole('button',{name:'添加机位',exact:true}).click()
  await page.route(url + 'api/spots', async route => {
    const response = await route.fetch({maxRedirects:0})
    const json = await response.json()
    delete json.features.find(f => f.properties.id === 1).properties.field_notes.online_panorama
    return route.fulfill({response,json})
  }, {times:1})
  await page.getByRole('button',{name:'重连机位库',exact:true}).click()
  await page.getByRole('button',{name:'添加机位',exact:true}).waitFor()
  assert.deepEqual(await ids(), [3])
  assert.equal(await page.locator('.detail').count(),0,'撤回后不能仍选中已被过滤的机位')
  assert.equal(new URL(page.url()).searchParams.get('spot'),null)
  assert.equal(new URL(page.url()).searchParams.get('at'),'2026-12-22T09:13')
  console.log('PASS 保持机位版本号，重连后撤回单条外链，同步筛选、详情和链接，保留拍摄时间')
  await media.selectOption('has_panorama')
  assert.deepEqual(await ids(), [])
  await district.selectOption('全部')
  assert.deepEqual(await ids(), [27,28,29])
  await media.selectOption('has_photo')
  assert.deepEqual(await ids(), photoIds)
  await page.locator('.filter-body .reset').click()
  assert.equal(await media.inputValue(), '')
  assert.deepEqual(await ids(), [...names.keys()].sort((a,b) => a-b))
  assert.deepEqual(errors, [])
  console.log(`PASS 实景类型与行政区交集，本地 3 处、在线 6 处、参考照 6 处，重置恢复 ${names.size} 个机位`)
}

async function checkMappedSites(page) {
  const errors = []
  await localOnly(page, errors)
  const response = page.waitForResponse(url + 'api/spots')
  await page.goto(url + '?mode=2d', {waitUntil:'domcontentloaded'})
  const {features} = await (await response).json()
  assert.deepEqual(features.map(f=>f.properties.id).sort((a,b)=>a-b),[...names.keys()].sort((a,b)=>a-b))
  const detail = page.locator('.detail')
  await page.locator('.filter-head').click()
  const choose = page.getByLabel('选择机位',{exact:true})
  for (const {spot_id:id,name,district,lng,lat,url:source} of mappedSites) {
    const {properties,geometry} = features.find(f=>f.properties.id===id)
    assert.deepEqual(geometry.coordinates.slice(0,2), [lng,lat])
    assert.equal(properties.name,name)
    assert.equal(properties.region,'北京')
    assert.ok(!properties.field_notes && !properties.target_peak, name + ' 不应借用其他机位的资料或目标')
    await choose.selectOption(String(id))
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    const meta = detail.locator('.meta')
    const text = await meta.innerText()
    assert.ok(text.includes(district) && text.includes('参考位置，站位待核实'),name + ' 缺少行政区或站位提示')
    assert.equal(await meta.locator('.hint a').first().getAttribute('href'),source)
    assert.equal(await detail.getByRole('button',{name:/查看实景|摄影师视角|使用核实目标/}).count(),0)
    await checkOnline(detail,[],name)
    await checkGuide(detail,id,name,properties.field_notes?.guide)
  }
  // 从真实地图标记再选一次，覆盖二维和三维，确认两种入口一致。
  for (const [mode,id] of [['2d',40],['3d',50]]) {
    const name = names.get(id)
    await page.goto(url + '?mode=' + mode,{waitUntil:'domcontentloaded'})
    await page.getByRole('button', {name:'查看' + name,exact:true}).click()
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    await checkOnline(detail,[],name)
    assert.equal(await detail.getByRole('button',{name:/查看实景|摄影师视角|使用核实目标/}).count(),0)
  }
  assert.deepEqual(errors, [])
  console.log('PASS 21 个新增点逐项核对地名、坐标、来源和待核实提示，二维、三维均未借用照片或目标')
}

async function checkOfflineNavigation(page) {
  const errors = []
  await localOnly(page, errors)
  await page.route(url + 'api/spots', route => route.fulfill({status:503, json:{detail:'模拟离线'}}), {times:1})
  await page.goto(plan(1), {waitUntil:'domcontentloaded'})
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
  assert.ok(note.includes(batch.find(row => row.spot_id === 1).site_review.access_note))
  assert.doesNotMatch(note, /未取得通行核查资料/)
  assert.equal(page.url(), plan(1))
  assert.deepEqual(errors, [])
  console.log('PASS 首次离线保留导航提醒，重连后恢复东灵山通行资料，未访问外部地图')
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const { DATABASE_URL, ...env } = process.env
  const browser = await chromium.launch({channel:'chrome', headless:true, env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    for (const test of [checkMappedSites, check, checkMismatch, checkOfflineNavigation, checkMediaFilter]) {
      const page = await browser.newPage({viewport:{width:1520,height:940},timezoneId:'UTC',serviceWorkers:'block'})
      try { await test(page) } finally { await page.close() }
    }
  } finally { await browser.close() }
}
run().catch(error => {console.error(error); process.exitCode = 1})
