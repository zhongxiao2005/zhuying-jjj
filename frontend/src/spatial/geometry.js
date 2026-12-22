import { unique, xy } from './nearby.js'

export function bounds(points) {
  const xs = points.map(p=>p[0]), ys = points.map(p=>p[1])
  return [[Math.min(...xs),Math.min(...ys)],[Math.max(...xs),Math.max(...ys)]]
}
export function rectangle([[x,y],[u,v]]) {
  return [[x,y],[u,y],[u,v],[x,v]]
}
export const same = (a,b) => a?.[0]===b[0] && a[1]===b[1]

export function parseVertices(text) {
  return text.trim().split(/\n|;|；/).map(line => {
    const pair = line.trim().split(/[,，\s]+/).map(s=>s ? Number(s) : NaN)
    if (pair.length!==2 || !pair.every(Number.isFinite) || Math.abs(pair[0])>180 || Math.abs(pair[1])>85)
      throw Error('每行填写经度和纬度，用逗号分隔。纬度限 ±85°。')
    return pair
  })
}

// 叉积符号。容差仅吸收双精度运算的末位误差。
function side([x,y],[u,v],[a,b]) {
  const l = (u-x)*(b-y), r = (v-y)*(a-x)
  return Math.abs(l-r) <= 8*Number.EPSILON*(Math.abs(l)+Math.abs(r)) ? 0 : Math.sign(l-r)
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
