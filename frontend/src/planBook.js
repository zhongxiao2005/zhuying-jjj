import { minute, firstDate, lastDate, parseBeijingMinute } from './time.js'
import { timelineEnd } from './planLink.js'
import { reviewedTarget } from './preview/fieldNotes.js'
import { targetProblem } from './regionalLayers.js'

export const libraryKey = 'zhuying.plan-book.v1'
const first = parseBeijingMinute(firstDate + 'T00:00')
const last = parseBeijingMinute(lastDate + 'T23:59')
const isText = (s, n) => typeof s === 'string' && !!s.trim() && s.length <= n
const isTime = t => Number.isSafeInteger(t) && t % minute === 0 && t >= first && t <= last
const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647
const validPoint = p => Number.isFinite(p?.lng) && Number.isFinite(p?.lat)
const samePoint = (a,b) => a?.lng === b.lng && a?.lat === b.lat
const unique = items => new Set(items.map(s => s.id)).size === items.length

// 不记录接口响应、预报分数、授权、照片或本地文件名。自建点用名称和原位置一起核对，防止换库串号。
export function stationRef(s) {
  if (s?.temporary || !validId(s?.id) || !isText(s.name, 120) || !validPoint(s)) throw Error('机位信息不完整')
  return {id:s.id, name:s.name, lng:s.lng, lat:s.lat}
}
function targetRef(point, spot) {
  if (point == null) return null
  if (!validPoint(point) || point.approximate || samePoint(point,spot) ||
      (point.id != null ? !validId(point.id) : targetProblem(spot,point))) throw Error('目标坐标无效')
  return {lng:point.lng, lat:point.lat, id:point.id ?? null}
}

export function planSnapshot({title,spot,ms,start,is3D,theme='',trip=null,lens=null,target=null,height=0,compared=[]}) {
  if (!isText(title,40) || !isTime(start) || !isTime(ms) || ms < start || ms > timelineEnd(start) ||
      typeof is3D !== 'boolean' || !['','日出','日落','星空','蓝调','日景'].includes(theme) ||
      !Array.isArray(compared) || compared.length > 3 || !unique(compared) ||
      !Number.isFinite(height) || height < 0 || height > 1000) throw Error('请核对计划名称、时间和拍摄参数')
  if (lens != null && (!target || !Number.isInteger(lens.focal) || lens.focal < 14 || lens.focal > 400 ||
      ![1,1.5].includes(lens.crop) || typeof lens.portrait !== 'boolean')) throw Error('取景参数无效')
  let rule = null
  if (trip != null) {
    const {key, visible=false, moonless=0} = trip
    if (!['sunrise','sunset','night'].includes(key) || typeof visible !== 'boolean' ||
        (key === 'night' ? visible || ![0,30,60,90].includes(moonless) : moonless !== 0))
      throw Error('计划的拍摄时段条件无效')
    rule = {key,visible,moonless}
  }
  return {title:title.trim(),spot:stationRef(spot),ms,start,is3D,theme,trip:rule,
    lens:lens && {focal:lens.focal,crop:lens.crop,portrait:lens.portrait},
    target:targetRef(target,spot),height:target ? height : 0,compared:compared.map(stationRef)}
}

export function readBook(raw) {
  if (raw === null) return {plans:[],favorites:[]}
  const book = JSON.parse(raw)
  if (!Array.isArray(book?.favorites) || !Array.isArray(book.plans) || !unique(book.favorites)) throw Error('本地计划格式异常')
  const plans = book.plans.map(planSnapshot)
  if (new Set(plans.map(p=>p.title)).size !== plans.length) throw Error('计划名重复')
  return {plans, favorites:book.favorites.map(stationRef)}
}

export function resolveStation(ref,spots) {
  const point = spots.find(s => s.id === ref.id && !s.temporary)
  if (!point) return {error:'当前机位库找不到「'+ref.name+'」，请检查连接或机位是否已删除。'}
  if (point.name !== ref.name || !samePoint(point,ref)) return {error:'「'+ref.name+'」名称或位置已改变，请重新核对后保存。'}
  return {spot:point}
}

export function resolvePlan(plan,spots) {
  const {spot,error} = resolveStation(plan.spot,spots)
  if (error) return {error}
  let target = null
  if (plan.target?.id) {
    target = reviewedTarget(spot)
    if (!target || target.id !== plan.target.id || !samePoint(target,plan.target))
      return {error:'核实目标已变化或暂时无法查证，请重连机位库或重新选点。'}
  } else if (plan.target) target = {...plan.target,name:'手选目标',approximate:false}
  const compared = []
  for (const ref of plan.compared) {
    const match = resolveStation(ref,spots)
    if (match.error) return {error:'对比机位有变动。'+match.error}
    compared.push(match.spot)
  }
  return {...plan,spot,target,compared}
}
