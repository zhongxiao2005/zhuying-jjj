import assert from 'node:assert/strict'
import test from 'node:test'
import { labelScheduler, terrainAngle, overviewCamera, rim } from '../src/terrainView.js'
import { regionAt } from '../src/regionalLayers.js'
import { beijing } from '../src/beijing.js'
import { MercatorCoordinate } from 'maplibre-gl'

test('北京全貌在手机和桌面均以市内为中心，二维和三维市界均在可见视口内', () => {
  assert.deepEqual(rim.map(r=>r.map(v=>v.ll)),beijing.geometry.coordinates.map(([ring])=>ring))
  for (const [w,h] of [[320,640],[390,844],[844,390],[1366,768],[1680,940],[1920,1080],[2560,1440]]) {
    const map = {getContainer:()=>({clientWidth:w,clientHeight:h}),getVerticalFieldOfView:()=>29}
    for (const terrain of [false,true]) {
      const {center,zoom,pitch,bearing} = overviewCamera(map,terrain)
      assert.equal(regionAt(center.lng,center.lat),'北京')
      assert.equal(pitch>0,terrain)
      const origin = MercatorCoordinate.fromLngLat(center)
      const rad = Math.PI/180, theta = bearing*rad, scale = 512*2**zoom
      const focal = h/(2*Math.tan(rad*29/2))
      // 独立把顶点投影回屏幕，确保全貌和时间轴之间有空间。
      const points = rim[0].map(({x,y})=>{
        const dx = (x-origin.x)*scale, dy = (y-origin.y)*scale
        const px = dx*Math.cos(theta)+dy*Math.sin(theta)
        const py = dy*Math.cos(theta)-dx*Math.sin(theta)
        const factor = focal/(focal-py*Math.sin(pitch*rad))
        return [w/2+factor*px,h/2+factor*py*Math.cos(pitch*rad)]
      })
      assert.ok(points.every(([x,y])=>x>0 && x<w && y>60 && y<h-90))
      const xs = points.map(p=>p[0]), ys = points.map(p=>p[1])
      assert.ok(Math.max(...xs)-Math.min(...xs)>0.45*w || Math.max(...ys)-Math.min(...ys)>0.2*h)
    }
  }
})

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
