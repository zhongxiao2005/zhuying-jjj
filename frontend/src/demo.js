// 离线与数据库共用一份内置目录。旧编号不复用，避免历史计划指向新景点。
import records from '../../data/spots.json' with { type:'json' }
import peaks from '../../data/peaks.json' with { type:'json' }
import sources from '../../data/spot-sources.json' with { type:'json' }

const targets = new Map(peaks.map(p => [p.id,p.name]))
export const spots = records.map(({id,name,region,district,lng,lat,elevation,bortle_level,themes,target_peak_id}) => ({
  id, name, region, district, lng, lat, elevation, bortle:bortle_level, themes,
  target:targets.get(target_peak_id) ?? null,
}))
export const districts = [...new Set(spots.map(s => s.district))].sort((a,b) => a.localeCompare(b,'zh-CN'))
const locations = new Map(spots.map(s => [s.id, s]))
const references = new Map(sources.map(s => [s.spot_id,s]))
function atLocation(spot, index) {
  const row = index.get(spot?.id)
  if (row && !spot.is_custom && !spot.temporary && spot.lng === row.lng && spot.lat === row.lat) return row
}
export const districtOf = spot => atLocation(spot, locations)?.district
export const sourceOf = spot => atLocation(spot, references)

const hour = 3600000
const dayMs = 24 * hour
const rad = Math.PI / 180
// 修正浮点运算让 62.5 变成 62.49999999999999 一类的舍入误差。
const percent = value => Math.round(Math.max(0, Math.min(100, value)) + 1e-9)

// 按北京时间取日期，不依赖电脑的时区设置。近似计算北京平地日出、日落，
// 未计入山脊遮挡和观测点海拔。仅供临时选点和天文接口不可用时使用。
export function sunTimes({ lng, lat }, ms) {
  const localDay = Math.floor((ms + 8 * hour) / dayMs) * dayMs
  const year = new Date(localDay).getUTCFullYear()
  const dayOfYear = 1 + (localDay - Date.UTC(year, 0, 1)) / dayMs
  const b = (dayOfYear - 81) * 360 / 365 * rad
  const correction = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b)
  const declination = 23.44 * rad * Math.sin(b)
  const latitude = lat * rad
  const cosAngle = (Math.sin(-0.833 * rad) - Math.sin(latitude) * Math.sin(declination))
    / (Math.cos(latitude) * Math.cos(declination))
  const halfDay = Math.acos(Math.max(-1, Math.min(1, cosAngle))) / rad * 4
  const noon = 720 - lng * 4 - correction // UTC 分钟
  return {
    sunrise: localDay + Math.round(noon - halfDay) * 60000,
    sunset: localDay + Math.round(noon + halfDay) * 60000,
  }
}

// 时间轴演示用。用不同周期的波形模拟云层变化，回到同一时刻数据保持一致。
export function conditions({ lng, lat, elevation = 0, bortle = 5 }, ms) {
  const t = (ms / hour + 8 - 16.5) * Math.PI / 12
  const offset = (lng - 117.2) * 2 + (lat - 40.6) * 3
  const low = percent(26 - 18 * Math.cos(t + offset) + 8 * Math.sin(0.5 * t + offset))
  const mid = percent(30 + 22 * Math.sin(t + offset) + 6 * Math.sin(1.5 * t))
  const high = percent(33 + 11 * Math.cos(2 * t - offset) + 20 * Math.sin(t - offset))
  const cloud = percent(100 - (100 - low) * (100 - mid) * (100 - high) / 10000)
  const visibility = Math.round(28 - low * 0.42 + 3 * Math.sin(t - offset)) // km
  const wind = Math.round(14 - 8 * Math.cos(2 * t + offset) + elevation / 350) // km/h
  const season = 2 * Math.PI * (ms - Date.UTC(2000, 0, 15)) / (365.25 * dayMs)
  const temperature = Math.round(13 - 16 * Math.cos(season) + 5 * Math.cos(t + 0.5) - elevation * 0.006)
  const access = percent(98 - elevation / 40) // 暂按海拔模拟抵达友好度

  // 以一次新月为起点，按平均朔望月估算月面照明百分比。
  const cycles = (ms - Date.UTC(2000, 0, 6, 18, 14)) / (29.53059 * dayMs)
  const moon = percent(50 * (1 - Math.cos(2 * Math.PI * cycles)))

  // 交接文档第 11 节。日景、星空共用能见度和风速档位，权重不同。
  const clear = Math.min(1, visibility / 20)
  const calm = wind <= 15 ? 1 : wind <= 25 ? 0.5 : 0
  const sunsetCloud = Math.max(0, 15 - Math.abs((mid + high) / 2 - 40) * 0.75)
  const day = percent((100 - low) * 0.45 + sunsetCloud + 15 * clear + 10 * calm + 15)
  const night = percent((10 - bortle) / 9 * 40 + (100 - cloud) * 0.4
    + 6 * clear + 4 * calm + (100 - moon) * 0.1)
  return { low, mid, high, cloud, visibility, wind, temperature, day, night, moon, access }
}
