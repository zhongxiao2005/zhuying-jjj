const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const points = require('../data/spots.json')
const url = process.argv[2]
async function run() {
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  const {DATABASE_URL,...env} = process.env
  const browser = await chromium.launch({channel:'chrome',headless:true,env,
    args:['--disable-background-networking','--enable-webgl','--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'})
    page.setDefaultTimeout(12000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort())
    const data = await (await page.request.get(url+'api/spots')).json()
    assert.equal(data.features.length,30)
    assert(data.features.every(f => f.properties.region==='北京'))
    assert.deepEqual(data.features.map(f=>f.properties.id).sort((a,b)=>a-b),points.map(s=>s.id).sort((a,b)=>a-b))
    const additions = data.features.filter(f => f.properties.id >= 32)
    assert.equal(additions.length,21)
    assert(additions.every(f => f.properties.difficulty === '未知'), '新增参考点不能预设抵达难度')
    console.log('PASS 北京30个机位与接口一致')
    await page.goto(url+'?mode=2d',{waitUntil:'domcontentloaded'})
    await page.locator('.filter-head').filter({hasText:/30\s*\/\s*30/}).waitFor()
    await page.locator('.region-map canvas').first().waitFor()
    await page.waitForTimeout(1700)
    await page.screenshot({path:'.tools/beijing-2d.png'})
    await page.locator('.filter-head').click()
    const region = page.getByLabel('行政区',{exact:true})
    const districts = new Set(points.map(s=>s.district))
    assert.equal(districts.size,16)
    assert.equal(await region.locator('option').count(),17)
    for (const d of districts) {
      await region.selectOption(d)
      const ids = await page.getByLabel('选择机位',{exact:true}).locator('option:not([disabled])').evaluateAll(rows=>rows.map(x=>Number(x.value)))
      assert.deepEqual(ids.sort((a,b)=>a-b),points.filter(s=>s.district===d).map(s=>s.id).sort((a,b)=>a-b))
    }
    console.log('PASS 16区筛选')
    await region.selectOption('东城区')
    await page.getByLabel('选择机位',{exact:true}).selectOption('32')
    await page.locator('.detail h2').filter({hasText:'北京古观象台'}).waitFor()
    await page.locator('.detail .meta').filter({hasText:'站位待核实'}).waitFor()
    console.log('PASS 机位来源与提示')
    await page.goto(url+'?mode=3d',{waitUntil:'domcontentloaded'})
    await page.locator('.region-map .marker').first().waitFor()
    await page.waitForTimeout(3800)
    await page.screenshot({path:'.tools/beijing-3d.png'})
    assert.equal(await page.locator('.region-map .marker').count(),30)
    assert.deepEqual(errors,[])
    console.log('PASS 三维地图30个标记')
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e); process.exitCode=1})
