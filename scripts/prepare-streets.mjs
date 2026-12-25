// 将 prepare-streets.py 的临时数据按区域分批切成 MVT，输出前检查每层及四处样点。
// 从 frontend 的锁定依赖解析，不需要向前端添加运行时库。
import { createRequire } from 'node:module'
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(join(root, 'frontend/package.json'))
const { GeoJSONVT } = require('@maplibre/geojson-vt')
const { fromGeojsonVt } = require('@maplibre/vt-pbf')
const extent = 8192, buffer = 96
const out = join(root,'frontend/public/streets')
const xt = (lng,z) => (lng / 360 + .5) * 2**z
const yt = (lat,z) => (.5 - Math.asinh(Math.tan(lat * Math.PI / 180)) / (2*Math.PI)) * 2**z

// 不依赖原始 PBF 或 Python。回读成品，避免仅检验目录未检验内容。
function check() {
  const { VectorTile } = require('@mapbox/vector-tile')
  const { PbfReader } = require('pbf')
  const {tiles,sha256,minzoom,maxzoom} = JSON.parse(readFileSync(join(out,'index.json'),'utf8'))
  const bin = readFileSync(join(out,'tiles.bin'))
  if (createHash('sha256').update(bin).digest('hex') !== sha256) throw Error('地图包摘要不符')
  const types = {place:1, road:2, rail:2, river:2, urban:3, park:3, wood:3, water:3}
  const roads = new Set()
  let cursor = 0
  for (const [key, [start,size]] of Object.entries(tiles)) {
    if (start !== cursor || size<=0) throw Error('地图索引不连续 '+key)
    cursor += size
    const bytes = gunzipSync(bin.subarray(start,cursor))
    const layer = new VectorTile(new PbfReader(bytes)).layers.base
    if (!layer?.length || layer.extent !== extent || layer.version !== 2) throw Error('无效分块 '+key)
    for (let n=0;n<layer.length;n++) {
      const feature = layer.feature(n)
      const {kind,name} = feature.properties
      const parts = feature.loadGeometry()
      if (feature.type!==types[kind] || !parts[0]?.length || kind==='place' && !name) {
        throw Error('属性或几何错误 '+key)
      }
      if (kind==='road') roads.add(key)
    }
  }
  if (cursor!==bin.length || minzoom!==4 || maxzoom!==11) throw Error('范围或长度错误')
  const spots = JSON.parse(readFileSync(join(root,'data/spots.json'),'utf8'))
  for (const {lng,lat,name} of spots) {
    for (let z=minzoom;z<=maxzoom;z++) {
      const key = [z,Math.floor(xt(lng,z)),Math.floor(yt(lat,z))].join('/')
      if (!roads.has(key)) throw Error(name+' 所在分块无道路 '+key)
    }
  }
  console.log('通过摘要、索引和 MVT 解码检查',Object.keys(tiles).length,'块，覆盖',spots.length,'个机位所在分块')
}

if (process.argv[2]==='--check') {
  check()
  process.exit(0)
}
if (!process.argv[2]) throw Error('请通过 prepare-streets.py 提取数据，或传 --check 只读自检。')
const index = {...JSON.parse(process.argv[2]), minzoom:4, maxzoom:11, tiles:{}}
const data = []
let offset = 0
const inputs = createInterface({input:createReadStream(join(root,'.tools/streets/base.ndjson'))})
const blocks = new Map()
const overview = []

