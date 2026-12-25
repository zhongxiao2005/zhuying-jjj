import regions from './preview/regions.json' with { type: 'json' }
import daily from './preview/daily.json' with { type: 'json' }
import { endpoint } from './directions.js'
import { request } from './api.js'

// DataV GeoAtlas 的京、津、冀省级轮廓（示意）。第 4 个要素由河北外缘和天津海岸拼成，
// 用完整外轮廓给遮罩挖孔，避免三份简化边界拼接处出现黑缝。
const [beijing, tianjin, hebei, outline] = regions.features
const collection = features => ({ type: 'FeatureCollection', features })
const feature = (type, coordinates, properties = {}) => ({
  type: 'Feature', properties, geometry: { type, coordinates },
})

// 返回 1（环内）、0（边界）、-1（环外）。用叉积判点在线段哪侧，
// 避免先算交点经度再四舍五入，把靠近边缘的区外点也当成边界。
function ringLocation(ring, lng, lat) {
  let inside = false
  for (let i = 1; i < ring.length; i++) {
    const [x1, y1] = ring[i - 1]
    const [x2, y2] = ring[i]
    if (lat < Math.min(y1,y2) || lat > Math.max(y1,y2)) continue
    const cross = (x2-x1)*(lat-y1) - (y2-y1)*(lng-x1)
    if (cross === 0 && lng >= Math.min(x1,x2) && lng <= Math.max(x1,x2)) return 0
    // 向东射线只计穿过的边，共享顶点只算一次。
    if ((y1 > lat) !== (y2 > lat) && (cross > 0) === (y2 > y1)) inside = !inside
  }
  return inside ? 1 : -1
}

// 与 PostGIS ST_Covers 一致，外环与内洞的边界都计入，仅排除洞内部。
function covers({geometry}, lng, lat) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
  return polygons.some(([outer,...holes]) =>
    ringLocation(outer,lng,lat) >= 0 && !holes.some(ring => ringLocation(ring,lng,lat) > 0))
}

// 仅用于地图选点，已有机位的行政归属沿用目录，不能按简化轮廓自动改写。
export function regionAt(lng, lat) {
  // 先按遮罩外缘判断。省级轮廓单独简化后有小缝，京津以外的区内点统一归河北。
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || !covers(outline,lng,lat)) return null
  for (const region of [beijing, tianjin]) {
    if (covers(region,lng,lat)) return region.properties.name
  }
  return hebei.properties.name
}

// 地图点选、手输坐标、恢复计划沿用同一个范围与过近检查。精确距离由 PostGIS 复核。
export function targetProblem(spot, point) {
  if (!regionAt(point?.lng, point?.lat)) return '请在京津冀范围内选择目标'
  const delta = Math.hypot((point.lng-spot.lng)*Math.cos(point.lat*Math.PI/180),point.lat-spot.lat)
  return delta < 0.00001 ? '请选离机位更远的目标' : ''
}

// 光污染范围仅用于演示，圆心和半径（公里）沿用示例图层。
const zones = [
  [116.4, 39.9, 32, '#ff6245'], [117.2, 39.1, 28, '#ff6245'], [114.5, 38.04, 23, '#ff6245'],
  [116.1, 40.74, 32, '#38bdf8'], [117.0, 41.95, 48, '#38bdf8'], [114.9, 39.95, 31, '#38bdf8'],
  [116.81, 39.53, 22, '#ffb541'],
].map(([lng, lat, km, color]) => {
  const ring = []
  for (let i = 0; i < 64; i++) {
    const angle = i * Math.PI / 32
    ring.push([lng + km * Math.cos(angle) / (111 * Math.cos(lat * Math.PI / 180)),
      lat + km * Math.sin(angle) / 111])
  }
  ring.push(ring[0])
  return feature('Polygon', [ring], { color })
})

