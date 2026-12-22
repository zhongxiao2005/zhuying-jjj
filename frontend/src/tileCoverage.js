import { GeoJSONVT } from '@maplibre/geojson-vt'
import regions from './preview/regions.json' with { type: 'json' }

// 影像、地形、坡面必须使用同一个京津冀外缘。跨省界仍按请求层级精确裁剪。
const index = new GeoJSONVT(regions.features[3], { maxZoom: 18, extent: 4096, buffer: 0, tolerance: 0.25 })
const inside = { full:true }

function coverage(z,x,y) {
  const tile = index.getTile(z,x,y)
  if (!tile?.features.length) return null
  const rings = tile.features[0].geometry
  if (tile.features.length === 1 && rings.length === 1 && rings[0].length === 5 &&
      new Set(rings[0].map(([u,v]) => u + ',' + v)).size === 4 &&
      rings[0].every(([u,v]) => (u===0 || u===4096) && (v===0 || v===4096))) return inside
  return tile
}

export function tileCoverage(z,x,y) {
  // geojson-vt 会一直保留细分节点。内陆整块和区外空块不必为每次放大生成新几何。
  if (z>12) {
    const parent = coverage(12,x >> (z-12),y >> (z-12))
    if (!parent || parent.full) return parent
  }
  return coverage(z,x,y)
}
