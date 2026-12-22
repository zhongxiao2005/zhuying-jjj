import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createSSRApp } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { bestWindow, hour, minute, parseBeijingMinute } from '../src/time.js'

// 在内存编译真实组件，检查不同来源的图例和高亮，不启动浏览器或服务。
const file = new URL('../src/components/TimeSlider.vue', import.meta.url)
const { descriptor } = parse(readFileSync(file, 'utf8'))
const script = compileScript(descriptor, { id: 'timeline-test', inlineTemplate: true })
const code = script.content.replace(/from (['"])([^'"]+)\1/g, (_, quote, specifier) =>
  'from ' + JSON.stringify(specifier.startsWith('.') ? new URL(specifier, file).href : import.meta.resolve(specifier)))
const TimeSlider = (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).default
const last = parseBeijingMinute('2099-12-31T23:59')
const period = { start: '2099-12-31T23:59:00+08:00', end: '2100-01-01T00:00:00+08:00', score: 70 }

function render(source, fallback, showDemo = false, start = last) {
  const forecast = { source, fallback, best: period }
  return renderToString(createSSRApp(TimeSlider, {
    start, modelValue: last, showDemo, forecast, spot: { lng: 116, lat: 39 },
  }))
}

test('2099 年最后一分钟仍可跳转，排他终点不会出现在显示日期中', () => {
  for (const start of [last - 48 * hour + minute, last - hour, last]) {
    const best = bestWindow(period, start)
    assert.equal(best.target, last)
    assert.equal(best.left, last)
    assert.equal(best.right, last + minute)
    assert.equal(best.label, '12月31日 23:59')
  }
  const earlier = bestWindow({ ...period, start: '2099-12-31T23:50:00+08:00' }, last - hour)
  assert.equal(earlier.label, '12月31日 23:50–23:59')
  assert.equal(earlier.target, last - 4 * minute)
  assert.equal(bestWindow({ ...period, start: '2099-12-31T23:59:01+08:00' }, last), null)
})

test('逐分钟地形窗口只显示实际可选的首尾分钟，裁切后重新计数', () => {
  const start = parseBeijingMinute('2026-12-23T08:04')
  const visible = {start:'2026-12-23T08:04:00+08:00', end:'2026-12-23T08:14:00+08:00', visible_minutes:10}
  const range = bestWindow(visible,start)
  assert.equal(range.label,'12月23日 08:04–08:13')
  assert.equal(range.target,start + 5 * minute)
  assert.equal(range.visibleMinutes,10)
  assert.equal(bestWindow(visible,start + 9 * minute).label,'12月23日 08:13')
  assert.equal(bestWindow(visible,start + 9 * minute).visibleMinutes,1)
  assert.equal(bestWindow(visible,start + 10 * minute),null)
  const partial = bestWindow({...visible,end:'2026-12-23T08:14:01+08:00',visible_minutes:11},start)
  assert.equal(partial.label,'12月23日 08:04–08:14')
  assert.equal(partial.visibleMinutes,11)
})

test('天气示例默认只做天文规划，显式启用后标注来源并保留尾分钟高亮', async () => {
  const hidden = await render('sample', true)
  assert.match(hidden, />仅天文规划</)
  assert.doesNotMatch(hidden, /class="best-period"/)
  const demo = await render('sample', true, true)
  assert.match(demo, />天气示例</)
  assert.match(demo, /class="best-period".*aria-label="示例窗口 12月31日 23:59"/)
  assert.doesNotMatch(demo, /NaN|Infinity|01月01日/)
})

test('仅有效在线预报和有效缓存允许展示最佳窗口，示例开关不能放行过期数据', async () => {
  for (const source of ['open-meteo', 'cache']) {
    assert.match(await render(source, false, false, last - hour), /aria-label="最佳窗口 12月31日 23:59"/)
    assert.doesNotMatch(await render(source, true, true), /class="best-period"/)
  }
  for (const source of ['offline', 'stale', 'loading', undefined]) {
    assert.doesNotMatch(await render(source, false, true), /class="best-period"/)
  }
})
