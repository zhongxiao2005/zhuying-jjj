import { test } from 'node:test'
import assert from 'node:assert/strict'
import { drawPlanCard, planCardData } from '../src/planCard.js'
import { parseForecast } from '../src/forecast.js'
import { minute, hour } from '../src/time.js'

const start = Date.parse('2028-02-29T16:00:00+08:00')
const now = start + 15 * minute
const ms = start + 8 * hour + 30 * minute
const iso = t => new Date(t).toISOString()
const spot = {id:1, name:'东灵山', is_custom:false, lng:115.512345, lat:39.981234, themes:['日出','星空']}
const target = {name:'手选目标名', lng:spot.lng, lat:40.125467}
const draft = {spot, target, ms, start, theme:'日出', title:'私人计划名', compared:[{name:'私人对比机位'}]}
const data = () => parseForecast({
  source:'cache', weather_meta:{fetched_at:iso(start), expires_at:iso(start + hour)},
  days:[{date:'2028-03-01',sun:{sunrise:'2028-03-01T06:32:00+08:00',sunset:'2028-03-01T18:21:00+08:00'}}],
  hourly:[8,9].map(i => ({
    time:iso(start + hour * i), score_day:0, score_night:76,
    temperature:0, wind_speed:0, wind_gusts:null, precipitation_probability:0, precipitation:0,
    cloud_cover:0, sun_azimuth:i === 8 ? 359 : 1, sun_elevation:1, moon_azimuth:265, moon_elevation:-20,
  })),
  best_window:{start:iso(ms),end:iso(ms + hour),score:87,missing_inputs:['precipitation']},
  station:{basis:'dem', elevation_m:900, delta_m:-101,needs_check:true},
  terrain:{angles:[4,4,4,4],open_horizon_deg:0,step_deg:90},
},now)
const content = card => card.sections.flatMap(section => section.lines).join('\n')

test('按北京时间跨日取值，正北、零分、零云量与阵风缺测独立展示', () => {
  const card = planCardData(draft, data(), now)
  assert.equal(card.filename,'逐影京津冀-20280301-0030.png')
  assert.equal(card.name,spot.name)
  assert.equal(card.time,'2028-03-01 00:30')
  assert.equal(card.issued,'2028-02-29 16:15')
  assert.equal(card.targetAz,0)
  assert.equal(card.sunAz,0)
  const text = content(card)
  for (const fragment of ['日出 06:32','日落 18:21','太阳被地形遮挡','目标方位约 0.0°',
    '月亮方位 265.0°','日景指数 0 分','云量 0%','气温 0°C','阵风 缺测','小时降水 0 mm',
    '整点缺测项未计入评分 · 阵风','时段缺测项未计入评分 · 降水量','87 分',
    'Open-Meteo 缓存','2028-02-29 16:00 获取','2028-02-29 17:00 到期','实际站位与海拔'])
    assert.ok(text.includes(fragment),fragment)
  assert.match(content(planCardData({...draft,theme:'星空'},data(),now)),/星空指数 76 分/)
})

test('有本地测量值时取景器和导出沿用同一椭球方位，无目标不引用测量数据', () => {
  const measured = {...draft,height:200,measurement:{azimuth:123.0131,elevation:4.1089,status:'unknown'}}
  const card = planCardData(measured,data(),now)
  assert.equal(card.targetAz,123.0131)
  assert.match(content(card),/目标方位 123.0°（WGS84 椭球）/)
  assert.match(content(card),/顶部仰角 4.11°/)
  assert.match(content(card),/目标通视待核对/)
  assert.equal(planCardData({...measured,target:null},data(),now).targetAz,null)
})

test('拍摄卡保留选定的目标离地高度，月心遮挡与地平线下分开说明', () => {
  const sample = elevation => planCardData({...draft,height:200},
    {...data(),moonTrack:{start:iso(ms),step_seconds:300,scale:1,points:[120,elevation,121,elevation]}},now)
  const low = sample(2)
  assert.equal(low.moonAz,120)
  assert.match(content(low),/目标离地 200 米/)
  assert.match(content(low),/山脊遮挡月心/)
  assert.match(content(sample(-5)),/月心在地平线下/)
  assert.match(content(sample(8)),/月心高于山脊/)
})

test('预报到期、来源异常、示例、缺少整点或时效均不导出天气和分数', () => {
  const cases = [undefined, ...['offline','sample','loading','stale'].map(source => ({...data(), source})),
    {...data(), fallback:true}, {...data(), expires:now}, {...data(), meta:{}}, {...data(), hours:new Map()},
    {...data(), meta:{fetched_at:iso(now+minute), expires_at:iso(now+hour)}},
    {...data(), meta:{fetched_at:iso(start), expires_at:iso(now)}},
    {...data(), hours:new Map([[ms-30*minute,{source:'sample',score_day:91}]])}]
  for (const forecast of cases) {
    const text = content(planCardData(draft, forecast, now))
    assert.doesNotMatch(text, /\d+ 分|指数|参考时段|云量|km\/h|NaN|undefined/)
    assert.match(text, /日出 \d\d:\d\d/)
  }
  const expired = content(planCardData(draft, data(), start+hour))
  assert.match(expired, /过期/)
  assert.doesNotMatch(expired, /\d+ 分/)
})