export function initRegionalLayers(map) {
  const world = [[-180, -85.05], [180, -85.05], [180, 85.05], [-180, 85.05], [-180, -85.05]]
  const holes = outline.geometry.coordinates.map(([ring]) => ring.slice().reverse())
  // 底色仅铺在京津冀，断网或省界关闭时也能看见轮廓。
  map.addSource('borders', { type: 'geojson', data: collection([outline, beijing, tianjin]) })
  map.addLayer({
    id: 'region-land', type: 'fill', source: 'borders', filter: ['==', ['get', 'name'], '京津冀'],
    paint: { 'fill-color': '#294559' },
  }, 'image')

  map.addSource('zones', { type: 'geojson', data: collection(zones) })
  map.addLayer({
    id: 'zones', type: 'fill', source: 'zones', layout: { visibility: 'none' },
    paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.24 },
  })
  map.addSource('view-sector', {type:'geojson', data:collection([])})
  map.addLayer({id:'view-sector', type:'fill', source:'view-sector',
    paint:{'fill-color':'#65e3da', 'fill-opacity':0.22}})
  map.addLayer({id:'view-edge', type:'line', source:'view-sector',
    paint:{'line-color':'#65e3da', 'line-width':1.6, 'line-opacity':0.9}})
  map.addSource('sight', { type: 'geojson', data: collection([]) })
  map.addLayer({
    id: 'sight', type: 'line', source: 'sight', layout: { visibility: 'none' },
    paint: { 'line-color': '#ffb541', 'line-width': 3, 'line-dasharray': [3, 1.5] },
  })
  map.addSource('aim', { type:'geojson', data:collection([]) })
  map.addSource('sky-directions', { type: 'geojson', data: collection([]) })
  for (const below of [false, true]) {
    const id = below ? 'sky-below' : 'sky-above'
    const ray = { type:'line', source:'sky-directions', filter:['==',['get','below'],below] }
    // 浅色路网给方位线描边。虚线长度按线宽计，描边和内线保持相同节距。
    map.addLayer({
      ...ray, id:id+'-halo', layout:{visibility:'none'},
      paint:{'line-color':'#334353','line-width':4.8,'line-opacity':0.78,
        ...(below ? {'line-dasharray':[1.5,1]} : {})},
    })
    map.addLayer({
      ...ray, id,
      paint: { 'line-color': ['get','color'], 'line-width': 2.4,
        ...(below ? { 'line-dasharray': [3, 2], 'line-opacity': 0.8 } : {}) },
    })
  }
  // 所有贴地层和裁剪层须在同一个地形纹理栈内。circle 会分割纹理栈，
  // 让裁剪只作用于后半层，露出区外山影，也让每块地形多分配一份纹理。
  map.addSource('region-mask', {
    type: 'geojson', data: feature('Polygon', [world, ...holes]), attribution: '省界示意 © DataV GeoAtlas',
  })
  map.addLayer({
    id: 'region-mask', type: 'fill', source: 'region-mask',
    paint: { 'fill-color': '#081321', 'fill-opacity': 1, 'fill-antialias': false },
  })
  map.addLayer({
    id: 'borders', type: 'line', source: 'borders', layout: { 'line-join': 'round' },
    paint: { 'line-color': '#d7efff', 'line-width': 1.35, 'line-opacity': 0.78 },
  })
  map.addLayer({
    id:'aim', type:'circle', source:'aim',
    paint:{'circle-color':'#ffb541', 'circle-radius':6, 'circle-stroke-width':2, 'circle-stroke-color':'#fff'},
  })
}

// 两组颜色含义不同，不叠加，避免将示意区误认成卫星观测。
export function setLayer(layers, key, enabled) {
  layers[key] = enabled
  if (enabled && key === 'nightlights') layers.zones = false
  if (enabled && key === 'zones') layers.nightlights = false
  if (enabled && key === 'daily') layers.localOnly = false
  if (enabled && key === 'localOnly') layers.daily = false
}

// 建图时只有内置示意区。机位库可用后再同步边界和同一批统计，重连无需重建地图。
export async function refreshZones(map, signal) {
  const data = await request('/zones', { signal })
  if (signal.aborted || !data?.features?.length) return []
  map.getSource('zones').setData(data)
  return data.features.map(f => f.properties).filter(z => {
    const o = z?.observation
    return o && o.units && /^\d{4}-\d{2}$/.test(o.period) && Number.isInteger(o.cells) && o.cells > 0 &&
      Number.isInteger(o.usable) && o.usable >= 0 && o.usable <= o.cells &&
      (o.median === null || Number.isFinite(o.median))
  })
}

export async function syncDaily(map, show, signal) {
  if (map.getLayer('daily')) {
    map.setLayoutProperty('daily', 'visibility', show ? 'visible' : 'none')
  } else if (show) {
    // 位于年度底图上方，保留晕渲、天气、建筑和区域裁剪。解码期间切回二维会取消挂载。
    await addRaster(map, signal, daily, 'daily', 'relief')
  }
}

