import assert from 'node:assert/strict'
import test from 'node:test'
import { labelScheduler, terrainAngle } from '../src/terrainView.js'

test('局部视角切回三维保留正俯视和旋转角，只在没有三维记录时取默认角度', () => {
  assert.deepEqual(terrainAngle(), { pitch: 46, bearing: 0 })
  for (const pitch of [0, 0.5, 60, 72]) {
    const map = { getPitch: () => pitch, getBearing: () => -37.5 }
    assert.deepEqual(terrainAngle(map), { pitch, bearing: -37.5 })
  }
})

test('连续旋转结束后即使没有瓦片加载也重排一次标注，平移和卸载取消旧排程', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let layouts = 0
  const labels = labelScheduler(() => { layouts++ })
  for (let i = 0; i < 10; i++) {
    labels.moveEnd({ orbit: true })
    t.mock.timers.tick(16)
  }
  assert.equal(layouts, 0)
  t.mock.timers.tick(100)
  assert.equal(layouts, 1)
  labels.moveEnd({ orbit: true })
  labels.moveEnd({})
  assert.equal(layouts, 2)
  t.mock.timers.tick(100)
  assert.equal(layouts, 2)
  labels.moveEnd({ orbit: true })
  labels.cancel()
  t.mock.timers.tick(100)
  assert.equal(layouts, 2)
})