test('拍摄卡保留原站位通行限制和查证日期，移动站位后不复用旧资料', () => {
  const reviewed = {...spot,field_notes:{
    spot_id:spot.id,lng:spot.lng,lat:spot.lat,reviewed_on:'2026-12-23',
    site_review:{status:'有冲突',checked:'2026-12-22',station_note:'待定位',
      target_note:'目标待确认',access_note:'通行许可待核实，请勿擅自进入。',terrain:null},
  }}
  const card = current => content(planCardData({...draft,spot:current},data(),now))
  assert.match(card(reviewed),/站位冲突.*2026-12-22 查证.*通行许可待核实，请勿擅自进入。/s)
  for (const patch of [{lng:115},{is_custom:true},{temporary:true}])
    assert.doesNotMatch(card({...reviewed,...patch}),/站位冲突|2026-12-22 查证|通行许可待核实/)
  assert.match(card({...spot,id:20,lng:117.3,lat:40.25,region:'天津'}),/档案归入天津.*简化边界图.*北京/)
})

test('示例天气默认隐藏，开启后拍摄卡标明示例但不导出模拟分数', () => {
  const sample = {...data(),source:'sample'}
  const text = showDemo => content(planCardData({...draft,showDemo},sample,now))
  assert.match(text(false),/暂无有效预报，仅供天文规划/)
  assert.doesNotMatch(text(false),/示例天气/)
  assert.match(text(true),/示例天气，仅供天文规划/)
  assert.doesNotMatch(text(true),/云量|指数|\d+ 分/)
})

test('自建名称、任意目标文本、文件、坐标及私人对比项不进入导出，局部缺少地形时不声称可见', t => {
  t.mock.method(globalThis,'fetch',() => assert.fail('生成卡片不得请求网络'))
  const privateSpot = {...spot,is_custom:true,name:'私人站位',photo:{file:'PRIVATE.JPG'}}
  const card = planCardData({...draft,spot:privateSpot}, {...data(),terrain:null},now)
  assert.equal(card.name,'自选机位')
  assert.doesNotMatch(JSON.stringify(card), /私人|PRIVATE|手选目标名|115\.512345|39\.981234|40\.125467/)
  assert.match(content(card),/暂无太阳遮挡估算/)
  assert.equal(globalThis.fetch.mock.callCount(),0)
  for (const point of [null,spot,{...target,approximate:true}]) {
    const fallback = planCardData({...draft,target:point},null,now)
    assert.equal(fallback.targetAz,null)
    assert.match(content(fallback), /平地近似/)
  }
})

test('仅有明确拍摄方向且镜头配置有效时导出画幅、构图及实际焦距', () => {
  const lens = {focal:400,crop:1.5,portrait:true}
  const text = values => content(planCardData({...draft,lens,...values},data(),now))
  assert.match(text({}),/APS-C.*竖构图.*焦距 400 mm/)
  assert.match(text({lens:{focal:14,crop:1,portrait:false}}),/全画幅.*横构图.*焦距 14 mm/)
  for (const values of [
    {target:null}, {target:spot}, {target:{...target,approximate:true}}, {lens:null}, {lens:undefined},
    ...[{focal:13},{focal:401},{focal:'35'},{focal:50.5},{crop:1.6},{portrait:'false'}]
      .map(patch => ({lens:{...lens,...patch}})),
  ]) assert.doesNotMatch(text(values),/全画幅|APS-C|构图|焦距/)
})

// 按中文全角字宽模拟 Canvas 文本测量，验证每一行的绘制范围和标题完整性。
function recordingCanvas() {
  const text = []
  const ctx = {
    measureText(value) { return {width:Array.from(value).length * Number(this.font.match(/(\d+)px/)[1])} },
    fillText(value,x,y) { text.push({value,x,y,width:this.measureText(value).width}) },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {}, fillRect() {},
  }
  return {getContext:() => ctx, text}
}

test('中文字、连续长英文按实测宽度换行，画布随内容变高且罗盘和文字均在边界内', () => {
  const regular = recordingCanvas()
  drawPlanCard(regular, planCardData(draft,data(),now))
  assert.equal(regular.width,1080)
  for (const name of ['山'.repeat(120),'A'.repeat(120)]) {
    const canvas = recordingCanvas()
    drawPlanCard(canvas,planCardData({...draft,spot:{...spot,name}},data(),now))
    assert.ok(canvas.height > regular.height)
    assert.equal(canvas.text.filter(p => p.value.startsWith(name[0])).map(p => p.value).join(''),name)
    for (const row of canvas.text) {
      assert.ok(row.x >= 0 && row.x + row.width <= canvas.width,row.value)
      assert.ok(row.y > 0 && row.y + 25 < canvas.height,row.value)
    }
  }
})
