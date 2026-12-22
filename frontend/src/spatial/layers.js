export const feature = (type, coordinates, properties = {}) => ({
  type: 'Feature', geometry: { type, coordinates }, properties,
})
export const collection = features => ({ type:'FeatureCollection', features })

// 面线放在区外遮罩下，点放在遮罩上。避免 circle 切断主图的地形纹理栈。
export function attach(map) {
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
  return {
    draw(data) {
      for (const source of sources) map.getSource(source)?.setData(collection(data[source.slice(8)] ?? []))
    },
    remove() {
      for (const id of layers.reverse()) if (map.getLayer(id)) map.removeLayer(id)
      for (const id of sources) if (map.getSource(id)) map.removeSource(id)
    },
  }
}
