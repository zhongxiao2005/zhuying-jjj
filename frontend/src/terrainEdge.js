import { mesh } from './glMesh.js'
import earcut from 'earcut'
import { MercatorCoordinate } from 'maplibre-gl'
import { rim } from './terrainView.js'

// 侧面与地表共用墨卡托坐标。地表由 MapLibre 实际高程网格绘制，
// 底座只为展示剖切轮廓，不计入任何测高、选点或光影计算。
// 在地形瓦片缓存中清空区外像素，避免不透明的平面遮罩挡住模型侧面。
// 近景仍用原有矢量遮罩，避免高倍放大时浮点误差影响边界。
function cutout() {
  let shape, tile
  return {
    id: 'terrain-cut', type: 'custom', render() {},
    onAdd(map, gl) {
      shape = mesh(gl, `
        layout(location=0) in vec2 xy;
        uniform vec3 tile;
        void main() {
          vec2 pos = (xy * tile.z - tile.xy) * 2.0 - 1.0;
          gl_Position = vec4(pos.x, -pos.y, 0.0, 1.0);
        }`, 'out vec4 color; void main(){ color = vec4(0.0); }')
      tile = shape.uniform('tile')
      const vertices = [[0,0],[1,0],[1,1],[0,1]]
      const holes = []
      for (const ring of rim) {
        holes.push(vertices.length)
        for (const {x,y} of ring.slice(0,-1)) vertices.push([x,y])
      }
      const indices = earcut(vertices.flat(), holes)
      shape.upload(new Float32Array(indices.flatMap(i => vertices[i])), 2)
    },
    renderToTerrainTile(gl, {tileID}) {
      const {x,y,z} = tileID.canonical
      if (z > 11) return
      gl.disable(gl.BLEND)
      shape.draw(() => gl.uniform3f(tile, x,y,2**z))
    },
    onRemove() { shape.dispose() },
  }
}

function sides() {
  let wall, matrix, unit, floor, limit, map, dirty = true, built = false
  const refresh = e => { if (!e.orbit) dirty = true }
  const onTile = e => { if (e.sourceId === map.getTerrain()?.source) dirty = true }
  const ring = rim[0]
  // 首个三角形覆盖京津冀，只写深度，限制引擎自带的拼缝裙边向下延伸。
  const vertices = new Float32Array(((ring.length-1)*6 + 3) * 4)
  vertices.set([0.7,0.26,-2,0, 0.7,0.76,-2,0, 1.2,0.26,-2,0])
  function rebuild() {
    const heights = ring.map(p => Math.max(0,map.queryTerrainElevation(p.ll) ?? 0)+600)
    let i = 12
    function vertex(k, height, light) {
      vertices[i++] = ring[k].x
      vertices[i++] = ring[k].y
      vertices[i++] = height
      vertices[i++] = light
    }
    for (let j = 1; j < ring.length; j++) {
      const a = ring[j-1], b = ring[j]
      const dx = b.x-a.x, dy = b.y-a.y
      const shade = 0.86 + 0.16 * (0.5*dx-0.86*dy) / (Math.hypot(dx,dy) || 1)
      vertex(j-1,heights[j-1],shade)
      vertex(j,heights[j],shade)
      vertex(j-1,-1,shade)
      vertex(j-1,-1,shade)
      vertex(j,heights[j],shade)
      vertex(j,-1,shade)
    }
    wall.upload(vertices, 4)
    built = true
    dirty = false
  }
  return {
    id:'terrain-sides', type:'custom', renderingMode:'3d',
    onAdd(instance, gl) {
      map = instance
      wall = mesh(gl, `
        layout(location=0) in vec4 v;
        uniform mat4 matrix;
        uniform float unit, bottom, minHeight;
        out vec2 tone;
        void main() {
          float z = v.z == -2.0 ? minHeight : (v.z < 0.0 ? -bottom : v.z);
          gl_Position = matrix * vec4(v.xy,z * unit,1.0);
          tone = vec2(z / bottom,v.w);
        }`, `
        in vec2 tone;
        out vec4 color;
        void main() {
          float t = smoothstep(-1.0,0.85,tone.x);
          vec3 earth = mix(vec3(0.055,0.088,0.13),vec3(0.32,0.33,0.29),t);
          color = vec4(earth * tone.y, 1.0);
        }`)
      matrix = wall.uniform('matrix')
      unit = wall.uniform('unit')
      floor = wall.uniform('bottom')
      limit = wall.uniform('minHeight')
      wall.upload(vertices.subarray(0,12),4)
      map.on('terrain',refresh)
      map.on('sourcedata',onTile)
      map.on('moveend',refresh)
    },
    render(gl, {defaultProjectionData}) {
      const z = map.getZoom()
      const terrain = map.getTerrain()
      if (!terrain || z >= 13 || map.getPitch() < 1) return
      // 拖动和缩放中复用上一帧的地形侧壁，停止后按最新瓦片集中采样。
      if (dirty && z < 10 && (!built || !map.isMoving())) rebuild()
      const meters = MercatorCoordinate.fromLngLat(map.getCenter()).meterInMercatorCoordinateUnits()
      const setView = () => {
        gl.uniformMatrix4fv(matrix, false, defaultProjectionData.mainMatrix)
        gl.uniform1f(unit, meters)
        // 沿海和采坑可能低于海平面，深度裁剪必须和高程用相同的显示倍率。
        gl.uniform1f(limit, -100 * terrain.exaggeration)
        gl.uniform1f(floor, Math.max(1,Math.min(11500, 21 / (512 * 2**z * meters)) * Math.min(1,10-z)))
      }
      if (z < 10) {
        wall.draw(setView,3)
        gl.clear(gl.DEPTH_BUFFER_BIT)
      }
      // 裙边在瓦片内部补缝，在透明区外不得穿透到模型下方。
      gl.colorMask(false,false,false,false)
      wall.draw(setView,0,3)
      gl.colorMask(true,true,true,true)
    },
    onRemove() {
      map.off('terrain',refresh)
      map.off('sourcedata',onTile)
      map.off('moveend',refresh)
      wall.dispose()
    },
  }
}

export function addTerrainEdge(map) {
  map.addLayer(sides(), 'ground')
  map.addLayer(cutout(), 'borders')
}
