import assert from 'node:assert/strict'
import test from 'node:test'
import { frameGeometry, projectDirection } from '../src/framing.js'

const target = { bearing:0, elevation:0, distance:1000, focal:50 }
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' ≠ ' + expected)
const project = (camera, azimuth, elevation) => projectDirection(camera, { azimuth, elevation })

test('全画幅 50 mm 水平视角及 1 km 处覆盖宽高，竖构图交换两轴', () => {
  const camera = frameGeometry(target)
  close(camera.fov, 39.597752709)
  close(camera.vertical, 26.99146656)
  close(camera.width, 720)
  close(camera.height, 480)
  close(camera.horizonY, 0.5)
  const portrait = frameGeometry({...target, portrait:true})
  close(portrait.fov, camera.vertical)
  close(portrait.vertical, camera.fov)
  close(portrait.width, camera.height)
  close(portrait.height, camera.width)
})

test('APS-C 1.5× 的 50 mm 与全画幅 75 mm 视场相同，长焦收窄', () => {
  const crop = frameGeometry({...target, crop:1.5})
  const equivalent = frameGeometry({...target, focal:75})
  close(crop.width, equivalent.width)
  close(crop.fov, equivalent.fov)
  close(crop.vertical, equivalent.vertical)
  const wide = frameGeometry({...target, focal:14})
  const tele = frameGeometry({...target, focal:400})
  assert.ok(tele.fov < crop.fov && crop.fov < wide.fov)
  assert.ok(project(wide, 10, 0).inside)
  assert.equal(project(tele, 10, 0).position, '画外 · 右方')
})

test('任意仰角时同向目标居中，跨北、画框边缘及背向投影', () => {
  const camera = frameGeometry({...target, bearing:359, elevation:60})
  close(camera.width, 1440)
  const center = project(camera, 359, 60)
  close(center.x, 0.5)
  close(center.y, 0.5)
  assert.ok(project(camera, 3, 60).x > 0.5)
  assert.ok(project(camera, 355, 60).x < 0.5)
  close(project(camera, 359, 60 + camera.vertical / 2).y, 0)
  close(project(camera, 359, 60 - camera.vertical / 2).y, 1)
  assert.equal(project(camera, 359, 80).position, '画外 · 上方')
  assert.equal(project(camera, 359, 0).position, '画外 · 下方')
  assert.equal(project(camera, 179, -60).position, '画外 · 侧后方')
  const level = frameGeometry(target)
  close(project(level, level.fov / 2, 0).x, 1)
  close(project(level, 360 - level.fov / 2, 0).x, 0)
  assert.equal(project(level, 90, 0).inside, false)
  assert.equal(project(level, 318, 23).position, '画外 · 左上方')
  assert.equal(project(level, 42, -23).position, '画外 · 右下方')
})

test('透视投影取正切，地平线随仰角下降且在不同方位保持水平', () => {
  const camera = frameGeometry({...target, elevation:10, focal:14})
  assert.ok(camera.horizonY > 0.5)
  for (const az of [0, 30, 340]) close(project(camera, az, 0).y, camera.horizonY)
  const level = frameGeometry({...target, focal:14})
  close(project(level, 45, 0).x, 0.5 + 14 / 36)
  close(project(level, 45, 15).y, 0.5 - Math.tan(Math.PI / 12) * Math.SQRT2 * 14 / 24)
})

test('缺失高程、无效距离与焦距不渲染，缺失天体轨迹不产生坐标', () => {
  for (const option of [{elevation:null}, {elevation:90}, {bearing:NaN}, {distance:0},
    {distance:Infinity}, {crop:2}, {focal:13}, {focal:401}, {focal:'35'}]) {
    assert.equal(frameGeometry({...target, ...option}), null)
  }
  const camera = frameGeometry(target)
  assert.equal(projectDirection(camera, null), null)
  assert.equal(project(camera, 0, 91), null)
  assert.equal(project(camera, NaN, 0), null)
  assert.equal(project(null, 0, 0), null)
})
