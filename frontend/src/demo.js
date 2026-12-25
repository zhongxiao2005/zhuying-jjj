// 前 20 处取自交接文档 8.2。新增点按实拍或景区坐标定位，暗夜等级均为示意。
export const spots = [
  [1, '东灵山', '北京', 115.50, 39.98, 2303, 3, '日出、云海、星空', '东灵山主峰'],
  [2, '海陀山', '北京', 115.78, 40.58, 2241, 3, '日出、云海、星空', '海陀山主峰'],
  [3, '百花山', '北京', 115.58, 39.84, 1991, 3, '云海、星空、日出', '百花山主峰'],
  [4, '箭扣长城', '北京', 116.53, 40.47, 700, 4, '长城、日出', '箭扣长城敌楼'],
  [5, '白河峡谷', '北京', 116.45, 40.62, 400, 4, '星空、峡谷、日出', '白河峡谷山脊'],
  [6, '景山公园万春亭', '北京', 116.394, 39.925, 88, 9, '蓝调、都市、日落', '故宫紫禁城'],
  [7, '国贸 CBD 观景位', '北京', 116.462, 39.909, 120, 9, '蓝调、都市、日落', '中国尊'],
  [8, '雾灵山', '河北', 117.48, 40.59, 2118, 3, '日出、云海、星空', '雾灵山主峰'],
  [9, '小五台山', '河北', 114.83, 39.98, 2882, 2, '雪山、星空、日出', '小五台东台'],
  [10, '金山岭长城', '河北', 117.24, 40.68, 700, 4, '长城、日出、日落', '金山岭敌楼'],
  [11, '塞罕坝国家森林公园', '河北', 117.27, 42.40, 1500, 2, '星空、森林、日出', '塞罕塔'],
  [12, '丰宁坝上', '河北', 116.60, 41.60, 1600, 2, '星空、草原、日出', null],
  [13, '北戴河鸽子窝', '河北', 119.53, 39.83, 20, 5, '海景、日出', '鹰角亭'],
  [14, '阿那亚礼堂', '河北', 119.28, 39.70, 5, 4, '海景、蓝调、日出', '阿那亚礼堂'],
  [15, '白洋淀', '河北', 116.00, 38.90, 8, 5, '日出、水景', null],
  [16, '狼牙山', '河北', 115.20, 39.10, 1105, 4, '山景、日出', '狼牙山主峰'],
  [17, '天津之眼', '天津', 117.185, 39.154, 10, 8, '蓝调、都市、日落', '天津之眼摩天轮'],
  [18, '盘山', '天津', 117.28, 40.10, 864, 4, '山景、云海、日出', '盘山主峰'],
  [19, '于家堡滨海天际线', '天津', 117.70, 39.00, 10, 7, '蓝调、海景、日落', '于家堡建筑群'],
  [20, '黄崖关长城', '天津', 117.30, 40.25, 300, 4, '长城、日出', '黄崖关敌楼'],
  [21, '苍岩山', '河北', 114.136556, 37.829428, 596, 4, '山景、峡谷、古建', '福庆寺桥楼殿'],
  [22, '赵州桥', '河北', 114.763833, 37.719833, 43, 6, '水景、古建、日落', '赵州桥桥拱'],
  [23, '邢台清风楼', '河北', 114.501961, 37.065831, 75, 8, '古建、都市、蓝调', '清风楼'],
  [24, '涉县娲皇宫补天谷', '河北', 113.617222, 36.643333, 687, 4, '山景、峡谷、云海', '补天谷山脊'],
  [25, '衡水湖', '河北', 115.598574, 37.593628, 19, 5, '日落、水景、蓝调', null],
  [26, '沧州铁狮子', '河北', 117.015889, 38.206056, 8, 6, '古建、日落', '沧州铁狮子'],
  // 全景机位取自 Poly Haven 的拍摄坐标，海拔取 Mapzen DEM 近似地面高程。
  [27, '颐和园谐趣园', '北京', 116.276, 39.9991, 55, 9, '水景、古建、园林', '谐趣园湖畔'],
  [28, '正阳门广场', '北京', 116.397888, 39.900977, 54, 9, '都市、古建、蓝调', '正阳门'],
  [29, '慕田峪长城敌楼', '北京', 116.57, 40.4329, 432, 5, '长城、山景、古建', '敌楼窗洞'],
  // OSM 步行区参考点，站位待现场核实。沿用 Mapzen DEM 估高，不指定拍摄目标。
  [30, '唐山南湖·丹凤朝阳广场', '河北', 118.1516075, 39.6017022, 15, 8, '水景、都市、蓝调', null],
  [31, '廊坊隆福寺广场', '河北', 116.634261, 39.5340509, 19, 8, '古建、日落', null],
].map(([id, name, region, lng, lat, elevation, bortle, themes, target]) => ({
  id, name, region, lng, lat, elevation, bortle, themes: themes.split('、'), target,
}))

const hour = 3600000
const dayMs = 24 * hour
const rad = Math.PI / 180
// 修正浮点运算让 62.5 变成 62.49999999999999 一类的舍入误差。
const percent = value => Math.round(Math.max(0, Math.min(100, value)) + 1e-9)

// 按北京时间取日期，不依赖电脑的时区设置。近似计算京津冀平地日出、日落，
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
