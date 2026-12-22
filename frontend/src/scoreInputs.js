// 只列参与扣分的三项。温度、湿度等展示读数缺测不影响分数。
const names = { precipitation:'降水量', precipitation_probability:'降水概率', wind_gusts:'阵风' }
const keys = Object.keys(names)

export function missingInputs(row) {
  // 旧缓存可能没有逐项标记，直接检查本小时读数。0 mm、0% 和 0 km/h 都有效。
  const reported = row.score_factors?.missing_inputs
  return keys.filter(key => !Number.isFinite(row[key]) || (Array.isArray(reported) && reported.includes(key)))
}

export function gapLabel(fields) {
  return Array.isArray(fields) ? keys.filter(key => fields.includes(key)).map(key => names[key]).join('、') : ''
}

export function penaltyText(factors, missing) {
  const amount = !missing.includes('precipitation')
  const chance = !missing.includes('precipitation_probability')
  const rain = !amount && !chance ? '未计'
    : '−' + factors.precipitation_penalty + (amount && chance ? '' : amount ? '（仅按降水量）' : '（仅按概率）')
  const gusts = missing.includes('wind_gusts') ? '未计' : '−' + factors.gust_penalty
  return '降水 ' + rain + ' · 阵风 ' + gusts + ' · 星空月光 −' + factors.moon_penalty
}
