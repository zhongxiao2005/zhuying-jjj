import { MercatorCoordinate } from 'maplibre-gl'

// 在墨卡托平面上细分，细分点严格落在裁切线段上，间距不超过概览 DEM 的一格。
const cells = 256 * 2 ** 7
const stride = 6 * 4 // 两个三角形，每个顶点为 x、y、高程、带符号亮度。
function samples(ring) {
  const points = []
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i-1], b = ring[i]
    const dx = b.x-a.x, dy = b.y-a.y
    const count = Math.ceil(Math.hypot(dx,dy) * cells)
    for (let k = 0; k < count; k++) {
      const x = a.x + dx*k/count, y = a.y + dy*k/count
      points.push({ x, y, ll:new MercatorCoordinate(x,y).toLngLat() })
    }
  }
  return points
}

export function terrainWall(rim) {
  const rings = rim.map(samples)
  // 每个外环单独闭合，主陆与海岛之间没有连接边。首个三角形只用于限制瓦片裙边深度。
  const count = rings.reduce((n, ring) => n + ring.length, 0)
  const vertices = new Float32Array(count*stride + 12)
  const clip = vertices.subarray(0,12)
  clip.set([0.7,0.26,0,0, 0.7,0.76,0,0, 1.2,0.26,0,0])
  let offset = clip.length
  function vertex(p, height, light) {
    vertices[offset++] = p.x
    vertices[offset++] = p.y
    vertices[offset++] = height
    vertices[offset++] = light
  }
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i+1)%ring.length]
      const dx = b.x-a.x, dy = b.y-a.y
      const shade = 0.92 + 0.08 * (0.5*dx-0.86*dy) / Math.hypot(dx,dy)
      vertex(a,0,shade)
      vertex(b,0,shade)
      // 以亮度符号区分顶边与底边，保留低于海平面的真实地表。
      vertex(a,0,-shade)
      vertex(a,0,-shade)
      vertex(b,0,shade)
      vertex(b,0,-shade)
    }
  }
  function update(terrain) {
    // queryTerrainElevation 在可见瓦片缺 DEM 时还会取其他层级。
    // 此处须和实际渲染的地表一致，缺块时为 0，返回值已计入显示倍率。
    let i = clip.length
    for (const ring of rings) {
      const first = i
      for (const p of ring) {
        const height = terrain.getDrawnElevationForLngLat(p.ll) ?? 0
        const previous = i === first ? first+(ring.length-1)*stride : i-stride
        // 同一点是本段的起点、上一段两个三角形的终点，只查一次 DEM。
        vertices[i+2] = vertices[previous+6] = vertices[previous+18] = height
        i += stride
      }
    }
    return vertices
  }
  return { clip, update }
}
