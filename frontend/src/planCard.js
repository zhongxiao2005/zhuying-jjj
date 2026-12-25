import { bearingTo } from './alignment.js'
import { spots as offlineSpots, sunTimes } from './demo.js'
import { isFresh, sourceLabel, weatherAt } from './forecast.js'
import { moonTerrainAt, terrainAt } from './horizon.js'
import { regionWarning, siteReview, stationWarning } from './preview/fieldNotes.js'
import { gapLabel } from './scoreInputs.js'
import { directionAt } from './solar.js'
import { stationOf } from './station.js'
import { beijing, bestWindow, clock, hour, minute } from './time.js'

const finite = Number.isFinite
const stamp = ms => beijing(ms).slice(0,16).replace('T',' ')
const bearing = n => (Math.round(n * 10) / 10 % 360).toFixed(1) + '°'
const reading = (n, unit) => finite(n) ? n + unit : '缺测'
const validScore = n => finite(n) && n >= 0 && n <= 100
const themes = ['日出', '日落', '星空', '蓝调', '日景']
const terrainLabels = {
  visible:'太阳上缘可能可见', blocked:'太阳被地形遮挡',
  below_horizon:'太阳在地平线下', unknown:'该方向缺少地形数据',
}

// 只输出内置机位名称。自建名称、目标文字、计划名、对比列表和用户文件均不进入画布或文件名。
function stationName(spot) {
  if (spot.temporary || spot.is_custom) return '自选机位'
  if (spot.is_custom === false && typeof spot.name === 'string' && spot.name.trim() && spot.name.length <= 120)
    return spot.name.trim()
  return offlineSpots.find(s => s.id === spot.id && s.lng === spot.lng && s.lat === spot.lat)?.name ?? '自选机位'
}

// 仅导出取景器实际选中的镜头参数，不自行补默认焦段。
function lensLine(lens) {
  if (!Number.isInteger(lens?.focal) || lens.focal < 14 || lens.focal > 400 ||
      ![1, 1.5].includes(lens.crop) || typeof lens.portrait !== 'boolean') return ''
  return (lens.crop === 1 ? '全画幅' : 'APS-C') + '   ·   ' +
    (lens.portrait ? '竖构图' : '横构图') + '   ·   焦距 ' + lens.focal + ' mm'
}

function weatherLines(spot, ms, start, forecast, now, theme, showDemo) {
  const source = forecast?.source
  const fetched = Date.parse(forecast?.meta?.fetched_at)
  const expires = Date.parse(forecast?.meta?.expires_at)
  const provider = source === 'open-meteo' || source === 'cache'
  const expired = source === 'stale' || (provider && (expires <= now || forecast.expires <= now))
  // 导出的静态快照不能依赖页面刷新撤销分数。点击下载时再次核对原始时效和整点覆盖。
  const validDates = finite(fetched) && fetched <= now && finite(expires) && expires > now
  const row = forecast?.hours?.get(Math.floor(ms / hour) * hour)
  if (expired) return ['Open-Meteo 缓存已过期，未采用天气和评分。',
    finite(expires) ? '原预报到期 ' + stamp(expires) : '请重新获取预报。']
  if (!provider || !isFresh(forecast, now) || !validDates || !row ||
      (row.source && !['cache','open-meteo'].includes(row.source))) {
    const reason = source === 'sample' && showDemo ? '示例天气' : source === 'loading' ? '预报加载中'
      : provider && !validDates ? '预报时效未确认' : '暂无有效预报'
    return [reason + '，仅供天文规划。', '出发前请重新查询天气。']
  }
  const w = weatherAt(spot, ms, forecast)
  const score = theme === '星空' ? w.night : w.day
  const result = [
    clock(Math.floor(ms / hour) * hour) + ' 整点预报' +
      (validScore(score) ? '   ·   ' + (theme === '星空' ? '星空' : '日景') + '指数 ' + score + ' 分' : ''),
    '云量 ' + reading(w.cloud,'%') + '   ·   气温 ' + reading(w.temperature,'°C') +
      '   ·   风速 ' + reading(w.wind,' km/h'),
    '阵风 ' + reading(w.gusts,' km/h') + '   ·   降水概率 ' + reading(w.rainChance,'%') +
      '   ·   小时降水 ' + reading(w.precipitation,' mm'),
  ]
  const gap = gapLabel(w.missingInputs)
  if (gap) result.push('整点缺测项未计入评分 · ' + gap)
  const period = bestWindow(forecast.best, start)
  if (period && validScore(period.score)) {
    const kind = [30,60,90].includes(forecast.moonless) ? '连续无月 ' + forecast.moonless + ' 分钟'
      : forecast.visibleTrip ? '地形可见时段' : '参考时段'
    result.push(kind + '   ' + period.label + '   ·   ' + period.score + ' 分')
    const missing = gapLabel(forecast.best.missing_inputs)
    if (missing) result.push('时段缺测项未计入评分 · ' + missing)
  }
  result.push(sourceLabel(source) + '   ·   ' + stamp(fetched) + ' 获取',
    stamp(expires) + ' 到期，届时请重新查询。')
  return result
}

