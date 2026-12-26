import { beijingBounds } from './beijing.js'
import { addProtocol } from 'maplibre-gl'
import { tileCoverage } from './tileCoverage.js'

// 目录共享，实体按需读取。未收录的网格返回空瓦片，不能回退成卫星图。
const indexes = new Map()
async function directory(name) {
  if (!indexes.has(name)) {
    const request = fetch('/' + name + '/index.json', {signal:AbortSignal.timeout(5000)})
      .then(async res => {
        if (!res.ok) throw Error('未找到地图索引')
        const {tiles} = await res.json()
        if (!tiles) throw Error('地图索引损坏')
        return tiles
      }).catch(e => { indexes.delete(name); throw e })
    indexes.set(name, request)
  }
  return indexes.get(name)
}

export async function vectorTile({url}, {signal}) {
  signal.throwIfAborted()
  const parts = /^jjj-vector:\/\/(streets|buildings)\/(\d+)\/(\d+)\/(\d+)$/.exec(url)
  if (!parts) throw Error('地图分块地址无效')
  const [, name,z,x,y] = parts
  if (!tileCoverage(+z,+x,+y)) return {data:null}
  const entry = (await directory(name))[[z,x,y].join('/')]
  signal.throwIfAborted()
  if (!entry) return {data:null}
  const [start, size] = entry
  const end = start + size - 1
  const response = await fetch('/'+name+'/tiles.bin', {
    headers:{Range:'bytes='+start+'-'+end},
    signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
  })
  if (response.status !== 206 || !response.headers.get('Content-Range')?.startsWith('bytes '+start+'-'+end+'/')) {
    await response.body?.cancel()
    throw Error('请检查地图分块与 HTTP Range 支持')
  }
  const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  signal.throwIfAborted()
  return {data}
}
addProtocol('jjj-vector',vectorTile)

const kind = k => ['==',['get','kind'],k]
const member = classes => ['in',['get','class'],['literal',classes]]
const zoom = (...stops) => ['interpolate',['linear'],['zoom'],...stops]
const font = ['Microsoft YaHei','sans-serif']
const name = ['get','name']
const major = ['motorway','trunk','motorway_link','trunk_link']
const main = ['primary','secondary','primary_link','secondary_link']
const minor = ['tertiary','tertiary_link','residential','unclassified','living_street','service']
const paths = ['cycleway','footway','path','steps','pedestrian','track']

function streetLayers() {
  const layers = []
  const add = (id,type,filter,paint,layout={},minzoom=0) => layers.push({
    id:'roadmap-'+id, source:'streets', 'source-layer':'base', type, filter, minzoom, paint, layout,
  })
  const line = (id,filter,color,width,minzoom,paint) => add(id,'line',filter,
    {'line-color':color,'line-width':width,...paint},{'line-cap':'round','line-join':'round'},minzoom)
  for (const [key,color] of [['urban','#e7e4dd'],['wood','#cedfbc'],['park','#b9dcb2'],['water','#91c9e7']]) {
    add(key,'fill',kind(key),{'fill-color':color})
  }
  line('river',kind('river'),'#87c1e1',zoom(4,0.55,8,1.2,12,2.5,17,6))
  line('rail',['all',kind('rail'),member(['rail'])],'#aca8a5',zoom(7,0.6,13,1.6,17,3),7,{'line-dasharray':[4,2]})
  line('path',['all',kind('road'),member(paths)],'#baa791',zoom(11,0.65,15,1.4,18,3),12,{'line-dasharray':[2,2]})
  for (const [key,classes,start,casing,color,stops] of [
    ['street',minor,9,'#d7d3c9','#ffffff',[9,0.5,12,1.6,15,5.5,18,15]],
    ['main',main,7,'#dfc68f','#fff7d7',[7,0.85,10,1.8,13,4,16,10,18,22]],
    ['express',major,4,'#d99855','#ffcc77',[4,0.65,7,1.35,10,2.8,13,5.5,16,12,18,24]],
  ]) {
    const filter = ['all',kind('road'),member(classes)]
    line(key+'-edge',filter,casing,zoom(...stops.map((v,i)=>i%2 ? v+0.85 : v)),start)
    line(key,filter,color,zoom(...stops),start)
  }
  line('metro',['all',kind('rail'),member(['subway'])],'#aca5bb',zoom(11,1,16,2.3),11,{'line-dasharray':[2,3]})

  const label = (id,filter,field,minzoom,color,size,layout) => add(id,'symbol',filter,{
    'text-color':color,'text-halo-color':'#fffdf7','text-halo-width':1.6,
  },{'text-font':font,'text-field':field,'text-size':size,'text-padding':4,...layout},minzoom)
  label('water-name',['all',kind('river'),['has','name']],name,9,'#32759d',12,
    {'symbol-placement':'line','symbol-spacing':360})
  label('street-name',['all',kind('road'),['has','name'],member(minor)],name,13,'#66686b',11,
    {'symbol-placement':'line','symbol-spacing':290})
  label('road-name',['all',kind('road'),member([...main,...major])],
    ['coalesce',['get','name'],['get','ref'],''],8,'#8a5324',zoom(8,10,13,12,17,14),
    {'symbol-placement':'line','symbol-spacing':310})
  label('village',['all',kind('place'),member(['hamlet','village','neighbourhood','quarter'])],
    name,11,'#626970',11,{'text-padding':13})
  label('town',['all',kind('place'),member(['town','suburb','district'])],
    name,8,'#394951',zoom(8,11,11,13,15,16),{'text-padding':15})
  return layers
}

