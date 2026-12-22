import { shallowReactive } from 'vue'
import beijing from './photos-beijing.json' with { type: 'json' }
import north from './photos-north.json' with { type: 'json' }
import hebei from './photos-hebei.json' with { type: 'json' }
import tianjin from './photos-tianjin.json' with { type: 'json' }
import shijiazhuang from './photos-shijiazhuang.json' with { type: 'json' }
import south from './photos-handan-xingtai.json' with { type: 'json' }
import east from './photos-hengshui-cangzhou.json' with { type: 'json' }

export const references = new Map([beijing,north,hebei,tianjin,shijiazhuang,south,east].flat().map(photo => [photo.id,photo]))
// 自选图片只在本页内存里使用，不上传，不读取 EXIF 定位。
export const localPhotos = shallowReactive(new Map())
export function hasPhoto(spot) {
  return !!spot && (localPhotos.has(spot.id) || references.has(spot.id))
}
// 下列距离来自素材整理记录，未对当前机位与原片定位做同点核验。
export const distances = { 5:'约 21 km', 8:'约 1 km', 9:'约 13.8 km', 10:'约 1.3 km', 11:'约 1.2 km', 13:'约 0.15 km' }
export function photoLocation(id) {
  if ([22,23,25].includes(id)) return '素材记录 · 原片标注位置，未确认同一机位'
  if (id === 26) return '素材记录 · 古迹位置，拍摄点待核对'
  return distances[id] ? '素材记录 · 距示例点' + distances[id] + '，仅供参考' : '景区参考 · 未确认同一机位'
}