export function planCardData(draft, forecast, now = Date.now()) {
  const {spot, ms, start, target} = draft
  if (!spot || !finite(ms) || ms % minute || !finite(spot.lng) || !finite(spot.lat)) throw Error('计划信息不完整')
  const recommended = Object.entries(forecast?.options ?? {}).find(([, slot]) =>
    slot && slot.start === forecast.best?.start && slot.end === forecast.best?.end)?.[0]
  const theme = [draft.theme, forecast?.theme, recommended].find(t => themes.includes(t))
    ?? (spot.themes?.includes('星空') ? '星空' : '日景')
  const approximateAz = target?.approximate ? null : bearingTo(spot, target)
  const measured = approximateAz != null && finite(draft.measurement?.azimuth) ? draft.measurement : null
  const targetAz = measured?.azimuth ?? approximateAz
  const sun = directionAt('sun', ms, forecast)
  const moon = directionAt('moon', ms, forecast)
  const angle = (name, info) => info
    ? name + '方位 ' + bearing(info.azimuth) + '   ·   高度 ' + info.elevation.toFixed(1) + '°'
    : name + '方位暂无数据'
  const targetLine = measured ? '目标方位 ' + bearing(targetAz) + '（WGS84 椭球）'
    : targetAz != null ? '目标方位约 ' + bearing(targetAz) + '（球面估算）'
    : target ? '目标方位待核对' : '尚未选择拍摄目标'
  const clearance = !target ? '' : measured?.status === 'blocked' ? '沿途地形可能遮挡目标'
    : measured?.status === 'likely_clear' && !measured.conflict ? '采样地形未挡住目标' : '目标通视待核对'
  const day = forecast?.days?.get(beijing(ms).slice(0,10))
  const rise = Date.parse(day?.sun?.sunrise)
  const set = Date.parse(day?.sun?.sunset)
  const estimated = !finite(rise) || !finite(set)
  const times = estimated ? sunTimes(spot, ms) : {sunrise:rise, sunset:set}
  const terrain = terrainAt(ms, forecast)
  const moonStatus = moonTerrainAt(ms, forecast)?.status
  const lunar = {visible:'月心高于山脊',blocked:'山脊遮挡月心',below_horizon:'月心在地平线下',on_horizon:'月心恰在地平线'}
  const station = stationOf(spot, forecast)
  const review = siteReview(spot)
  const access = review ? `通行提醒（${review.checked} 查证） · ${review.access_note}` : ''
  const warning = review ? stationWarning(spot) : station.needs_check ? '请核对实际站位与海拔' : ''
  const time = stamp(ms)
  return {
    name:stationName(spot), time, theme, targetAz, sunAz:sun?.azimuth ?? null, moonAz:moon?.azimuth ?? null, issued:stamp(now),
    filename:'逐影京津冀-' + time.replaceAll(/[-:]/g,'').replace(' ','-') + '.png',
    sections:[
      {title:'取景方向', lines:[targetLine, angle('太阳',sun), angle('月亮',moon),
        targetAz != null && finite(draft.height) ? '目标离地 ' + draft.height + ' 米' +
          (finite(measured?.elevation) ? '   ·   顶部仰角 ' + measured.elevation.toFixed(2) + '°' : '') : '',
        '方位以真北为 0°，顺时针计。', targetAz == null ? '' : lensLine(draft.lens)].filter(Boolean)},
      {title:'日月与地形', lines:[
        '日出 ' + clock(times.sunrise) + '   ·   日落 ' + clock(times.sunset) + (estimated ? '（平地近似）' : '（天文估算）'),
        (terrainLabels[terrain?.status] ?? '暂无太阳遮挡估算') +
          (finite(terrain?.horizon_deg) ? '   ·   地形角 ' + terrain.horizon_deg.toFixed(1) + '°' : ''),
        lunar[moonStatus] ?? '月心遮挡待核对',
      ]},
      {title:'天气与时段', lines:weatherLines(spot, ms, start, forecast, now, theme, draft.showDemo)},
      {title:'出发前核验', lines:[warning, regionWarning(spot), access, clearance, '请复核预报、开放时间和通行限制。',
        '地形遮挡仅供估算。目标通视、建筑和树木遮挡需现场确认。'].filter(Boolean)},
    ],
  }
}