const cartography = streetLayers()
const credit = '<a href="https://www.openstreetmap.org/copyright" target="_blank">© OpenStreetMap contributors · ODbL</a>'

export function addVectorMaps(map) {
  for (const [key,minzoom,maxzoom] of [['streets',4,11],['buildings',12,12]]) {
    map.addSource(key,{ type:'vector',minzoom,maxzoom,bounds:beijingBounds,
      tiles:['jjj-vector://'+key+'/{z}/{x}/{y}'],attribution:credit })
  }
  for (const layer of cartography) {
    map.addLayer({...layer, layout:{...layer.layout,visibility:'none'}},'image')
  }
  const shape = {source:'buildings','source-layer':'building',layout:{visibility:'none'}}
  map.addLayer({...shape,id:'footprints',type:'fill',minzoom:13,
    paint:{'fill-color':'#d9d3cb','fill-outline-color':'#c6c1b9'}},'roadmap-street-edge')
  map.addLayer({...shape,id:'buildings-3d',type:'fill-extrusion',minzoom:12,filter:['has','height'],
    paint:{
      'fill-extrusion-height':['get','height'], 'fill-extrusion-base':0,
      'fill-extrusion-color':['case',['==',['get','basis'],'height'],'#b6cad4','#dedbd0'],
      'fill-extrusion-vertical-gradient':true,
      'fill-extrusion-ambient-occlusion-wall-radius':14,
      'fill-extrusion-ambient-occlusion-wall-intensity':0.5,
      'fill-extrusion-ambient-occlusion-ground-radius':10,
      'fill-extrusion-ambient-occlusion-ground-intensity':0.45,
    }},'aim')
}

export function syncBuildings(map, terrain, enabled) {
  map.setLayoutProperty('buildings-3d','visibility',terrain && enabled ? 'visible' : 'none')
}

export function syncBase(map, terrain, buildings) {
  for (const {id} of cartography) map.setLayoutProperty(id,'visibility',terrain ? 'none' : 'visible')
  for (const id of ['sky-above-halo','sky-below-halo']) map.setLayoutProperty(id,'visibility',terrain ? 'none' : 'visible')
  map.setLayoutProperty('footprints','visibility',terrain ? 'none' : 'visible')
  map.setLayoutProperty('image','visibility',terrain ? 'visible' : 'none')
  map.setPaintProperty('region-land','fill-color',terrain ? '#294559' : '#f6f4eb')
  map.setPaintProperty('borders','line-color',terrain ? '#d7efff' : '#687f93')
  syncBuildings(map,terrain,buildings)
}
