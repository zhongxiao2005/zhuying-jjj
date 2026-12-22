// Mapzen Terrain Tiles · AWS Open Data。仅缓存解码后的高程，24 块约 6 MB。
const cache = new Map()
const size = 256
const base = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium'

async function readTile(key, signal) {
  if (cache.has(key)) {
    const tile = cache.get(key)
    cache.delete(key)
    cache.set(key, tile)
    return tile
  }
  const response = await fetch(`${base}/${key}.png`, {
    signal, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
  })
  if (!response.ok) throw new Error(`高程瓦片加载失败：${response.status}`)
  const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' })
  const canvas = new OffscreenCanvas(size, size)
  const ctx = canvas.getContext('2d')
  try {
    signal?.throwIfAborted()
    if (image.width !== size || image.height !== size) throw new Error('高程瓦片尺寸异常')
    ctx.drawImage(image, 0, 0)
  } finally {
    image.close()
  }
  const rgba = ctx.getImageData(0, 0, size, size).data
  const tile = new Float32Array(size * size)
  for (let i = 0; i < tile.length; i++) {
    const p = i * 4
    tile[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768
  }
  cache.set(key, tile)
  if (cache.size > 24) cache.delete(cache.keys().next().value)
  return tile
}

// Web Mercator 局部比例尺。多留一个像素供边缘双线性插值。
function bounds({ lng, lat }, z, radius) {
  const phi = lat * Math.PI / 180
  const world = size * 2 ** z
  const step = 40075016.686 * Math.cos(phi) / world
  const u = (lng / 360 + 0.5) * world
  const v = (1 - Math.asinh(Math.tan(phi)) / Math.PI) * world / 2
  const r = radius / step + 1
  const left = Math.floor((u - r) / size)
  const top = Math.floor((v - r) / size)
  const cols = Math.floor((u + r) / size) - left + 1
  const rows = Math.floor((v + r) / size) - top + 1
  return { z, step, u, v, left, top, cols, rows, count: cols * rows }
}

// 先拼接再采样，这样落在两块瓦片交界处的高度也连续。
async function layer({ z, step, u, v, left, top, cols, rows, count }, signal) {
  const width = cols * size
  const height = rows * size
  const data = new Float32Array(width * height)
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const x = i % cols
    const y = Math.floor(i / cols)
    const tile = await readTile(`${z}/${left + x}/${top + y}`, signal)
    for (let j = 0; j < size; j++) {
      data.set(tile.subarray(j * size, (j + 1) * size), (y * size + j) * width + x * size)
    }
  }))
  const cx = u - left * size - 0.5
  const cy = v - top * size - 0.5
  return (east, north) => {
    const x = Math.max(0, Math.min(width - 1, cx + east / step))
    const y = Math.max(0, Math.min(height - 1, cy - north / step))
    const ix = Math.min(Math.floor(x), width - 2)
    const iy = Math.min(Math.floor(y), height - 2)
    const i = iy * width + ix
    const a = data[i] + (data[i + 1] - data[i]) * (x - ix)
    const b = data[i + width] + (data[i + width + 1] - data[i + width]) * (x - ix)
    return a + (b - a) * (y - iy)
  }
}

export async function loadTerrain(spot, signal) {
  signal?.throwIfAborted()
  const near = bounds(spot, 11, 7000)
  let far = bounds(spot, 9, 50000)
  // 一次最多 6 块。优先保留近景细节，远景按机位距瓦片边界的距离选级。
  while (near.count + far.count > 6 && far.z > 0) far = bounds(spot, far.z - 1, 50000)
  const [close, distant] = await Promise.all([layer(near, signal), layer(far, signal)])
  signal?.throwIfAborted()
  function at(east, north) {
    const d2 = east * east + north * north
    if (d2 <= 5000 ** 2) return close(east, north)
    if (d2 >= 7000 ** 2) return distant(east, north)
    const t = (Math.sqrt(d2) - 5000) / 2000
    const h = close(east, north)
    return h + (distant(east, north) - h) * t * t * (3 - 2 * t)
  }
  return { at, elevation: at(0, 0) }
}
