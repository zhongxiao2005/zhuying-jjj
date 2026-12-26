import regions from './preview/regions.json' with { type: 'json' }

// 主图、空间分析和天气统计共用这一份北京市界。底图原始文件仍按原经纬度定位。
export const [beijing] = regions.features
export const beijingBounds = beijing.geometry.coordinates.flat(2).reduce(
  ([w,s,e,n], [x,y]) => [Math.min(w,x), Math.min(s,y), Math.max(e,x), Math.max(n,y)],
  [180,90,-180,-90])
export const beijingCenter = { lng:116.4, lat:39.904 }

// DataV GeoAtlas 110000_full.json 的分区质心，仅用于地名和附近格点读数。
// 密集城区在全貌上合用一个北京标注，避免遮住机位。
export const placeLabels = [
  ['北京',beijingCenter.lng,beijingCenter.lat],
  ['门头沟',115.791698,39.994115], ['房山',115.853966,39.719216],
  ['通州',116.733003,39.803506], ['顺义',116.726467,40.152366],
  ['昌平',116.210616,40.215484], ['大兴',116.418968,39.647838],
  ['怀柔',116.586079,40.63069], ['平谷',117.145392,40.208997],
  ['密云',116.995042,40.526881], ['延庆',116.164004,40.540013],
]
