import { test } from 'node:test'
import assert from 'node:assert/strict'
import { moonPlan } from '../src/moonPlan.js'
import { hour, minute } from '../src/time.js'

const base = Date.parse('2026-12-31T23:39:00+08:00')
const instant = m => new Date(base+m*minute).toISOString()
test('无月黑夜不拆跨年，从实际起点裁切，单分钟仍可选，末端月升落跳转有界', () => {
  const {windows,events} = moonPlan({
    darkWindows:[{start:instant(-10),end:instant(41)},{start:instant(2880),end:instant(2881)},
      {start:instant(-60),end:instant(-1)}],
    moonEvents:[{kind:'set',time:instant(-10)},{kind:'rise',time:instant(42)},
      {kind:'set',time:instant(2880)},{kind:'rise',time:instant(2881)}]
  },base)
  assert.deepEqual(windows.map(w => w.label),['12月31日 23:39–01月01日 00:20','01月02日 23:39'])
  assert.deepEqual(windows.map(w => w.target),[base+20*minute,base+48*hour])
  assert.deepEqual(events.map(e => e.ms),[base+42*minute,base+48*hour])
})
test('无月黑夜不越过 2099 年末，旧预报没有月球轨迹时不编造', () => {
  const last = Date.parse('2099-12-31T23:59:00+08:00')
  const slot = {start:new Date(last-minute).toISOString(),end:new Date(last+hour).toISOString()}
  assert.equal(moonPlan({darkWindows:[slot]},last).windows[0].target,last)
  assert.deepEqual(moonPlan(null,base),{windows:[],events:[]})
})
