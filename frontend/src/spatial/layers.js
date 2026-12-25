import { watchEffect } from 'vue'
import { circle, xy } from './nearby.js'
import { displayEdges } from './geometry.js'

export const feature = (type, coordinates, properties = {}) => ({
  type: 'Feature', geometry: { type, coordinates }, properties,
})
export const collection = features => ({ type:'FeatureCollection', features })

// 面线放在区外遮罩下，点放在遮罩上。避免 circle 切断主图的地形纹理栈。
export function attach(map, { active, draft, points, preview, rows, ellipsoid }) {
  const layers = []
  const sources = []
  const mask = map.getLayer('region-mask') ? 'region-mask' : undefined
  for (const key of ['area', 'draft', 'hits', 'pins']) {
    const source = 'spatial-' + key
    map.addSource(source, { type:'geojson', data:collection([]), tolerance:0 })
    sources.push(source)
    const add = (type, paint, before) => {
      const id = source + '-' + type
      map.addLayer({id, source, type, paint}, before)
      layers.push(id)
    }
    const draft = key === 'draft'
    const color = draft ? '#ffcb75' : '#53f1cc'
    if (key === 'area' || draft) {
      add('fill', { 'fill-color':color, 'fill-opacity':0.14 }, mask)
      add('line', { 'line-color':color, 'line-width':2.5,
        ...(draft && { 'line-dasharray':[3,2] }) }, mask)
    } else {
      add('circle', { 'circle-color':key === 'hits' ? color : '#ffc164',
        'circle-radius':key === 'hits' ? 7 : 5, 'circle-stroke-width':2,
        'circle-stroke-color':'#102731' })
    }
  }
  // 各源独立跟踪。在同一帧内连续移动鼠标，GeoJSON worker 只接收最后一次草稿。
  const changes = new Map()
  const filled = new Set()
  let frame = null
  function flush() {
    frame = null
    for (const [key, features] of changes) {
      if (!features.length && !filled.delete(key)) continue
      if (features.length) filled.add(key)
      map.getSource('spatial-' + key)?.setData(collection(features))
    }
    changes.clear()
  }
  function queue(key, features) {
    changes.set(key, features)
    frame ??= requestAnimationFrame(flush)
  }
  function trace(p, type) {
    if (p.length < 2) return []
    if (type === 'line') return [feature('LineString',p)]
    if (p.length === 2) return [feature('LineString',displayEdges(p,false))]
    return [feature('Polygon',[displayEdges(p,true)])]
  }
  const stops = [
    watchEffect(() => {
      const a = active.value
      const area = a?.center
        ? [feature('Polygon',[circle(a.center,a.km,ellipsoid?.value)])]
        : trace(a?.path || a?.vertices || [],a?.type)
      queue('area', area)
    }),
    watchEffect(() => queue('draft', trace(preview.value, draft.value))),
    watchEffect(() => {
      const a = active.value
      const fixed = a?.center ? [xy(a.center)] : a?.path || []
      queue('pins', [...fixed, ...points.value].map(v => feature('Point',v)))
    }),
    watchEffect(() => queue('hits', rows.value.map(r => feature('Point',xy(r.spot))))),
  ]
  return () => {
    for (const stop of stops) stop()
    if (frame !== null) cancelAnimationFrame(frame)
    changes.clear()
    for (const id of layers.reverse()) if (map.getLayer(id)) map.removeLayer(id)
    for (const id of sources) if (map.getSource(id)) map.removeSource(id)
  }
}
