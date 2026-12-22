import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import { reviewedNotes } from '../src/preview/fieldNotes.js'
import { framingHint, guideSources } from '../src/shootingGuide.js'
import { minute } from '../src/time.js'

const start = '2026-12-22T08:04:00+08:00'
const ms = Date.parse(start)
const track = (points, step_seconds = 60) => ({ start, step_seconds, points, scale: 1 })

test('旧攻略使用默认来源名，多来源按录入顺序展示并去重', () => {
  const source = 'https://example.org/guide'
  const extra = {url:'https://example.org/开放公告',label:'管理方公告'}
  assert.deepEqual(guideSources({source}),[{url:source,label:'攻略来源'}])
  const guide = {source,source_label:' 景区说明 ',additional_sources:[
    {url:source,label:'重复'},extra,{...extra,url:encodeURI(extra.url)},
  ]}
  assert.deepEqual(guideSources(guide),[{url:source,label:'景区说明'},extra])
})

test('无效来源不生成链接，不影响同条攻略里的其他证据', () => {
  const allowed = {url:'https://example.org/notice?lang=zh&year=2026',label:'开放通知'}
  const malformed = [
    'javascript:alert(1)','//example.org','https:///example.org','https://bad host/',
    'https://example.org/a\nhttps://example.org/b','https://example.org\\@other.org/',
    'https://user:pass@example.org', 'http://localhost:5173/','https://example.local/',
  ]
  assert.deepEqual(guideSources({source:'file:///test',additional_sources:[
    ...malformed.map(url => ({url,label:'不可信'})),null,{}, {url:allowed.url,label:' '},allowed,
  ]}),[allowed])
  assert.deepEqual(guideSources({additional_sources:'格式错误'}),[])
  assert.deepEqual(guideSources(null),[])
})

test('切换机位、站位变化或撤下攻略后不再展示旧来源', () => {
  const spot = {id:9,lng:114.83,lat:39.98}
  const guide = {source:'https://example.org/9', additional_sources:[{url:'https://example.org/9/info',label:'景区说明'}]}
  const notes = {spot_id:9,lng:spot.lng,lat:spot.lat,reviewed_on:'2026-12-22',guide}
  const selected = ref({...spot,field_notes:notes})
  const links = computed(() => guideSources(reviewedNotes(selected.value)?.guide))
  assert.equal(links.value.length,2)
  selected.value.id = 1
  assert.deepEqual(links.value,[])
  selected.value = {...spot,lat:40,field_notes:notes}
  assert.deepEqual(links.value,[])
  selected.value = {...spot,field_notes:{...notes,guide:{source:'https://example.org/new'}}}
  assert.deepEqual(links.value,[{url:'https://example.org/new',label:'攻略来源'}])
  selected.value.field_notes = null
  assert.deepEqual(links.value,[])
})

test('按选中分钟和地形给取景参考，不用默认目标或示例光线填空', () => {
  const forecast = {
    source:'sample',
    sunTrack:track([270, 8, 271, 11]),
    terrain:{ angles:[10, 10, 10, 10], open_horizon_deg:0 },
  }
  assert.match(framingHint(ms, forecast), /270°.*山体挡住/)
  assert.match(framingHint(ms + minute, forecast), /若有直射光.*1° 或 181°/)
  assert.match(framingHint(ms + 2 * minute, forecast), /缺少/)
  assert.match(framingHint(ms, null), /缺少/)
  assert.match(framingHint(ms, {source:'sample', hours:new Map()}), /缺少/)
})

test('区分暮光、深夜月亮方位和轨迹缺失', () => {
  const forecast = { sunTrack:track([359.8,-5]) }
  assert.match(framingHint(ms, forecast), /0°.*剪影/)
  forecast.sunTrack = track([100,-18])
  assert.match(framingHint(ms, forecast), /缺少月亮轨迹/)
  forecast.moonTrack = track([234, 20], 300)
  assert.match(framingHint(ms, forecast), /月亮方位约 234°/)
  forecast.moonTrack = track([234, -4], 300)
  assert.match(framingHint(ms, forecast), /月心预计在地平线下/)
})