const width = 1080
const gold = '#f1b677', blue = '#70d6ff', white = '#f6f8fc', muted = '#b9c9d9'
const font = (size, bold) => (bold ? 'bold ' : '') + size + 'px "Microsoft YaHei UI","PingFang SC",sans-serif'

// 先用实际绘制字体测量，按内容设置画布高度；窄行优先让时间、数字和单位一起换行。
function wrap(text, maxWidth, measure) {
  const lines = []
  let line = ''
  for (const token of text.match(/[a-zA-Z0-9.,:°%/−–-]+|./gu) ?? []) {
    if (line && measure(line + token) > maxWidth) {
      lines.push(line.trimEnd())
      line = ''
    }
    if (!line && token === ' ') continue
    for (const char of token) {
      if (line && measure(line + char) > maxWidth) {
        lines.push(line)
        line = ''
      }
      line += char
    }
  }
  if (line) lines.push(line.trimEnd())
  return lines
}

function compass(ctx, cx, cy, {sunAz, moonAz, targetAz}) {
  const point = (degree, radius) => {
    const angle = degree * Math.PI / 180
    return [cx + radius * Math.sin(angle), cy - radius * Math.cos(angle)]
  }
  const line = (a, b, color, weight) => {
    ctx.beginPath()
    ctx.moveTo(...a)
    ctx.lineTo(...b)
    ctx.lineWidth = weight
    ctx.strokeStyle = color
    ctx.stroke()
  }
  const dot = (xy, radius, color) => {
    ctx.beginPath()
    ctx.arc(...xy,radius,0,2*Math.PI)
    ctx.fillStyle = color
    ctx.fill()
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = font(22, true)
  for (let angle = 0; angle < 360; angle += 10) {
    const major = angle % 90 === 0
    line(point(angle, major ? 65 : 71), point(angle,80), major ? muted : '#50667c', major ? 4 : 2)
    if (major) {
      ctx.fillStyle = white
      ctx.fillText(['北','东','南','西'][angle/90], ...point(angle,101))
    }
  }
  if (targetAz != null) line([cx,cy],point(targetAz,64),blue,6)
  if (sunAz != null) dot(point(sunAz,77),10,gold)
  if (moonAz != null) dot(point(moonAz,51),8,white)
  dot([cx,cy],6,white)
}

export function drawPlanCard(canvas, data) {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('当前浏览器无法绘制拍摄卡')
  let y = 50
  const paragraphs = []
  const panels = []
  function text(value, size, color, x = 64, limit = width - x * 2, bold = false) {
    ctx.font = font(size, bold)
    const lines = wrap(value, limit, str => ctx.measureText(str).width)
    for (const line of lines) {
      paragraphs.push({line, x, y, color, font:ctx.font})
      y += Math.ceil(size * 1.45)
    }
  }
  text('逐影京津冀    /    拍摄计划', 30, gold, 64, 952, true)
  y += 12
  text(data.name, 58, white, 64, 952, true)
  text(data.time + '   ·   北京时间   ·   ' + data.theme, 35, muted)
  y += 28
  data.sections.forEach(({title,lines}, index) => {
    const top = y
    y += 27
    text('0' + (index+1) + '    ' + title, 32, gold, 78, 924, true)
    y += 8
    lines.forEach((line,i) => {
      const color = index === 0 && i < 3 ? [blue,gold,white][i] : i === 0 ? white : muted
      text(line, 30, color, 78, index === 0 ? 653 : 924)
    })
    y += 25
    panels.push({top, height:y - top})
    y += 18
  })
  y += 10
  text('生成于 ' + data.issued + '   ·   北京时间    /    静态参考，天气不会更新', 25, muted)
  canvas.width = width
  canvas.height = y + 36
  ctx.fillStyle = '#081420'
  ctx.fillRect(0,0,width,canvas.height)
  ctx.fillStyle = gold
  ctx.fillRect(0,0,width,8)
  for (const panel of panels) {
    ctx.fillStyle = '#132436'
    ctx.fillRect(42,panel.top,width - 84,panel.height)
  }
  ctx.textBaseline = 'top'
  for (const item of paragraphs) {
    ctx.fillStyle = item.color
    ctx.font = item.font
    ctx.fillText(item.line,item.x,item.y)
  }
  compass(ctx, 873, panels[0].top + panels[0].height / 2, data)
}
