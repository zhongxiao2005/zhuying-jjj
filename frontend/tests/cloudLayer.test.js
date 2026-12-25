import test from 'node:test'
import assert from 'node:assert/strict'
import { MercatorCoordinate } from 'maplibre-gl'
import regions from '../src/preview/regions.json' with { type:'json' }
import { cloudLayer, cloudPixels, cloudTriangles, cloudZoomLimit } from '../src/cloudLayer.js'

const grid = {width:3, height:2, bounds:[113,36,119,42]}
const ir = { ...grid, ir:[0,64,128,192,224,255] }
const forecast = {
  ...grid, total:[100,0,0,0,0,0], low:[50,0,0,0,0,0],
  mid:[40,0,0,0,0,0], high:[80,0,0,0,0,0],
}

test('西北到东南按格心配准，红外强弱保留原始字节，云量各层独立', () => {
  const {bytes, axis:[sx,sy,ox,oy]} = cloudPixels(ir)
  const close = (a,b) => assert.ok(Math.abs(a - b) < 1e-10)
  close(113*sx+ox,1/6)
  close(119*sx+ox,5/6)
  close(42*sy+oy,1/4)
  close(36*sy+oy,3/4)
  assert.deepEqual([...bytes.filter((_,i) => i%4===0)],ir.ir)
  assert.deepEqual([...cloudPixels(forecast).bytes.slice(0,4)], [255,128,102,204])
})

test('云图格点缺测、越界、维度错误不会变为晴空', () => {
  for (const frame of [
    {...ir, bounds:[119,36,113,42]}, {...ir, width:0}, {...ir, ir:[1,2]},
    {...ir, ir:[0,0,0,0,0,null]}, {...forecast, low:[0,0,0,0,-1,101]},
  ]) assert.throws(() => cloudPixels(frame), /云图/)
})

const rim = regions.features[3].geometry.coordinates.map(([ring]) => ring.map(ll => MercatorCoordinate.fromLngLat(ll)))
test('云区精确沿京津冀独立多边形剖分，不连通海岛或扩展为矩形', () => {
  const vertices = cloudTriangles(rim)
  const polygons = rim.map(ring => cloudTriangles([ring]))
  assert.deepEqual(vertices, new Float32Array(polygons.flatMap(v => [...v])))
  for (const [i,ring] of rim.entries()) {
    let area = 0
    for (let j=1; j<ring.length; j++) area += ring[j-1].x*ring[j].y - ring[j-1].y*ring[j].x
    const triangles = polygons[i]
    let sum = 0
    for (let j=0; j<triangles.length; j+=6) {
      const [x,y,u,v,p,q] = triangles.subarray(j,j+6)
      sum += Math.abs((u-x)*(q-y)-(v-y)*(p-x))
    }
    assert.ok(sum > 0 && Math.abs(sum / Math.abs(area) - 1) < 0.01)
  }
})

test('三维按地形瓦片渲染，二维按地图投影，回放只上传换入帧，近景不绘制', () => {
  let uploads = 0, released = 0, zoom = 7, terrain = {exaggeration:7}
  const tiles = [], channels = []
  const gl = new Proxy({
    createTexture: () => ({}), getUniformLocation: (_,name) => name,
    getShaderParameter: () => true, getProgramParameter: () => true,
    texImage2D: () => uploads++, deleteTexture: () => released++,
    uniform1i: (name,value) => { if (name === 'channel') channels.push(value) },
    uniform3f: (name,...values) => { if (name === 'tile') tiles.push(values) },
  }, {get: (gl,key) => gl[key] ?? (() => {})})
  const clouds = cloudLayer(rim, assert.fail)
  clouds.onAdd({getZoom:()=>zoom, getTerrain:()=>terrain, getCenter:()=>[116,39], triggerRepaint() {}},gl)
  const draw = (layer, a, b, mix = 0) => {
    const previous = clouds.terrainTileRevision
    clouds.update({layer, a, b, mix, opacity:0.65})
    assert.ok(clouds.terrainTileRevision > previous)
    clouds.render(gl, {defaultProjectionData:{}})
    if (terrain) clouds.renderToTerrainTile(gl, {tileID:{canonical:{x:104,y:48,z:7}}})
  }
  draw('ir',ir,ir)
  draw('ir',ir,ir)
  assert.equal(uploads,1)
  assert.deepEqual(tiles, [[104,48,128],[104,48,128]])
  const second = {...forecast}, third = {...forecast}
  draw('layers',forecast,second,0.4)
  assert.deepEqual(channels,[-1,-1,4], '红外和三层混色每帧各只绘制一次')
  draw('high',forecast,second,0.6)
  draw('mid',second,third)
  assert.equal(uploads,4)
  terrain = null
  draw('layers',second,third)
  assert.deepEqual(tiles.at(-1),[0,0,0])
  assert.deepEqual(channels.slice(-3),[3,2,4])
  zoom = cloudZoomLimit
  tiles.length = 0
  draw('ir',ir,ir)
  assert.equal(tiles.length,0)
  clouds.onRemove(null,gl)
  assert.equal(released,2)
})
