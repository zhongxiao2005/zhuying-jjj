import { unique, xy } from './nearby.js'

export function bounds(points) {
  const xs = points.map(p=>p[0]), ys = points.map(p=>p[1])
  return [[Math.min(...xs),Math.min(...ys)],[Math.max(...xs),Math.max(...ys)]]
}
export function rectangle([[x,y],[u,v]]) {
  return [[x,y],[u,y],[u,v],[x,v]]
}
export const same = (a,b) => a?.[0]===b[0] && a[1]===b[1]

// 射线判定与面积积分使用经纬度直边。直接投影两端再连线会改变斜边的位置。
// 只给绘制用的副本插值，含最后一条闭合边。京津冀内每段纬差不超过 0.01°，
// 墨卡托投影弦高折算地面小于 3 cm。经线和纬线投影后仍是直线。
export function displayEdges(vertices, closed) {
  if (vertices.length < 2) return vertices
  const out = [vertices[0]]
  const count = closed ? vertices.length : vertices.length - 1
  for (let i=0; i<count; i++) {
    const [x,y] = vertices[i]
    const next = vertices[(i+1) % vertices.length]
    const dx = next[0]-x, dy = next[1]-y
    const pieces = dx ? Math.min(1024, Math.ceil(Math.abs(dy)/0.01)) : 1
    for (let j=1; j<pieces; j++) out.push([x+dx*j/pieces, y+dy*j/pieces])
    out.push(next)
  }
  return out
}

export function parseVertices(text) {
  return text.trim().split(/\n|;|；/).map(line => {
    const pair = line.trim().split(/\s*[,，]\s*|\s+/).map(s=>s ? Number(s) : NaN)
    if (pair.length!==2 || !pair.every(Number.isFinite) || Math.abs(pair[0])>180 || Math.abs(pair[1])>85)
      throw Error('每行填写经度和纬度，用逗号分隔。纬度限 ±85°。')
    return pair
  })
}

// 十进制经纬度在相减前就有舍入误差。经度误差对叉积的影响随纬度跨度增长，反之亦然。
// 用三点的跨度保证交换边的起终点时容差一致，避免固定缓冲距离吞掉邻近的区外点。
function side([x,y],[u,v],[a,b]) {
  const det = (u-x)*(b-y) - (v-y)*(a-x)
  const spanX = Math.max(x,u,a) - Math.min(x,u,a)
  const spanY = Math.max(y,v,b) - Math.min(y,v,b)
  const tolerance = 4 * Number.EPSILON * (
    Math.max(Math.abs(x),Math.abs(u),Math.abs(a))*spanY +
    Math.max(Math.abs(y),Math.abs(v),Math.abs(b))*spanX
  )
  return Math.abs(det) <= tolerance ? 0 : Math.sign(det)
}
function between([x,y],[u,v],[a,b]) {
  return a>=Math.min(x,u) && a<=Math.max(x,u) && b>=Math.min(y,v) && b<=Math.max(y,v)
}
function intersects(a,b,c,d) {
  const u=side(a,b,c), v=side(a,b,d), x=side(c,d,a), y=side(c,d,b)
  return u*v<0 && x*y<0 || !u && between(a,b,c) || !v && between(a,b,d)
    || !x && between(c,d,a) || !y && between(c,d,b)
}

export function polygon(points) {
  const p = points.filter((v,i)=>!same(points[i-1],v))
  if (p.length>1 && same(p.at(-1),p[0])) p.pop()
  const n=p.length
  if (new Set(p.map(String)).size<3) throw Error('至少需要三个不同顶点。')
  if (p.every(v=>!side(p[0],p[1],v))) throw Error('顶点共线，面积为零。')
  for (let i=0;i<n;i++) {
    const a=p[i], b=p[(i+1)%n], c=p[(i+2)%n]
    if (!side(a,b,c) && !between(a,c,b)) throw Error('相邻边折返重叠，请撤销修正。')
    for (let j=i+2;j<n;j++) {
      if (!i && j===n-1) continue
      if (intersects(a,b,p[j],p[(j+1)%n])) throw Error('选区自交，请撤销或重新录入顶点。')
    }
  }
  return p
}

export function inside(spots, vertices) {
  const [lo,hi]=bounds(vertices)
  return unique(spots).filter(s=>{
    const p=xy(s)
    if (!between(lo,hi,p)) return false
    let hit=false
    for (let i=0;i<vertices.length;i++) {
      const a=vertices[i], b=vertices[(i+1)%vertices.length], sign=side(a,b,p)
      if (!sign && between(a,b,p)) return true
      // 半开纬度区间，水平射线穿过共享顶点时只计一次。
      if ((a[1]>s.lat)!==(b[1]>s.lat) && (sign>0)===(b[1]>a[1])) hit=!hit
    }
    return hit
  })
}
