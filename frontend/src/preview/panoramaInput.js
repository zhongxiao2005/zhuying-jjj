const maxBytes = 40 * 1024 * 1024
const corrupt = '图片损坏或解码失败，请重新导出全景照片'
const partial = '照片标记为局部全景，请使用完整的 360° × 180° 全景照片'

// 只提取全景投影、裁切和图像中轴方向。InitialViewHeadingDegrees 是推荐初始视角。
function readXmp(bytes, fields) {
  const text = new TextDecoder().decode(bytes)
  const tags = /(?:^|[<\s])GPano:(ProjectionType|PoseHeadingDegrees|FullPano(?:Width|Height)Pixels|CroppedArea(?:ImageWidth|ImageHeight|Left|Top)Pixels)\s*(?:=\s*["']([^"']*)["']|>([^<]*)<)/gi
  for (const [, name, attribute, content] of text.matchAll(tags)) {
    fields[name.toLowerCase()] = (attribute ?? content).trim()
  }
}

function checkXmp(fields, info) {
  if (fields.projectiontype != null && fields.projectiontype.toLowerCase() !== 'equirectangular') {
    throw new Error('仅支持等距柱状投影（equirectangular）的球面全景照片')
  }
  for (const axis of ['width', 'height']) {
    const crop = Number(fields['croppedareaimage' + axis + 'pixels'] ?? info[axis])
    const full = Number(fields['fullpano' + axis + 'pixels'] ?? crop)
    if (full !== crop || !Number.isInteger(crop) || crop <= 0) throw new Error(partial)
  }
  if (fields.fullpanowidthpixels && fields.fullpanoheightpixels &&
    Number(fields.fullpanowidthpixels) !== 2 * Number(fields.fullpanoheightpixels)) throw new Error(partial)
  if (Number(fields.croppedarealeftpixels ?? 0) !== 0 || Number(fields.croppedareatoppixels ?? 0) !== 0) {
    throw new Error(partial)
  }
  const value = fields.poseheadingdegrees
  const heading = Number(value)
  return /^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && heading < 360 ? heading : null
}

// 在浏览器解码前检查像素上限。只看容器头和 XMP 段，跳过压缩像素及 EXIF。
function inspect(bytes, fields) {
  const data = new DataView(bytes.buffer)
  const tag = i => String.fromCharCode(...bytes.subarray(i, i + 4))
  let width, height
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 4 <= bytes.length && bytes[i] === 0xff) {
      while (bytes[i] === 0xff) i++
      const marker = bytes[i++]
      const size = data.getUint16(i)
      if (size < 2 || i + size > bytes.length) throw new Error(corrupt)
      if (marker === 0xda) {
        // 部分浏览器会容忍缺失尾部的 JPEG，显示一片灰色。
        for (let j = bytes.length - 2; j >= i + size; j--) {
          if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) return { width, height }
        }
        break
      }
      if (marker >= 0xc0 && marker <= 0xc3) {
        height = data.getUint16(i + 3)
        width = data.getUint16(i + 5)
      }
      if (fields && marker === 0xe1 && tag(i + 2) === 'http') readXmp(bytes.subarray(i + 2, i + size), fields)
      i += size
    }
  } else if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a) {
    width = data.getUint32(16)
    height = data.getUint32(20)
    for (let i = 8; i + 12 <= bytes.length;) {
      const size = data.getUint32(i), type = tag(i + 4)
      if (i + size + 12 > bytes.length) throw new Error(corrupt)
      if (type === 'acTL') throw new Error('请选择静态全景照片')
      if (fields && (type === 'iTXt' || type === 'tEXt') && tag(i + 8) === 'XML:') {
        readXmp(bytes.subarray(i + 8, i + 8 + size), fields)
      }
      if (type === 'IEND') return { width, height }
      i += size + 12
    }
  } else if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
    const end = 8 + data.getUint32(4, true)
    if (end > bytes.length) throw new Error(corrupt)
    let canvasWidth, canvasHeight
    for (let i = 12; i + 8 <= end;) {
      const type = tag(i), size = data.getUint32(i + 4, true), at = i + 8
      if (at + size > end) throw new Error(corrupt)
      if (type === 'ANIM' || (type === 'VP8X' && (bytes[at] & 2))) throw new Error('请选择静态全景照片')
      if (fields && type === 'XMP ') readXmp(bytes.subarray(at, at + size), fields)
      if (type === 'VP8X') {
        if (size !== 10 || canvasWidth) throw new Error(corrupt)
        canvasWidth = (data.getUint32(at + 3, true) >>> 8) + 1
        canvasHeight = (data.getUint32(at + 6, true) >>> 8) + 1
      } else if (type === 'VP8 ') {
        if (size < 10 || width) throw new Error(corrupt)
        width = data.getUint16(at + 6, true) & 0x3fff
        height = data.getUint16(at + 8, true) & 0x3fff
      } else if (type === 'VP8L') {
        if (size < 5 || width) throw new Error(corrupt)
        const dims = data.getUint32(at + 1, true)
        width = (dims & 0x3fff) + 1
        height = ((dims >>> 14) & 0x3fff) + 1
      }
      i = at + size + (size % 2)
    }
    if (canvasWidth && (canvasWidth !== width || canvasHeight !== height)) throw new Error(corrupt)
    return { width, height }
  } else {
    throw new Error('请选择 JPEG、PNG 或 WebP 格式的全景照片')
  }
  throw new Error(corrupt)
}

// 普通实拍只复用静态图片容器检查，不读取全景标记和 EXIF。
export async function photoSize(file) {
  try {
    const size = inspect(new Uint8Array(await file.arrayBuffer()))
    if (size.width && size.height) return size
  } catch { /* 损坏、动画、格式不受支持统一提示 */ }
  throw new Error('请选择完整、静态的 JPEG、PNG 或 WebP 照片')
}

// 2:1 只能作为必要条件，覆盖范围仍需用户核对。
export async function readPanorama(file) {
  if (!(file instanceof Blob) || !file.size) throw new Error('请选择非空的全景照片')
  if (file.size > maxBytes) throw new Error('全景照片不能超过 40 MB')
  const fields = {}
  let info
  try {
    info = inspect(new Uint8Array(await file.arrayBuffer()), fields)
  } catch (error) {
    if (error instanceof RangeError || error instanceof DOMException) throw new Error(corrupt)
    throw error
  }
  const { width, height } = info
  if (!width || !height) throw new Error(corrupt)
  if (width < 1024) throw new Error('全景照片宽度至少为 1024 像素')
  if (width > 12000 || height > 6000) throw new Error('请将全景照片缩小至 12000 × 6000 像素以内')
  if (width !== height * 2) throw new Error('请使用宽高比为 2:1 的完整球面全景照片')
  const heading = checkXmp(fields, info)
  let bitmap
  try {
    bitmap = await createImageBitmap(file, { resizeWidth: 256 })
    if (bitmap.height !== 128) throw new Error(corrupt)
  } catch {
    throw new Error(corrupt)
  } finally {
    bitmap?.close()
  }
  return { width, height, heading }
}