// 预分到含缓冲的 z8 瓦片，避免将所有街道的多级空间索引同时驻留内存。
const pad = buffer / extent
for await (const line of inputs) {
  const [min, properties, geometry] = JSON.parse(line)
  properties.min = min
  const feature = {type:'Feature', geometry, properties}
  if (min <= 7) overview.push(feature)
  let west=180,east=-180,south=90,north=-90
  function visit(p) {
    if (Array.isArray(p[0])) return p.forEach(visit)
    west = Math.min(west,p[0])
    east = Math.max(east,p[0])
    north = Math.max(north,p[1])
    south = Math.min(south,p[1])
  }
  visit(geometry.coordinates)
  for (let x=Math.floor(xt(west,8)-pad); x<=xt(east,8)+pad; x++) {
    for (let y=Math.floor(yt(north,8)-pad); y<=yt(south,8)+pad; y++) {
      const key = x*256+y
      if (!blocks.has(key)) blocks.set(key, [])
      blocks.get(key).push(feature)
    }
  }
}
console.log('Input',overview.length,'overview,',blocks.size,'blocks')
function slice(features, first, last, bbox) {
  const tiles = new GeoJSONVT({type:'FeatureCollection',features},{
    extent, buffer, tolerance:first===4 ? 8 : 2.5, maxZoom:12, wrap:false,
  })
  for (let z=first;z<=last;z++) {
    const [x0,y0,x1,y1] = bbox(z)
    for (let x=x0;x<=x1;x++) {
      for (let y=y0;y<=y1;y++) {
        const input = tiles.getTile(z,x,y)
        if (!input) continue
        const features = []
        const batches = new Map()
        for (const f of input.features) {
          const {min, ...tags}=f.tags
          if (min > Math.max(5,z)) continue
          if (z < 8 && f.type !== 1) {
            delete tags.name
            delete tags.ref
          }
          // 米级路段量化到较小比例尺时，两端可能取整为同一点。
          const geometry = f.type===2
            ? f.geometry.filter(line => line.some(([x,y]) => x!==line[0][0] || y!==line[0][1]))
            : f.geometry
          if (!geometry.length) continue
          // 大量 OSM 无名短路段共用属性，仅合批写入，保持独立折线，不连接端点。
          if (f.type===2 && !tags.name && !tags.ref) {
            const key = tags.kind+'/'+tags.class
            let item = batches.get(key)
            if (!item || item.geometry.length >= 128) {
              item = {type:f.type,tags,geometry:[]}
              batches.set(key,item)
              features.push(item)
            }
            for (const line of geometry) item.geometry.push(line)
          } else {
            // 远景过滤投影面积小于约一像素的零碎地块。
            if (f.type===3 && z<11) {
              let size=0
              for (const ring of f.geometry) {
                for (let i=1;i<ring.length;i++) {
                  size += ring[i-1][0]*ring[i][1] - ring[i][0]*ring[i-1][1]
                }
              }
              if (Math.abs(size) < (z<=7 ? 960 : z<=9 ? 460 : 128)) continue
            }
            features.push({type:f.type,tags,geometry})
          }
        }
        if (!features.length) continue
        const tile = gzipSync(fromGeojsonVt({base:{features}},{version:2,extent}),{level:6})
        index.tiles[z+'/'+x+'/'+y] = [offset,tile.length]
        data.push(tile)
        offset += tile.length
      }
    }
  }
}
slice(overview,4,7,z=>[Math.floor(xt(113.45,z)), Math.floor(yt(42.63,z)), Math.floor(xt(120,z)),Math.floor(yt(36.04,z))])
console.log('Overview', offset)
overview.length = 0
for (const [key, group] of blocks) {
  const x = key >> 8, y = key & 255
  slice(group,8,11,z=>{
    const scale = 2**(z-8)
    return [x*scale, y*scale, (x+1)*scale-1, (y+1)*scale-1]
  })
  blocks.delete(key)
}

const targets = [[116.462,39.909],[115.5,39.98],[117.2,39.13],[114.51,38.04]]
for (let z=4; z<=11; z++) {
  const sizes = Object.entries(index.tiles).filter(([key]) => key.startsWith(z+'/')).map(([,v])=>v[1])
  console.log(z, sizes.length, 'tiles, total',sizes.reduce((a,b)=>a+b,0),'max',Math.max(...sizes))
  for (const [lng,lat] of targets) {
    const key = [z,Math.floor(xt(lng,z)),Math.floor(yt(lat,z))].join('/')
    if (!index.tiles[key]) throw Error('Missing tile '+key)
  }
}
mkdirSync(out,{recursive:true})
const bin = Buffer.concat(data)
index.sha256 = createHash('sha256').update(bin).digest('hex')
writeFileSync(join(out,'tiles.bin'), bin)
writeFileSync(join(out,'index.json'), JSON.stringify(index)+'\n')
console.log(bin.length, index.sha256)
check()