export async function addNightlights(map, signal) {
  const info = await request('/spots/nightlights', { signal, timeout: 5000 })
  if (signal.aborted) return null
  const overlay = info?.overlay
  const stops = Object.entries(overlay?.ramp ?? {})
  if (!info?.available || !info.units || !/^\d{4}-\d{2}$/.test(info.period) ||
      !overlay?.available || overlay.crs !== 'EPSG:3857' ||
      overlay.url !== '/nightlights/viirs-' + info.period.replace('-', '') + '.png' ||
      !overlay.ramp?.[0] || !overlay.ramp[100] ||
      !stops.every(([v, c]) => +v >= 0 && +v <= 100 && Array.isArray(c) && c.length === 4 && c.every(Number.isFinite)) ||
      !Array.isArray(overlay.coordinates) || overlay.coordinates.length !== 4 ||
      !overlay.coordinates.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) {
    throw new Error('夜光图层暂不可用')
  }
  await addRaster(map, signal, overlay, 'nightlights', 'sight', 0.92)
  return signal.aborted ? null : info
}

// 先确认贴图能解码，再注册到地图。断网、旧后端及缺失贴图不触发底图故障切换。
async function addRaster(map, signal, {url, coordinates, width, height}, id, before, opacity = 1) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) })
  if (!response.ok) throw new Error('影像图层加载失败')
  const image = await createImageBitmap(await response.blob())
  if (signal.aborted) {
    image.close()
    return
  }
  try {
    if (width && (image.width !== width || image.height !== height)) throw new Error('影像尺寸异常')
    map.addSource(id, { type: 'image', coordinates })
    map.getSource(id).updateImage({ image })
    map.addLayer({
      id, type: 'raster', source: id,
      paint: { 'raster-fade-duration': 0, 'raster-opacity': opacity },
    }, before)
  } catch (err) {
    if (map.getLayer(id)) map.removeLayer(id)
    if (map.getSource(id)) map.removeSource(id)
    image.close()
    throw err
  }
}

export function sightReason(spot) {
  if (!spot) return '选择机位后可查看目标方向。'
  const target = spot.target_peak
  const name = target?.name || spot.target
  const label = name ? '「' + name + '」' : '目标'
  if (!target) return name ? label + '暂无可靠坐标。' : '该机位暂无关联目标。'
  if (target.approximate && target.reference) return label + '为地标参考点，站位与取景方向待核实。'
  if (target.status === '待核实') return label + '位置待核实，无法确定拍摄方向。'
  const valid = point => Number.isFinite(point.lng) && Math.abs(point.lng) <= 180 &&
    Number.isFinite(point.lat) && Math.abs(point.lat) <= 90
  if (!valid(spot) || !valid(target)) return label + '缺少有效坐标。'
  // 旧接口可能没有 approximate。原始 26 个演示目标均由机位按同一经纬度偏移生成。
  const legacyOffset = target.approximate == null && Math.abs(target.lng - spot.lng - 0.04) < 1e-8 &&
    Math.abs(target.lat - spot.lat - 0.025) < 1e-8
  if (target.approximate === true || legacyOffset) return label + '使用演示坐标，无法确定拍摄方向。'
  if (target.lng === spot.lng && target.lat === spot.lat) return label + '与机位坐标重合，无法确定方向。'
  return ''
}

// 扇形与方向线同在裁剪层下。单位为米，角度从真北顺时针量取，跨北保持同一条短弧。
export function syncSector(map, spot, sector) {
  const source = map.getSource('view-sector')
  const {bearing, fov, distance} = sector ?? {}
  if (![spot?.lng,spot?.lat,bearing,fov,distance].every(Number.isFinite) ||
      fov <= 0 || fov >= 180 || distance <= 0) return source.setData(collection([]))
  const origin = [spot.lng,spot.lat]
  const sides = 2 * Math.ceil(fov / 4)
  const arc = Array.from({length:sides+1}, (_,i) => endpoint(spot,bearing + (0.5 - i/sides)*fov,distance/1000))
  source.setData(feature('Polygon',[[origin,...arc,origin]]))
}

export function syncRegionalLayers(map, layers, spot) {
  const sight = layers.sight && !sightReason(spot)
  if (sight) {
    const { lng, lat, target_peak } = spot
    const end = [target_peak.lng, target_peak.lat]
    map.getSource('aim').setData(regionAt(...end) ? feature('Point', end) : collection([]))
    map.getSource('sight').setData(feature('LineString', [[lng, lat], end]))
  } else {
    map.getSource('aim').setData(collection([]))
    map.getSource('sight').setData(collection([]))
  }
  const visibility = [['borders', layers.borders], ['zones', layers.zones && !layers.nightlights], ['sight', sight]]
  if (map.getLayer('nightlights')) visibility.push(['nightlights', layers.nightlights])
  for (const [id, show] of visibility) {
    map.setLayoutProperty(id, 'visibility', show ? 'visible' : 'none')
  }
}
