import { loadTerrain } from './terrain.js'
import { relight } from './relight.js'

let image, dem, last, sourceKey, controller
// 仅用所选坐标的高程估算山脊遮日。原片视角、季节、建筑、云形都保持原貌。
function mountainShade(sunAz,sunAlt) {
  if (!dem || sunAlt < 0) return null
  const angle = sunAz * Math.PI / 180
  const slope = Math.tan(sunAlt * Math.PI / 180)
  for (let d=20; d<48000; d*=1.03) {
    const height = dem.at(d*Math.sin(angle), d*Math.cos(angle)) - d*d/12742000
    if (height > dem.elevation + 1.65 + d*slope) return true
  }
  return false
}

function draw() {
  if (!image) return
  const {id, weather, original, w, crop} = last
  const {sunAz, sunAlt} = last.sun
  const blocked = last.terrain
    ? (last.terrain.status === 'below_horizon' ? null : last.terrain.blocked)
    : mountainShade(sunAz,sunAlt)
  const scale = Math.min(1, w/image.width, w*0.85/image.height)
  const width = Math.max(1,Math.round(image.width*scale))
  const height = Math.max(1,Math.round(image.height*scale))
  const canvas = new OffscreenCanvas(width,height)
  const ctx = canvas.getContext('2d',{willReadFrequently:true})
  const sw=image.width/crop, sh=image.height/crop
  ctx.drawImage(image,(image.width-sw)/2, (image.height-sh)/2, sw, sh, 0,0,width,height)
  if (!original) {
    const frame = ctx.getImageData(0,0,width,height)
    relight(frame.data,sunAlt,weather,blocked,last.src==='/photos/17.jpg')
    ctx.putImageData(frame,0,0)
  }
  const bitmap = canvas.transferToImageBitmap()
  self.postMessage({id,bitmap,sunAz,sunAlt,blocked,dem:!!dem || !!last.terrain},[bitmap])
}

self.onmessage = async ({data}) => {
  last = data
  if (sourceKey === data.sourceKey) {
    draw()
    return
  }
  sourceKey = data.sourceKey
  controller?.abort()
  controller = new AbortController()
  const signal = controller.signal
  image?.close()
  image = dem = null
  try {
    // 网络图源不可用时仍能显示本地实拍。高程稍后就绪再更新遮挡判断。
    const blob = data.file || await fetch(data.src,{signal}).then(r => {
      if (!r.ok) throw Error('实拍底片缺失')
      return r.blob()
    })
    let decoded = await createImageBitmap(blob)
    if (signal.aborted) return decoded.close()
    // 视窗最长 1440 像素、最多裁切 2 倍，保留更大的完整位图只会挤占地图显存。
    const ratio = 2880 / Math.max(decoded.width,decoded.height)
    if (ratio < 1) {
      const raw = decoded
      try {
        decoded = await createImageBitmap(raw, {
          resizeWidth:Math.max(1,Math.round(raw.width*ratio)),
          resizeHeight:Math.max(1,Math.round(raw.height*ratio)),resizeQuality:'high',
        })
      } finally { raw.close() }
      if (signal.aborted) return decoded.close()
    }
    image = decoded
    draw()
  } catch {
    if (signal.aborted) return
    image?.close()
    image = null
    self.postMessage({id:last.id,error:true})
    sourceKey = null
    return
  }
  // 优先使用本机地平线。只有公开实拍在旧版或离线时才回退到单独请求高程。
  if (!data.fallbackDEM) return
  try {
    const terrain = await loadTerrain(data.spot, AbortSignal.any([signal,AbortSignal.timeout(12000)]))
    if (signal.aborted) return
    dem = terrain
    draw()
  } catch {
    // 缺少真实高程时不判断遮挡、不合成山脊。
  }
}
