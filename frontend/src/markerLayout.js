// 26px 圆形按钮，额外留 1px 避免浏览器取整时压到相邻点击区。
const separation = 27
const priority = dot => dot.selected ? 0 : dot.pano ? 2 : 1

// 只处理屏幕投影，返回与输入同序的中心和偏移。优先保留选中点，其次是普通机位。
export function placeMarkers(dots) {
  const placed = []
  const result = []
  const order = dots.map((_,i) => i).sort((a,b) => priority(dots[a])-priority(dots[b]))
  for (const i of order) {
    const {x,y} = dots[i]
    const free = (u,v) => placed.every(p => Math.hypot(x+u-p.x, y+v-p.y) >= separation)
    let dx = 0, dy = 0
    if (!free(0,0)) {
      // 从小半径向外找最近空隙。限制查找距离，以免把机位标到远处。
      outer: for (let r=12;r<=124;r+=8) {
        for (let k=0;k<16;k++) {
          const u = Math.round(Math.cos(k*Math.PI/8)*r)
          const v = Math.round(Math.sin(k*Math.PI/8)*r)
          if (free(u,v)) { dx=u; dy=v; break outer }
        }
      }
    }
    result[i] = {x:x+dx, y:y+dy, dx, dy}
    placed.push(result[i])
  }
  return result
}
