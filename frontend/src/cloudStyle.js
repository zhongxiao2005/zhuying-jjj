// 同一组数值驱动图例、地图色带和等值线。固定分级，逐帧播放时不按各帧极值拉伸。
// 红外是源图的透明度字节，110 等分界只用于增强显示，不能据此判断有云或无云。
export const bands = { total:'总云', low:'低云', mid:'中云', high:'高云', layers:'叠加' }
export const heights = ['low', 'mid', 'high']
export const heightColors = ['#15e4b6', '#3596ff', '#c66afa']

function rgba(hex, alpha) {
  return [...hex.slice(1).match(/../g).map(c => parseInt(c, 16) / 255), alpha]
}

function scale(ticks, colors, alphas, unit) {
  return {
    ticks,
    colors,
    stops: new Float32Array(ticks.map(v => v / unit)),
    ramp: new Float32Array(colors.flatMap((c, i) => rgba(c, alphas[i]))),
  }
}
export const forecastScale = scale(
  [0, 10, 25, 50, 75, 100],
  ['#081b32', '#2f56c5', '#087fea', '#07d6d1', '#ffe365', '#ff5866'],
  [.52, .80, .91, .94, .96, .97], 100)
export const infraredScale = scale(
  [0, 40, 75, 110, 145, 200],
  ['#081b32', '#081b32', '#214e87', '#07c9e4', '#ffdf5c', '#ff5866'],
  [.50, .50, .76, .92, .96, .97], 255)
export const stackedColors = new Float32Array(heightColors.flatMap(c => rgba(c, 1).slice(0,3)))
