import { parseBeijingMinute } from '../time.js'

// 机位被移动后，旧站位的实拍与攻略不能跟着 ID 搬到新坐标。
// 自建机位和临时点只使用本页自选文件。
export function reviewedNotes(spot) {
  const notes = spot?.field_notes
  if (!notes || spot.is_custom || spot.temporary || !Number.isSafeInteger(spot.id) || spot.id < 1 || spot.id >= 1000 ||
      notes.spot_id !== spot.id || !Number.isFinite(spot.lng) || !Number.isFinite(spot.lat) ||
      notes.lng !== spot.lng || notes.lat !== spot.lat ||
      !/^\d{4}-\d{2}-\d{2}$/.test(notes.reviewed_on)) return null
  return notes
}

const hasText = value => typeof value === 'string' && value.trim().length > 0
const validDay = day => hasText(day) && parseBeijingMinute(day + 'T00:00') !== null

function validObstruction(t) {
  return hasText(t?.candidate_name) &&
    Number.isFinite(t.distance_m) && t.distance_m > 0 &&
    Number.isFinite(t.azimuth_deg) && t.azimuth_deg >= 0 && t.azimuth_deg < 360 &&
    // 与后端 profiles.MARGIN 相同，5 米判别余量内无法确定遮挡。
    Number.isFinite(t.min_clearance_m) && t.min_clearance_m < -5 &&
    Number.isFinite(t.obstruction_distance_m) && t.obstruction_distance_m > 0 && t.obstruction_distance_m < t.distance_m
}

// 仅作查证记录，不能作为用户选定的目标、可信导航终点或新站位。
export function siteReview(spot) {
  const notes = reviewedNotes(spot)
  const review = notes?.site_review
  if (!review || !['待核实','有冲突'].includes(review.status) ||
      ![review.station_note,review.target_note,review.access_note].every(hasText) ||
      !validDay(review.checked) || !validDay(notes.reviewed_on) ||
      review.checked > notes.reviewed_on) return null

  // null 专指目标有冲突。剖面数据损坏时只保留文字提醒，不能显示错误的遮挡结论。
  if (review.terrain !== null && !validObstruction(review.terrain)) {
    return {...review,terrain:undefined}
  }
  return review
}

// 与后端 compare 保持一致。景区攻略不能证明存疑的站位可以抵达。
const accessScores = new Map([['轻松',90],['中等',60],['硬核',30]])
export function accessFor(spot) {
  const notes = reviewedNotes(spot)
  const unknown = {difficulty:'未知',basis:'unknown',score:null}
  if (!spot || spot.temporary || notes?.site_review) return unknown
  const guide = notes?.guide
  const difficulty = guide ? guide.difficulty : spot.difficulty
  const basis = guide ? 'guide' : spot.is_custom ? 'custom' : 'archive'
  if (guide && difficulty === '未知') return {...unknown,basis}
  const score = accessScores.get(difficulty)
  return score == null ? unknown : {difficulty,basis,score}
}

export function stationWarning(spot) {
  const review = siteReview(spot)
  if (review) return (review.status === '有冲突' ? '站位冲突' : '核对站位') + ' · 查通行限制'
  return spot?.station?.needs_check ? '核对站位' : ''
}

// 外部作品只作景区参考，不参与本地全景、地图标记或附近推荐。
const panoramaPage = /^https:\/\/www\.720yun\.com\/(?:vr|t)\/[a-zA-Z0-9]+(?:\?scene_id=\d+)?$/
export function onlinePanorama(spot) {
  const notes = reviewedNotes(spot)
  const item = notes?.online_panorama
  if (!item || typeof item.url !== 'string' || /\s/.test(item.url) || !panoramaPage.test(item.url) ||
      !['同景区','周边参考','位置未知'].includes(item.relation) ||
      ![item.title,item.author,item.note].every(text => typeof text === 'string' && text.trim()) ||
      typeof item.checked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.checked) ||
      item.checked > notes.reviewed_on) return null
  return item
}

export function reviewedTarget(spot) {
  const notes = reviewedNotes(spot)
  const proof = notes?.target
  const peak = spot?.target_peak
  if (!proof || notes.site_review || peak?.approximate !== false || !Number.isSafeInteger(peak.id) ||
      !Number.isFinite(peak.lng) || !Number.isFinite(peak.lat) || !peak.name ||
      ['id','name','lng','lat'].some(key => peak[key] !== proof[key]) ||
      ![proof.station_source, proof.source].every(url => /^https?:\/\//i.test(url)) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(proof.checked) || proof.checked > notes.reviewed_on) return null
  const dx = peak.lng - spot.lng, dy = peak.lat - spot.lat
  if (Math.hypot(dx,dy) < 1e-6 || (Math.abs(dx-0.04) < 1e-7 && Math.abs(dy-0.025) < 1e-7)) return null
  return peak
}
