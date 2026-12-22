// 理想直线投影镜头。角度用度，传感器与焦距用毫米，目标距离及覆盖宽高用米。
const rad = Math.PI / 180
const epsilon = 1e-10

export function frameGeometry({ bearing, elevation, distance, focal = 35, crop = 1, portrait = false }) {
  if (![bearing, elevation, distance, focal].every(Number.isFinite) || Math.abs(elevation) >= 90 ||
      distance <= 0 || focal < 14 || focal > 400 || ![1, 1.5].includes(crop)) return null
  const halfX = (portrait ? 12 : 18) / crop / focal
  const halfY = (portrait ? 18 : 12) / crop / focal
  // 地表测地距离近似为水平距离，覆盖面过目标顶部且与镜头光轴垂直。
  const depth = distance / Math.cos(elevation * rad)
  return {
    bearing, elevation, distance, halfX, halfY,
    fov: 2 * Math.atan(halfX) / rad, vertical: 2 * Math.atan(halfY) / rad,
    width: 2 * halfX * depth, height: 2 * halfY * depth,
    horizonY: 0.5 + Math.tan(elevation * rad) / (2 * halfY),
  }
}

// 将天体中心方向分解为相机坐标系的右、上、前。图像左上角为 (0,0)，右下角为 (1,1)。
export function projectDirection(frame, direction) {
  if (!frame || !Number.isFinite(direction?.azimuth) || !Number.isFinite(direction?.elevation) ||
      Math.abs(direction.elevation) > 90) return null
  const yaw = (direction.azimuth - frame.bearing) * rad
  const pitch = frame.elevation * rad, alt = direction.elevation * rad
  const right = Math.cos(alt) * Math.sin(yaw), flat = Math.cos(alt) * Math.cos(yaw)
  const up = Math.sin(alt) * Math.cos(pitch) - flat * Math.sin(pitch)
  const forward = Math.sin(alt) * Math.sin(pitch) + flat * Math.cos(pitch)
  if (forward <= epsilon) return { inside:false, position:'画外 · 侧后方' }
  const x = 0.5 + right / (2 * forward * frame.halfX)
  const y = 0.5 - up / (2 * forward * frame.halfY)
  const side = x < -epsilon ? '左' : x > 1 + epsilon ? '右' : ''
  const height = y < -epsilon ? '上' : y > 1 + epsilon ? '下' : ''
  if (side || height) return { inside:false, position:'画外 · ' + side + height + '方' }
  const clamp = v => Math.max(0, Math.min(1, v))
  return { inside:true, position:'框内', x:clamp(x), y:clamp(y) }
}
