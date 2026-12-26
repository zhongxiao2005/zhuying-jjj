// 开发用独立页，使用 check_browser.py 为本轮提供的隔离数据库。
const { chromium } = require('playwright-core')
const { execFileSync } = require('node:child_process')
const assert = require('node:assert/strict')
const publicCount = require('../data/spots.json').length
const url = process.argv[2]

async function run() {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  execFileSync(process.execPath, ['frontend/tests/spatial/live.js', url], {stdio:'inherit'})
  const browser = await chromium.launch({channel:'chrome', headless:true, args:['--enable-unsafe-swiftshader']})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}})
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', r => /^https?:/.test(r.request().url()) && !r.request().url().startsWith(url)
      ? r.abort() : r.continue())
    const btn = name => page.getByRole('button', {name,exact:true})
    const wait = text => page.getByText(text,{exact:true}).first().waitFor()
    const current = page.getByLabel('当前机位',{exact:true})
    const shape = async (name,points) => {
      await btn(name).click()
      await page.locator('.tools summary').click()
      await page.locator('.tools textarea').fill(points)
      await btn('替换草稿').click()
      await btn('完成').click()
    }
    await page.goto(url+'spatial-lab.html')
    await wait(`本机数据库 · ${publicCount} / ${publicCount}`)
    await wait('空间分析工具箱')
    await current.selectOption('7')
    await btn('20').click()
    await wait('PostGIS 椭球')
    await wait('命中 8 个机位')
    await btn('筛选').click()
    await page.getByLabel('地区',{exact:true}).selectOption({label:'门头沟区'})
    await btn('完成筛选').click()
    await wait('命中 0 个机位')
    assert.equal(await current.inputValue(),'')
    assert(await btn('对比 0/3').isDisabled())
    await btn('筛选').click()
    await btn('重置').click()
    await btn('完成筛选').click()
    await wait('命中 8 个机位')
    console.log('PASS 筛掉当前中心后禁用隐藏机位对比，清筛选恢复原结果')
    await shape('多边形','116.452,39.899;116.472,39.919;116.452,39.919')
    await wait('命中 1 个机位')
    assert.match(await page.locator('.locate').innerText(),/#7 国贸/)
    await btn('统计与导出').click()
    assert.deepEqual(await page.locator('.metrics').first().locator('b').allTextContents(),Array(3).fill('120.00'))
    console.log('PASS 国贸落在斜边时计入，高度极值和均值同精度')
    await shape('测面','116,39;116.01,39.01;116.02,39.02')
    await wait('顶点共线，面积为零。')
    assert(await current.isDisabled())
    await page.keyboard.press('Escape')
    await wait('命中 1 个机位')
    assert(await current.isEnabled())
    assert.deepEqual(errors,[])
    console.log('PASS 拒绝共线测面并保留草稿，Esc 退出后恢复拾点和原结果')
  } finally {
    await browser.close()
  }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
