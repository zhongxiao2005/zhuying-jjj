import { exactDirectionAt } from './alignment.js'
import { terrainAt } from './horizon.js'

const bearing = angle => Math.round(angle) % 360 + '°'

// 旧版只提供 source。附加资料按查证顺序显示，同一网址只保留第一次出现的名称。
export function guideSources(guide) {
  if (!guide) return []
  const name = typeof guide.source_label === 'string' ? guide.source_label.trim() : ''
  const primary = {url:guide.source, label:name || '攻略来源'}
  const extra = Array.isArray(guide.additional_sources) ? guide.additional_sources : []
  const sources = [], seen = new Set()
  for (const item of [primary, ...extra]) {
    const url = item?.url, label = item?.label
    if (typeof url !== 'string' || typeof label !== 'string' || !label.trim() ||
        !/^https?:\/\/[^/]/i.test(url) || /[\s\\\u0000-\u001f]/.test(url)) continue
    let parsed
    try { parsed = new URL(url) } catch { continue }
    if (parsed.username || parsed.password || !parsed.hostname.includes('.') ||
        parsed.hostname.endsWith('.local') || parsed.hostname.endsWith('.localhost') ||
        seen.has(parsed.href)) continue
    seen.add(parsed.href)
    sources.push({url, label:label.trim()})
  }
  return sources
}

// 只用所选分钟的天文轨迹和机位地形。示例天气、档案目标和推荐镜头不参与判断。
export function framingHint(ms, forecast) {
  const sun = exactDirectionAt('sun', ms, forecast)
  if (!sun) return '缺少该时刻的太阳轨迹，暂时无法估算光线。'
  if (sun.elevation <= -18) {
    const moon = exactDirectionAt('moon', ms, forecast)
    if (!moon) return '太阳在水平线下至少 18°。缺少月亮轨迹，月光影响待核。'
    return moon.elevation < 0
      ? '月心预计在地平线下。拍星空可对照无月黑夜时段，再核对云量和周边灯光。'
      : '月亮方位约 ' + bearing(moon.azimuth) + '。拍星空可避开这个方向，减少月亮入画。'
  }
  const az = bearing(sun.azimuth)
  const terrain = terrainAt(ms, forecast)
  if (terrain?.blocked) {
    return '方位 ' + az + ' 的太阳可能被山体挡住。想拍到太阳，可对照地形里的首露和末见时刻。'
  }
  if (sun.elevation < 0) {
    return '太阳中心在水平线下。可朝 ' + az + ' 观察天际线亮度，尝试前景剪影。'
  }
  return '按真北估算，太阳方位 ' + az + '。若有直射光，想拍侧光可朝 ' +
    bearing(sun.azimuth + 90) + ' 或 ' + bearing(sun.azimuth + 270) + ' 取景。'
}
