import test from 'node:test'
import assert from 'node:assert/strict'
import { fyLegend, fyReading, fyTexture, isFyFrame, sampleFy } from '../src/fy4b.js'
import { cloudLayer } from '../src/cloudLayer.js'

function frame() {
  return { width:168, height:160, col0:1530, row0:336,
    mask:new Uint8Array(168*160).fill(4), top:new Uint16Array(168*160) }
}
const index = (row,col) => (row-336)*168 + col-1530

test('风云四号 105°E 全盘标称投影按最近原生像元采样，不翻转南北或平移半格', () => {
  const f = frame()
  // 分别以 105°E 静止卫星投影独立计算，行列从零开始。
  for (const [lng,lat,row,col,top] of [
    [116.4,39.9,403.16944,1605.36346,1000],
    [114.83,39.98,400.98212,1573.65151,2420],
    [116,38.9,421.54117,1601.01265,109],
    [119.59,39.94,404.21293,1668.27543,20000],
  ]) {
    const i = index(Math.round(row), Math.round(col))
    f.mask[i] = 0
    f.top[i] = top
    assert.deepEqual(sampleFy(f,lng,lat),{mask:0,top})
  }
  for (const p of [[null,39],[116,NaN],[105,0],[95,39],[-63,39],[116,91]]) {
    assert.equal(sampleFy(f,...p),null)
  }
})

test('云顶米数无损分高低字节，分类不转成百分数，无效和未采用均不报零米', () => {
  const f = frame()
  f.mask.set([0,0,0,1,2,3,4])
  f.top.set([1,20000,0])
  assert.ok(isFyFrame(f))
  const pixels = fyTexture(f)
  assert.deepEqual([...pixels.slice(0,28)], [
    0,0,1,255, 0,78,32,255, 0,0,0,255, 1,0,0,255, 2,0,0,255, 3,0,0,255, 4,0,0,255,
  ])
  assert.equal(fyReading({mask:0,top:20000}),'有云 · 云顶 20000 米')
  assert.match(fyReading({mask:0,top:0}),/暂无可靠云顶/)
  assert.match(fyReading({mask:1,top:0}),/可能有云/)
  assert.equal(fyReading({mask:2,top:0}),'可能晴空')
  assert.equal(fyReading({mask:3,top:0}),'晴空')
  assert.equal(fyReading({mask:4,top:0}),'无有效观测')
  assert.equal(fyReading(null),'无有效观测')
  assert.equal(fyLegend('fyMask')[3][0],'transparent')
  assert.equal(fyLegend('fyTop').length,6)
  assert.deepEqual(fyLegend('ir'),[])
})

test('错误裁片、缺项、错配和无效数值都被拒绝', () => {
  const f = frame()
  for (const patch of [{row0:335},{col0:1531},{width:167},{height:161},{mask:[]},{top:null}]) {
    assert.equal(sampleFy({...f,...patch},116.4,39.9),null)
    assert.throws(() => fyTexture({...f,...patch}),/风云四号/)
  }
  const i = index(403,1605)
  const raw = {...f, mask:[...f.mask], top:[...f.top]}
  for (const [mask,top] of [[0,-999],[0,65535],[0,1.5],[0,null],[2,1500],[4,1],[5,0],[null,0]]) {
    raw.mask[i] = mask
    raw.top[i] = top
    assert.equal(isFyFrame(raw),false)
    assert.equal(sampleFy(raw,116.4,39.9),null)
  }
})

test('两种风云图层共享一张最近邻纹理，回到红外恢复线性过滤，拒绝跨时次混合', () => {
  const filters = [], channels = [], errors = []
  const gl = new Proxy({
    NEAREST:9728, LINEAR:9729, TEXTURE_MIN_FILTER:10241, TEXTURE_MAG_FILTER:10240,
    createTexture: () => ({}), getUniformLocation: (_,name) => name,
    getShaderParameter: () => true, getProgramParameter: () => true,
    texParameteri(_,param,value) {
      if (param === this.TEXTURE_MIN_FILTER || param === this.TEXTURE_MAG_FILTER) filters.push(value)
    },
    uniform1i(name,value) { if (name === 'channel') channels.push(value) },
  },{get:(target,key) => target[key] ?? (() => {})})
  const layer = cloudLayer([], error => errors.push(error))
  layer.onAdd({getZoom:()=>7, getTerrain:()=>null, triggerRepaint() {}},gl)
  const draw = (kind,a,b=a,mix=0) => {
    layer.update({layer:kind,a,b,mix,opacity:.8})
    layer.render(gl,{defaultProjectionData:{}})
  }
  const f = frame()
  draw('fyMask',f)
  draw('fyTop',f)
  draw('ir',{width:2,height:2,bounds:[113,36,119,42],ir:[1,2,3,4]})
  assert.deepEqual(filters,[gl.NEAREST,gl.NEAREST,gl.LINEAR,gl.LINEAR])
  assert.deepEqual(channels,[5,6,-1])
  assert.deepEqual(errors,[])
  draw('fyMask',f,frame(),.4)
  assert.equal(errors.length,1)
  layer.onRemove(null,gl)
})
