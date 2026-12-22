// 时刻预览只调整实拍原有像素的曝光、饱和度和色温，不绘制新景物。
// 按太阳高度（度）插值。参数为曝光系数、饱和度、红绿蓝增益、亮部暖色强度。
const tones = [
  [-12, 0.24, 0.36, 0.51, 0.77, 1.35, 0],
  [-6,  0.49, 0.61, 0.68, 0.89, 1.35, 0.09],
  [-3,  0.64, 0.69, 0.92, 0.90, 1.24, 0.33],
  [0,   0.76, 0.74, 1.09, 0.93, 1.04, 0.61],
  [4,   0.86, 0.90, 1.12, 0.98, 0.89, 0.43],
  [12,  0.96, 0.97, 1.04, 1.00, 0.96, 0.13],
  [28,  1.02, 1.00, 1.00, 1.00, 1.00, 0],
]
const clamp = x => Math.min(1,Math.max(0,x))
export function relight(pixels, altitude, weather, blocked, nightShot) {
  let i = 1
  while (i < tones.length - 1 && altitude > tones[i][0]) i++
  const a = tones[i-1], b = tones[i]
  const t = clamp((altitude-a[0])/(b[0]-a[0]))
  const [,exposure,saturation,red,green,blue,warmth] = a.map((x,j) => x+(b[j]-x)*t)
  const cloud = weather.cloud / 100
  const night = clamp((-altitude-4)/8)
  const moon = night * weather.moon / 100
  const strength = warmth*(1-cloud*0.45)*(blocked ? 0.7 : 1)
  const light = exposure * (1-cloud*0.11) * (blocked ? 0.91 : 1) + moon*0.055
  const sat = saturation * (1-cloud*0.1)
  for (let p=0; p<pixels.length; p+=4) {
    const r=pixels[p], g=pixels[p+1], b=pixels[p+2]
    const y = 0.213*r + 0.715*g + 0.072*b
    // 亮部与阴影分开处理，保留反光和原片纹理。夜景底片保留灯光。
    const high = (y/255)**2
    const gain = light + night*high*(nightShot ? 0.69 : 0.12)
    const glow = strength * high * 130
    const cool = (1-y/255)*strength*11
    pixels[p] = (y + (r-y)*sat) * gain * red + glow - cool
    pixels[p+1] = (y + (g-y)*sat) * gain * green + glow*0.38
    pixels[p+2] = (y + (b-y)*sat) * gain * blue - glow*0.46 + cool
  }
}
