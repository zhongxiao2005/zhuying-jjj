import { shallowReactive } from 'vue'
import { publishedPanorama } from './publishedMedia.js'

// 独立全景使用来源页标注的相机坐标，不替代附近机位。文件与署名见 public/panoramas/CREDITS.md。
const independent = new Map()
const flickr = { author:'nasir khan / Flickr', version:'2.0', width:7168 }
const mapillary = { author:'Cicero101 / Mapillary', version:'4.0', width:7680 }
export const extraPanoramas = [
  ['yanqi_lake', '怀柔雁栖湖畔', 116.675430, 40.390716, '2016-07-01', 66325569, flickr, 0.535, 0],
  ['wangchunyuan_steps', '望春园林荫台阶', 116.4117333, 40.0452969, '2025-05-30', 199535556, mapillary, 0.58, 4],
  ['qiushi_street', '秋实西街街景', 116.4134658, 40.0436333, '2025-05-30', 199535359, mapillary, 0.49, 8],
  ['wangchunyuan_lawn', '望春园草坪', 116.4141261, 40.0448876, '2025-05-20', 199540282, mapillary, 0.27, 12],
].map(([slug, name, lng, lat, date, page, { author, version, width }, u, pitch]) => {
  const id = 'pano-' + slug
  independent.set(id, {
    url: '/panoramas/' + slug + '.jpg', source: 'https://commons.wikimedia.org/?curid=' + page,
    author, license: 'CC BY-SA ' + version, licenseUrl: 'https://creativecommons.org/licenses/by-sa/' + version + '/',
    date, u, pitch, width, height:width / 2, heading:null,
  })
  return { id, name, region:'北京', lng, lat }
})

// 用机位对象关联本页文件，临时点失去引用后可随之回收。
const local = shallowReactive(new WeakMap())
export function panoramaFor(spot) {
  if (!spot) return
  const saved = local.get(spot)
  if (saved) return saved
  if (spot.is_custom || spot.temporary) return
  return independent.get(spot.id) ?? publishedPanorama(spot)
}
export function hasPanorama(spot) { return !!panoramaFor(spot) }

// 独立全景及本页导入不一定有数据库记录。统一以机位坐标计算球面直线距离，
// 参考照片的拍摄位置可能不同，不能用它替代机位坐标。
export const panoramaRadiusKm = 20
const rad = Math.PI / 180
function distanceKm(a, b) {
  const h = Math.sin((a.lat-b.lat)*rad/2)**2 +
    Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((a.lng-b.lng)*rad/2)**2
  return 2*6371*Math.asin(Math.sqrt(Math.min(1,h)))
}
const located = s => s?.region && Number.isFinite(s.lng) && Number.isFinite(s.lat) &&
  Math.abs(s.lng) <= 180 && Math.abs(s.lat) <= 90
export function nearbyPanoramas(origin, panoramas) {
  if (!located(origin)) return []
  return panoramas
    .filter(s => located(s) && s.region === origin.region && s.id !== origin.id)
    .map(spot => ({ spot, km:distanceKm(origin,spot) }))
    .filter(row => row.km <= panoramaRadiusKm)
    .sort((a,b) => a.km-b.km)
    .slice(0,3)
}

export function setLocalPanorama(spot, image) {
  if (image) local.set(spot, { ...image, u:0.5 })
  else removeLocalPanorama(spot)
}
export function moveLocalPanorama(from, to) {
  if (from === to || !local.has(from)) return
  local.set(to, local.get(from))
  local.delete(from)
}
export function removeLocalPanorama(spot) { local.delete(spot) }
