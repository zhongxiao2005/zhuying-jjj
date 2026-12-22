import regions from '../preview/regions.json' with { type:'json' }
import '../clippedTiles.js'
import { feature, collection } from './layers.js'

export function labStyle() {
  const world = [[-180,-85.05],[180,-85.05],[180,85.05],[-180,85.05],[-180,-85.05]]
  const holes = regions.features[3].geometry.coordinates.map(([ring]) => ring.slice().reverse())
  const geo = data => ({ type:'geojson', data })
  return {
    version:8,
    sources:{
      terrain:{ type:'raster', tileSize:256, bounds:[113.4,36,119.95,42.7], maxzoom:12,
        tiles:['jjj://local/{z}/{x}/{y}'],
        attribution:'<a href="https://cloudless.eox.at/">EOxCloudless</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2020) · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a>' },
      borders:{ ...geo(regions), attribution:'省界示意 © DataV GeoAtlas' },
      mask:geo(feature('Polygon',[world,...holes])),
      stations:geo(collection([])),
    },
    layers:[
      { id:'paper', type:'background', paint:{'background-color':'#243e46'} },
      { id:'satellite', type:'raster', source:'terrain', paint:{'raster-brightness-max':0.78,'raster-saturation':-0.25} },
      { id:'region-mask', type:'fill', source:'mask', paint:{'fill-color':'#102631'} },
      { id:'borders', type:'line', source:'borders', paint:{'line-color':'#e7eced','line-opacity':0.65} },
      { id:'stations', type:'circle', source:'stations', paint:{
        'circle-color':'#fff', 'circle-radius':5,'circle-stroke-color':'#1b4856','circle-stroke-width':2,
      } },
    ],
  }
}
