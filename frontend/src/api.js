// 浏览器只访问当前站点，开发和预览时由 Vite 将 /api 转发给本机 FastAPI。
export async function request(path, options = {}) {
  const timeout = AbortSignal.timeout(options.timeout ?? 12_000)
  const response = await fetch('/api' + path, {
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    method: options.method ?? (options.body ? 'POST' : 'GET'),
    ...(options.body && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options.body),
    }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const error = new Error(typeof data?.detail === 'string' ? data.detail : '请求失败，请检查本地服务是否已启动。')
    error.status = response.status
    throw error
  }
  return response.json()
}

function toSpot({ properties, geometry }) {
  const [lng, lat] = geometry.coordinates
  return { ...properties, lng, lat, bortle: properties.bortle_level }
}

export async function listSpots() {
  // 旧版服务并存时需依次核验最多三个本机端口，沿用 12 秒的请求上限。
  const result = await request('/spots')
  if (!result.features.length) throw new Error('尚未导入机位')
  return result.features.map(toSpot)
}

// 新增与编辑共用白名单。本地照片、全景和天气查询授权都不随表单发送。
function spotBody({ name, lng, lat, region, elevation, themes, bortle, difficulty, description, target_peak_id }) {
  return { name, lng, lat, region, elevation, themes, bortle_level: bortle, difficulty, description, target_peak_id }
}

function customPath(spot) {
  if (spot?.is_custom !== true || spot.temporary || !Number.isSafeInteger(spot.id) || spot.id < 1) {
    throw new Error('只能修改或删除已保存的自建机位。')
  }
  if (!/^[0-9]{1,10}$/.test(spot.revision)) {
    throw new Error('缺少有效的机位版本号，请刷新后重新核对。')
  }
  return '/spots/' + spot.id + '?revision=' + spot.revision
}

export async function saveSpot(fields) {
  return toSpot(await request('/spots', { body: spotBody(fields) }))
}

export async function updateSpot(spot, fields) {
  // PUT 要带齐原有的可编辑字段，避免修改名称时丢失关联目标等信息。
  const body = spotBody({ ...spot, ...fields })
  return toSpot(await request(customPath(spot), { method: 'PUT', body }))
}

export async function deleteSpot(spot) {
  return request(customPath(spot) + '&confirm=true', { method: 'DELETE' })
}
