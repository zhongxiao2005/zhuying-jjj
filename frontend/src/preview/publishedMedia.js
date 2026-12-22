import { spots } from '../demo.js'
import { onlinePanorama, reviewedNotes } from './fieldNotes.js'
import beijing from './photos-beijing.json' with { type: 'json' }
import north from './photos-north.json' with { type: 'json' }
import hebei from './photos-hebei.json' with { type: 'json' }
import tianjin from './photos-tianjin.json' with { type: 'json' }
import shijiazhuang from './photos-shijiazhuang.json' with { type: 'json' }
import south from './photos-handan-xingtai.json' with { type: 'json' }
import east from './photos-hengshui-cangzhou.json' with { type: 'json' }

export const references = new Map([beijing,north,hebei,tianjin,shijiazhuang,south,east].flat().map(photo => [photo.id,photo]))
// Greg Zaal / Poly Haven, CC0。取自 https://api.polyhaven.com/files/{slug} 的 tonemapped 原图。
// 经纬度和 date_taken 来自素材目录。u 为初始构图的横向位置，不代表正北方向。
const originals = new Map([
  [27, 'xiequ_yuan', '2018-04-16', 0.42, 0],
  [28, 'zhengyang_gate', '2018-04-16', 0.793, 16],
  [29, 'mutianyu', '2018-04-15', 0.618, -3],
].map(([id, slug, date, u, pitch]) => [id, {
  url: '/panoramas/' + slug + '.jpg', source: 'https://polyhaven.com/a/' + slug,
  author: 'Greg Zaal / Poly Haven', license: 'CC0', licenseUrl: 'https://polyhaven.com/license',
  date, u, pitch, width:8192, height:4096, heading:null,
}]))

// 内置底片与原档案坐标绑定。保留仅传 {id} 的目录查询，传了坐标就要两项都匹配。
const positions = new Map(spots.map(({id,lng,lat}) => [id, {lng,lat}]))
function originalSite(spot) {
  if (!spot || spot.is_custom || spot.temporary) return false
  const point = positions.get(spot.id)
  if (!point) return false
  if (!Object.hasOwn(spot,'lng') && !Object.hasOwn(spot,'lat')) return true
  return point.lng === spot.lng && point.lat === spot.lat
}

export function referencePhoto(spot) {
  if (originalSite(spot)) return references.get(spot.id)
}

export function reviewedPhotos(spot) {
  const items = reviewedNotes(spot)?.photos
  if (!Array.isArray(items)) return []
  const prefix = String(spot.id).padStart(2,'0') + '_P'
  return items.filter(p => typeof p?.id === 'string' && p.id.startsWith(prefix) &&
    /^[0-9]+_P(?!00)[0-9]{2}$/.test(p.id) && typeof p.src === 'string' && p.src.startsWith('/photos/' + p.id + '.') &&
    /^\/photos\/[0-9]+_P[0-9]{2}\.(jpe?g|png|webp)$/i.test(p.src) &&
    ['同站位','同景区','周边参考','位置未知'].includes(p.relation) &&
    !(p.relation === '同站位' && p.distance_km) &&
    /^https?:\/\//i.test(p.url) && /^https?:\/\//i.test(p.licenseUrl)).map(p => ({
    ...p,
    locationLabel: p.relation +
      (Number.isFinite(p.distance_km) && p.distance_km >= 0 ? ' · 距站位约 ' + p.distance_km + ' km' : ''),
  }))
}

export function publishedPanorama(spot) {
  if (originalSite(spot) && originals.has(spot.id)) return originals.get(spot.id)
  const pano = reviewedNotes(spot)?.panorama
  if (pano?.relation === '同站位' && Number.isInteger(pano.width) && pano.width > 0 &&
      Number.isInteger(pano.height) && pano.width === 2*pano.height && pano.width <= 12000 &&
      pano.author && pano.license && /^https?:\/\//i.test(pano.source) && /^https?:\/\//i.test(pano.licenseUrl) &&
      typeof pano.id === 'string' && pano.id.startsWith(String(spot.id).padStart(2,'0') + '_V') &&
      typeof pano.url === 'string' && /^\/panoramas\/\d+_V(?!00)\d\d\.(jpe?g|png|webp)$/.test(pano.url) &&
      pano.url.startsWith('/panoramas/'+pano.id+'.')) return pano
}

// 仅返回可公开统计的覆盖标记。自选文件、独立街景不参与统计，外部作品单列。
export function publishedMedia(spot) {
  return {
    has_photo: !!referencePhoto(spot) || reviewedPhotos(spot).length > 0,
    has_panorama: !!publishedPanorama(spot),
    has_online_panorama: !!onlinePanorama(spot),
  }
}
