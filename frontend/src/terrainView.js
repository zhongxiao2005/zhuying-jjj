import { MercatorCoordinate } from 'maplibre-gl'
import regions from './preview/regions.json'

// 统一使用省界的实际顶点来计算取景和模型侧面，避免旋转后用矩形包围盒浪费空间。
export const rim = regions.features[3].geometry.coordinates.map(([ring]) =>
  ring.map(ll => ({ ll, ...MercatorCoordinate.fromLngLat(ll) })))

export function overviewCamera(map, terrain) {
  const { clientWidth: w, clientHeight: h } = map.getContainer()
  const portrait = w < h
  const pitch = terrain ? (portrait ? 43 : 61) : 0
  const bearing = terrain && !portrait ? -7 : 0
  const r = Math.PI / 180
  const c = Math.cos(bearing*r), s = Math.sin(bearing*r)
  const xy = rim[0].map(({x,y}) => [x*c+y*s, y*c-x*s])
  const north = Math.min(...xy.map(p => p[1])), south = Math.max(...xy.map(p => p[1]))
  const top = Math.max(w <= 920 ? 125 : 78, h * 0.09) + (terrain ? h * 0.055 : 0)
  const bottom = Math.max(w < 740 ? 178 : 152, h * 0.16) + (terrain ? h * 0.05 : 0)
  const focal = h / (2 * Math.tan(map.getVerticalFieldOfView() * r / 2))
  const slope = Math.sin(pitch*r) / focal
  const ground = px => px / (Math.cos(pitch*r) + px * slope)
  const a = -ground(Math.min(-0.12 * h, top - h / 2))
  const b = ground(Math.max(0.10 * h, h / 2 - bottom))
  const cy = north + (south - north) * a / (a+b)
  // 透视投影下靠近相机的边缘更宽。逐顶点计算左右可移动的范围。
  const half = Math.max(40, w / 2 - (w > 1220 ? 175 : 22))
  let lo = -Infinity, hi = Infinity
  for (const [x,y] of xy) {
    lo = Math.max(lo, x + half * (y-cy)*slope)
    hi = Math.min(hi, x - half * (y-cy)*slope)
  }
  const cx = (lo+hi)/2
  const scale = Math.min((a+b)/(south-north), 2*half/(lo-hi))
  const center = new MercatorCoordinate(cx*c-cy*s, cx*s+cy*c).toLngLat()
  return { center, zoom: Math.log2(scale / 512), pitch, bearing }
}

// 小比例尺突出山脉，接近机位时回落到自然比例。只调整显示，不改变海拔数据。
export function reliefScale(zoom, atHome) {
  if (atHome || zoom < 7.5) return 17
  if (zoom < 8.2) return 10
  if (zoom < 9.2) return 6
  if (zoom < 10.2) return 3
  if (zoom < 11.5) return 1.8
  return 1
}
