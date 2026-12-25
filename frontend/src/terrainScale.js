// 区域浏览统一地形比例。建筑从 12 级开始显示，此时地面和楼高都用自然米制。
export const detailZoom = 10.5
export const hillshadeZoom = 8.5
const buildingZoom = 12

function smoothStep(start, end, zoom) {
  const t = Math.max(0, Math.min(1, (zoom - start) / (end - start)))
  return t*t*(3 - 2*t)
}

export function reliefScale(zoom, enhanced = true) {
  if (!enhanced) return 1
  const fraction = smoothStep(detailZoom, buildingZoom, zoom)
  return Math.round(100 * 7 ** (1 - fraction)) / 100
}

export const regionalLight = zoom => 1 - smoothStep(hillshadeZoom, buildingZoom, zoom)
export const detailOpacity = ['interpolate', ['linear'], ['zoom'],
  detailZoom, 0, 11, 0.15, 12, 0.7, 13, 1]

// MapLibre 6 的 setTerrain 会销毁网格与地形纹理。只改变比例时同步更新着色器、
// 地表拾取和覆盖范围的倍率。版本不匹配时在缩放结束后走公共 API。
export function applyTerrainScale(map, source, scale, moving = false) {
  const options = map.getTerrain()
  if (options?.source === source) {
    if (options.exaggeration === scale) return true
    const terrain = map.terrain
    if (terrain?.options === options && typeof terrain.exaggeration === 'number' &&
        typeof terrain.coverage?.exaggeration === 'number' && typeof terrain.resetElevationCache === 'function') {
      terrain.exaggeration = terrain.coverage.exaggeration = options.exaggeration = scale
      terrain.resetElevationCache()
      map.triggerRepaint()
      return true
    }
  }
  if (moving) return false
  map.setTerrain({ source, exaggeration:scale })
  return true
}

// 支持异步 transformRequest。等待结束后 MapLibre 会先检查瓦片是否已取消，
// 只有仍可见的高清请求才会进入下载队列。已显示的图块不必隐藏。
export function satelliteRequests() {
  let pending, finish
  return {
    pause() {
      pending ??= new Promise(resolve => { finish = resolve })
    },
    resume() {
      finish?.()
      pending = finish = null
    },
    transform(url) {
      if (pending && url.startsWith('jjj://arcgis/')) return pending.then(() => ({url}))
      return {url}
    },
  }
}
