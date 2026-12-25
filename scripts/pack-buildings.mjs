// 按瓦片打包，避免首次加载时解析整个区域的建筑轮廓。
import { createRequire } from 'node:module'
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
const require = createRequire(new URL('../frontend/package.json', import.meta.url))
const { GeoJSONVT } = require('@maplibre/geojson-vt')
const { fromGeojsonVt } = require('@maplibre/vt-pbf')
const [input, info] = process.argv.slice(2)
const dest = new URL('../frontend/public/buildings/', import.meta.url)
const stream = createInterface({ input:createReadStream(input), crlfDelay:Infinity })
const features = []
for await (const line of stream) {
  const [coordinates, properties] = JSON.parse(line)
  features.push({type:'Feature', geometry:{type:'Polygon',coordinates}, properties})
}
const z = 12
const index = new GeoJSONVT({type:'FeatureCollection', features}, {
  maxZoom:z, indexMaxZoom:z, indexMaxPoints:0, wrap:false, extent:8192, tolerance:0.5, buffer:40,
})
let offset = 0
const tiles = {}, buffers = []
// 与主图 [113,36,120,43] 范围一致。按西北到东南遍历，构建结果与内部索引次序无关。
const tileX = lng => Math.floor(2**z * (lng+180)/360)
const tileY = lat => Math.floor(2**(z-1) * (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI))
for (let y=tileY(43);y<=tileY(36);y++) for (let x=tileX(113);x<=tileX(120);x++) {
  const tile = index.getTile(z,x,y)
  if (!tile?.features.length) continue
  const bytes = gzipSync(fromGeojsonVt({building:tile}, {version:2, extent:8192}))
  tiles[[z,x,y].join('/')] = [offset, bytes.length]
  buffers.push(bytes)
  offset += bytes.length
}
const blob = Buffer.concat(buffers)
const manifest = {
  ...JSON.parse(info), attribution:'© OpenStreetMap contributors', license:'https://opendatacommons.org/licenses/odbl/1-0/',
  sha256:createHash('sha256').update(blob).digest('hex'), tiles,
}
mkdirSync(dest,{recursive:true})
writeFileSync(new URL('tiles.bin',dest),blob)
writeFileSync(new URL('index.json',dest),JSON.stringify(manifest)+'\n')
console.log(Object.keys(tiles).length, 'tiles', blob.length, 'bytes')
