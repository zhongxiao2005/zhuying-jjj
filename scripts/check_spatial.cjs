// 仅访问 check_browser.py 隔离服务，浏览器下载随会话关闭清理。
const { chromium } = require('playwright-core')
const { readFile } = require('node:fs/promises')
const assert = require('node:assert/strict')
const url = process.argv[2]

function checkExports(csv, geo) {
  const columns = ['id','name','region','lng','lat','elevation','bortle','themes',
    'has_photo','has_panorama','has_online_panorama']
  const ids = [6,7,27,28,32,33,34,35]
  const catalog = require('../data/spots.json')
  const expected = ids.map(id => {
    const { name,region,lng,lat,elevation,bortle_level:bortle,themes } = catalog.find(s=>s.id===id)
    return {id,name,region,lng,lat,elevation,bortle,themes,
      has_photo:id===6 || id===7, has_panorama:id===27 || id===28, has_online_panorama:id===6 || id===7}
  })
  assert.equal(geo.type,'FeatureCollection')
  const rows = geo.features.map(({type,geometry,properties}) => {
    assert.equal(type,'Feature')
    assert.deepEqual(geometry,{type:'Point',coordinates:[properties.lng,properties.lat]})
    return properties
  })
  assert.deepEqual(rows.sort((a,b)=>a.id-b.id),expected)

  // 北京样例每条一行。仅在引号外拆列，题材在 CSV 中合并为一列。
  const [header,...lines] = csv.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/)
  assert.deepEqual(header.split(','),columns)
  const parsed = lines.map(line=>line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map(v=>v.startsWith('"') ? v.slice(1,-1).replaceAll('""','"') : v))
  assert.deepEqual(parsed.sort((a,b)=>a[0]-b[0]),expected.map(row=>
    columns.map(k=>k==='themes' ? row.themes.join('、') : String(row[k]))))
}

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const browser = await chromium.launch({channel:'chrome',headless:true,
    args:['--enable-webgl','--enable-unsafe-swiftshader']})
  const p = await browser.newPage({viewport:{width:1520,height:940},timezoneId:'Asia/Shanghai',acceptDownloads:true})
  p.setDefaultTimeout(14000)
  const errors = []
  p.on('pageerror',e=>errors.push(e.message))
  p.on('response',r=>{
    if (r.url().startsWith(url+'api/') && !r.ok()) errors.push(r.status()+' '+new URL(r.url()).pathname)
  })
  await p.route('**/*', route => {
    const req = route.request()
    if (req.method() === 'POST' && req.url() === url + 'api/clouds/fy4b/start')
      return route.fulfill({json:{source:'fy4b',status:'offline',frames:[]}})
    return /^https?:/.test(req.url()) && !req.url().startsWith(url) ? route.abort() : route.continue()
  })
  const panel = p.locator('.spatial-panel')
  const button = (name,root=panel)=>root.getByRole('button',{name,exact:true})
  const hits = async n=>{
    await panel.getByText('命中 '+n+' 个机位',{exact:true}).waitFor()
    assert.equal(await p.locator('.marker.spatial-hit').count(),n)
  }
  const ids = async ()=>(await panel.locator('.locate').allTextContents()).map(s=>Number(s.match(/#(\d+)/)[1]))
  async function draw(tool,coords) {
    await button(tool).click()
    const input = panel.getByLabel('坐标',{exact:true})
    if (!await input.isVisible()) await panel.locator('summary').filter({hasText:'坐标录入'}).click()
    await input.fill(coords)
    await button('替换草稿').click()
    await button('完成').click()
  }
  async function download(format) {
    const [file] = await Promise.all([p.waitForEvent('download'),button(format).click()])
    assert.equal(file.suggestedFilename(),'zhuying-spots.'+format.toLowerCase())
    return readFile(await file.path(),'utf8')
  }
  try {
    await p.goto(url+'?mode=2d',{waitUntil:'domcontentloaded'})
    await p.getByText(/机位库 ·/).waitFor()
    await button('地图探查',p).waitFor()
    assert.equal(await button('二维地图',p).getAttribute('aria-pressed'),'true')
    const choose = p.locator('select[aria-label="选择机位"]')
    if (!await choose.isVisible()) await p.locator('.filter-head').click()
    await choose.selectOption('7')
    await p.locator('.detail h2').filter({hasText:'国贸'}).waitFor()
    await button('空间分析',p).click()
    await panel.waitFor()
    await choose.waitFor({state:'hidden'})
    await p.locator('.detail').waitFor({state:'hidden'})
    await button('20').click()
    await panel.getByText('PostGIS 椭球',{exact:true}).waitFor()
    await hits(8)
    assert.deepEqual(await ids(),[32,28,6,33,34,47,35,27])
    await panel.getByLabel('自定义半径').fill('1')
    await button('检索周边').click()
    await hits(0)
    assert.deepEqual(await ids(),[])
    await button('统计与导出').click()
    for (const fmt of ['CSV','GeoJSON']) assert.ok(await button(fmt).isDisabled())
    console.log('PASS 二维地图国贸周边 20→1 公里，空结果清单和导出同步')

    await button('机位清单').click()
    await panel.getByLabel('自定义半径').fill('5.55')
    await button('检索周边').click()
    await panel.getByText(/国贸.*5\.55 公里/).waitFor()
    await hits(1)
    assert.deepEqual(await ids(),[32])
    await panel.getByText('PostGIS 椭球',{exact:true}).waitFor()
    await button('20').click()
    await hits(8)
    const filters = p.locator('.filters')
    await filters.locator('.filter-head').click()
    await button('古建',filters).click()
    await hits(5)
    assert.deepEqual(await ids(),[32,28,33,35,27])
    await panel.getByText(/沿用上次检索中心/).waitFor()
    await button('10').click()
    await hits(3)
    assert.deepEqual(await ids(),[32,28,33])
    await panel.getByText(/国贸.*10 公里/).waitFor()
    await button('重置',filters).click()
    await hits(4)
    assert.deepEqual(await ids(),[32,28,6,33])
    await filters.locator('.filter-head').click()
    await button('20').click()
    await hits(8)
    console.log('PASS 国贸 5.55 公里椭球边界，古建筛选保留中心、改半径和重置')
    const row = panel.locator('.result').filter({hasText:'正阳门广场'})
    await button('对比',row).click()
    await button('移除',row).waitFor()
    await row.locator('.locate').click()
    await p.waitForURL(u=>u.searchParams.get('spot')==='28' && u.searchParams.get('mode')==='2d')
    await p.locator('.marker.selected.spatial-hit').filter({hasText:'正阳门广场'}).waitFor()
    await panel.waitFor()
    await panel.getByText(/国贸.*20 公里/).waitFor()
    console.log('PASS 列表加入对比，定位正阳门，保留原周边分析中心')

    await draw('多边形','115.462,38.409;117.462,41.409;115.462,41.409')
    await hits(25)
    assert.ok((await ids()).includes(7))
    await draw('多边形','116.452,39.899;116.472,39.919;116.452,39.919')
    await hits(1)
    assert.deepEqual(await ids(),[7])
    await draw('测面','116,40;116.01,40.01;116.02,40.02')
    await panel.getByRole('alert').filter({hasText:'共线'}).waitFor()
    await button('取消').click()
    assert.deepEqual(await ids(),[7])
    console.log('PASS 斜边计入国贸，共线测面拦截，取消后原选区仍生效')

    await draw('测距','116,40;116.01,40')
    const measurement = panel.locator('article')
    await measurement.getByText('-53.1 m',{exact:true}).waitFor()
    assert.match(await measurement.innerText(),/851\.80 m[\s\S]*853\.9 m[\s\S]*89\.9968°/)
    await draw('测距','115.5,39.98;115.52,39.97')
    await measurement.getByText('-51.6 m',{exact:true}).waitFor()
    assert.match(await measurement.innerText(),/1161\.4 m.*1109\.8 m.*取景剖面地面高程.*7\.3 m.*14\.6 m/s)
    console.log('PASS 测距球面与椭球对照、方位及地面高差')

    await draw('矩形','116.25,39.89;116.50,40.05')
    await hits(8)
    assert.deepEqual((await ids()).sort((a,b)=>a-b),[6,7,27,28,32,33,34,35])
    await button('统计与导出').click()
    await panel.getByText('63.63',{exact:true}).waitFor()
    await panel.getByText('去重覆盖 4 / 8',{exact:true}).waitFor()
    for (const label of ['参考照','本地全景','在线全景']) {
      assert.equal(await panel.locator('.metrics div').filter({hasText:label}).locator('b').innerText(),'2')
    }
    checkExports(await download('CSV'),JSON.parse(await download('GeoJSON')))
    console.log('PASS 北京矩形 8 点和海拔均值，CSV、GeoJSON 回读 11 字段及坐标')
    await button('关闭工具箱').click()
    await panel.waitFor({state:'hidden'})
    assert.equal(await p.locator('.marker.spatial-hit').count(),0)
    await p.locator('.detail h2').filter({hasText:'正阳门广场'}).waitFor()
    assert.equal(await p.locator('.detail .switch').getAttribute('aria-checked'),'true')
    assert.deepEqual(errors,[])
    console.log('PASS 关闭工具箱恢复所定位机位的详情与对比状态')

    await button('北京全貌',p).click()
    await button('空间分析',p).click()
    await draw('矩形','116.25,39.89;116.50,40.05')
    await hits(8)
    await button('三维地形',p).click()
    await p.waitForFunction(() => {
      const scale = Number(document.querySelector('.map-status').textContent.match(/高程 ×([\d.]+)/)?.[1])
      const ruler = document.querySelector('.region-map .maplibregl-ctrl-scale')?.textContent || ''
      const meters = parseFloat(ruler) * (ruler.includes('km') ? 1000 : 1)
      return scale >= 1 && scale <= 7 && meters <= 10000
    })
    await hits(8)
    await button('日落蓝调',p).click()
    const planned = await p.locator('.time-head strong').innerText()
    await button('拍摄计划与收藏',p).click()
    const library = p.locator('.library')
    await library.getByLabel('计划名称').fill('空间分析联调')
    await button('保存计划',library).click()
    await library.getByText(/已保存/).waitFor()
    await button('关闭计划',library).click()
    await hits(8)
    await button('二维地图',p).click()
    await button('深夜星空',p).click()
    await button('拍摄计划与收藏',p).click()
    await button('恢复',library.locator('article').filter({hasText:'空间分析联调'})).click()
    await panel.waitFor({state:'detached'})
    await p.waitForURL(u=>u.searchParams.get('spot')==='28' && u.searchParams.get('mode')==='3d')
    assert.equal(await p.locator('.time-head strong').innerText(),planned)
    assert.equal(await p.locator('.detail .switch').getAttribute('aria-checked'),'true')
    console.log('PASS 从全貌画框后切三维不跳回全域，计划恢复机位、时间、三维和对比')

    await button('空间分析',p).click()
    await button('对比 1/3',p).click()
    await p.locator('.compare').waitFor()
    await button('多边形').click()
    await p.locator('.compare').waitFor({state:'hidden'})
    assert(await button('旋转视角',p).isDisabled())
    await p.keyboard.press('Escape')
    await panel.getByText('重新绘制多边形').waitFor()
    assert(await button('旋转视角',p).isEnabled())
    await p.keyboard.press('Escape')
    await panel.waitFor({state:'detached'})
    await p.locator('.detail h2').filter({hasText:'正阳门广场'}).waitFor()
    assert.deepEqual(errors,[])
    console.log('PASS 三次开关，绘制与对比、旋转互斥，Esc 逐层取消')
  } catch(e) {
    console.log('空间分析异常',errors,(await p.locator('body').innerText()).slice(0,900))
    throw e
  } finally { await browser.close() }
}
run().catch(e=>{ console.error(e); process.exitCode=1 })
