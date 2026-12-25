import { mesh } from './glMesh.js'
import earcut from 'earcut'
import { MercatorCoordinate } from 'maplibre-gl'
import { rim } from './terrainView.js'
import { terrainWall } from './terrainWall.js'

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
  let wall, matrix, unit, floor, limit, map, coverage
  const model = terrainWall(rim)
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
          float z = v.w == 0.0 ? minHeight : (v.w < 0.0 ? -bottom : v.z);
          gl_Position = matrix * vec4(v.xy,z * unit,1.0);
          // 仅给底边少量深度偏移，防止瓦片接缝处的裙边透出；顶边与地表深度一致。
          if (v.w < 0.0) gl_Position.z -= 0.0001 * gl_Position.w;
          tone = vec2(z / bottom,abs(v.w));
        }`, `
        in vec2 tone;
        out vec4 color;
        void main() {
          float t = smoothstep(-1.0,0.6,tone.x);
          vec3 earth = mix(vec3(0.085,0.135,0.18),vec3(0.28,0.31,0.32),t);
          color = vec4(earth * tone.y, 1.0);
        }`)
      matrix = wall.uniform('matrix')
      unit = wall.uniform('unit')
      floor = wall.uniform('bottom')
      limit = wall.uniform('minHeight')
      wall.upload(model.clip,4)
    },
    render(gl, {defaultProjectionData}) {
      const z = map.getZoom()
      const terrain = map.terrain
      if (!terrain || z >= 13 || map.getPitch() < 1) {
        coverage = null
        return
      }
      const meters = MercatorCoordinate.fromLngLat(map.getCenter()).meterInMercatorCoordinateUnits()
      const setView = () => {
        gl.uniformMatrix4fv(matrix, false, defaultProjectionData.mainMatrix)
        gl.uniform1f(unit, meters)
        // 沿海和采坑可能低于海平面，深度裁剪必须和高程用相同的显示倍率。
        gl.uniform1f(limit, -100 * terrain.exaggeration)
        gl.uniform1f(floor, Math.max(1,Math.min(11500, 21 / (512 * 2**z * meters)) * Math.min(1,10-z)))
      }
      // MapLibre 在 DEM 更新或可见瓦片集合改变时重建覆盖索引。
      // 使用同一代索引复用缓冲区，旋转时仅由 GPU 按三角形绕向剔除背面。
      const current = z < 10 && typeof terrain.getDrawnElevationForLngLat === 'function'
        ? terrain.getCoverageIndex?.() : null
      if (current !== coverage) {
        coverage = current
        if (current) wall.upload(model.update(terrain),4)
      }
      if (coverage) {
        wall.draw(() => {
          setView()
          gl.enable(gl.CULL_FACE)
          // 外环的经纬度逆时针，墨卡托 y 向南，朝外切面的屏幕绕序为顺时针。
          gl.frontFace(gl.CW)
          gl.cullFace(gl.BACK)
        },3)
        gl.frontFace(gl.CCW)
        gl.disable(gl.CULL_FACE)
      }
      // 保留已绘制的切面深度，让瓦片裙边只在内部补缝，不能穿到模型外侧。
      gl.colorMask(false,false,false,false)
      wall.draw(setView,0,3)
      gl.colorMask(true,true,true,true)
    },
    onRemove() {
      coverage = map = null
      wall.dispose()
    },
  }
}

export function addTerrainEdge(map) {
  map.addLayer(sides(), 'ground')
  // 省界外半个线宽也要裁掉，避免落在瓦片裙边上拉成长线。
  map.addLayer(cutout(), 'aim')
}
