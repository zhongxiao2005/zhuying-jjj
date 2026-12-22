import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sortedSpots } from '../src/catalog.js'
import { parseForecast, weatherAt } from '../src/forecast.js'
import { gapLabel, missingInputs, penaltyText } from '../src/scoreInputs.js'
import { hour, minute } from '../src/time.js'

const start = Date.parse('2026-12-22T01:00:00+08:00')
const iso = mins => new Date(start + mins * minute).toISOString()
const factors = { precipitation_penalty:0, gust_penalty:0, moon_penalty:4 }
const zero = { precipitation:0, precipitation_probability:0, wind_gusts:0 }

test('实测零值计入分数，降水与阵风缺测时明确显示未计', () => {
  assert.deepEqual(missingInputs(zero), [])
  assert.equal(penaltyText(factors, []), '降水 −0 · 阵风 −0 · 星空月光 −4')
  const missing = missingInputs({ precipitation:null, wind_gusts:undefined })
  assert.equal(gapLabel(missing), '降水量、降水概率、阵风')
  assert.equal(penaltyText(factors, missing), '降水 未计 · 阵风 未计 · 星空月光 −4')
  assert.equal(gapLabel(['temperature','relative_humidity','unknown']), '')
  assert.equal(gapLabel('precipitation'), '')
})

test('仅一种降水数据可用时标明扣分依据，旧缓存缺项和服务端标注均保留', () => {
  const adjusted = { ...factors, precipitation_penalty:9 }
  assert.match(penaltyText(adjusted,['precipitation']),/降水 −9（仅按概率）/)
  assert.match(penaltyText(adjusted,['precipitation_probability']),/降水 −9（仅按降水量）/)
  const forecast = parseForecast({source:'cache', days:[], hourly:[
    {...zero,time:iso(0),score_factors:{...factors,missing_inputs:['wind_gusts']}},
    {...zero,time:iso(60),precipitation:null},
    {...zero,time:iso(120),score_factors:{...factors,missing_inputs:[]}},
  ]}, start)
  const gaps = offset => weatherAt({},start + offset*hour,forecast).missingInputs
  assert.deepEqual(gaps(0),['wind_gusts'])
  assert.deepEqual(gaps(1),['precipitation'])
  assert.deepEqual(gaps(2),[])
})

test('整点榜单与出行窗口各自判定缺测，过期预报同时撤下缺测标记和分数', () => {
  const spot = {id:1,themes:['日出']}
  const visible = {start:iso(10),end:iso(12),terrain_status:'visible',visible_minutes:2,
    midpoint:iso(11),score:49,missing_inputs:['wind_gusts']}
  const sunrise = {...visible,score:68,missing_inputs:['precipitation_probability'],visible_window:visible}
  const report = {start:iso(0),items:[{id:1,day:[76,0],expires_at:iso(5),
    missing_inputs:[['precipitation'],[]],windows:{sunrise}}]}
  const row = (mode,ms=start,filter='',now=start) =>
    sortedSpots([spot],report,ms,mode,now,start,filter)[0]
  assert.equal(row('day').gap,'降水量')
  assert.equal(row('day',start+hour).gap,'')
  assert.equal(row('sunrise').gap,'降水概率')
  assert.equal(row('sunrise',start,'visible').gap,'阵风')
  assert.equal(row('day', start,'',start+5*minute).gap,'')
  assert.equal(row('day', start,'',start+5*minute).score,null)
})
