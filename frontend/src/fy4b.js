// FY-4B AGRI 全圆盘标称投影（星下点 105°E，4 km，零基行列）。
// 后端仅裁出京津冀周边的原生格网。不能把裁片四角当作等经纬度网格。
const width = 168, height = 160, row0 = 336, col0 = 1530
const a = 6378.137, b = 6356.7523, distance = 42164
const q = (b/a)**2
const rad = Math.PI / 180
const scale = 10233137 / 65536 / rad
// 全盘中心行列为 1373.5，纹理坐标需再加半格以对准像元中心。
const originX = 1374 - col0, originY = 1374 - row0

function grid(frame) {
  return frame?.width === width && frame.height === height && frame.row0 === row0 && frame.col0 === col0 &&
    frame.mask?.length === width*height && frame.top?.length === width*height
}

function valid(mask, top) {
  return Number.isInteger(mask) && mask >= 0 && mask <= 4 &&
    Number.isInteger(top) && top >= 0 && top <= 20000 && (!top || mask === 0)
}

export function isFyFrame(frame) {
  if (!grid(frame)) return false
  for (let i = 0; i < width * height; i++) {
    if (!valid(frame.mask[i], frame.top[i])) return false
  }
  return true
}

export function sampleFy(frame, lng, lat) {
  if (!grid(frame) || !Number.isFinite(lng) || !Number.isFinite(lat) ||
      Math.abs(lng) > 180 || Math.abs(lat) > 90) return null
  const lon = (lng-105)*rad, phi = lat*rad
  const sin = Math.sin(phi)
  const radius = a / Math.sqrt(1 - (1-q)*sin*sin)
  const polar = radius * Math.cos(phi)
  const x = polar * Math.cos(lon), y = polar * Math.sin(lon), z = radius*q*sin
  if (distance*x <= a*a) return null // 星下点背面不可见
  const dx = distance - x
  const col = Math.floor(originX + scale * Math.atan2(y, dx))
  const row = Math.floor(originY - scale * Math.atan2(z, Math.hypot(dx, y)))
  if (col < 0 || col >= width || row < 0 || row >= height) return null
  const i = row*width + col
  const mask = frame.mask[i], top = frame.top[i]
  return valid(mask, top) ? {mask,top} : null
}

// 与 sampleFy 共用常量，ll 为 (经度, 纬度)。所有渲染路径用 NEAREST，
// 禁止在云检测类别或云顶高度字节之间做线性混合。
export const fyShader = `
  vec2 fyUV(vec2 ll) {
    vec2 p = radians(ll - vec2(105., 0.));
    float s = sin(p.y);
    float r = ${a} * inversesqrt(1. - ${1-q} * s*s);
    float polar = r*cos(p.y);
    float x = polar*cos(p.x);
    if (x <= ${a*a/distance}) return vec2(-1.);
    float dx = ${distance}. - x;
    float y = polar*sin(p.x);
    float z = r*${q}*s;
    vec2 scan = vec2(atan(y, dx), -atan(z, length(vec2(dx, y))));
    return (vec2(${originX}., ${originY}.) + scan * ${scale}) / vec2(${width}., ${height}.);
  }`

export function fyTexture(frame) {
  if (!isFyFrame(frame)) throw Error('风云四号云图格网或像元异常')
  const bytes = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    bytes[4*i] = frame.mask[i]
    bytes[4*i+1] = frame.top[i] >> 8
    bytes[4*i+2] = frame.top[i] & 255
    bytes[4*i+3] = 255
  }
  return bytes
}

const invalid = ['#cc9dbc','无效']
const legends = {
  fyMask:[['#39fff3','有云'], ['#278fff','可能有云'], ['#9facd6','可能晴空'], ['transparent','晴空'], invalid],
  fyTop:[['#ffe55c','低于 1 km'], ['#ff9539','1–2 km'], ['#ff4767','2–6 km'],
    ['#c47aff','≥6 km'], ['#a5c6df','云顶未采用'], invalid],
}

export function fyLegend(layer) {
  return Object.hasOwn(legends,layer) ? legends[layer] : []
}

export function fyReading(sample) {
  if (!sample || !valid(sample.mask, sample.top) || sample.mask === 4) return '无有效观测'
  const text = legends.fyMask[sample.mask][1]
  if (sample.mask > 1) return text
  return text + (sample.top ? ' · 云顶 ' + sample.top + ' 米' : ' · 暂无可靠云顶高度')
}
