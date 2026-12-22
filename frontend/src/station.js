const finite = Number.isFinite

function station(elevation_m, basis, delta = null, check = false) {
  const delta_m = finite(delta) ? delta : null
  const needs_check = check || basis === 'archive' || basis === 'unknown'
    || (delta_m != null && Math.abs(delta_m) >= 100)
  return { elevation_m, basis, delta_m, needs_check }
}

// 同一批分析结果优先于机位目录。高差始终是地形地面高程减去原始海拔，不加视高。
export function stationOf(spot, forecast = null) {
  const temporary = spot?.temporary || (finite(spot?.id) && spot.id <= 0)
  const original = !temporary && finite(spot?.elevation) ? spot.elevation : null
  const difference = ground => original != null && finite(ground)
    ? Math.round((ground - original) * 10) / 10 : null
  for (const entry of [forecast?.station, spot?.station]) {
    if (entry?.basis === 'unknown') return station(null, 'unknown')
    if (!finite(entry?.elevation_m) || !['dem', 'custom', 'archive'].includes(entry.basis)) continue
    const delta = finite(entry.delta_m) ? entry.delta_m
      : entry.basis === 'dem' ? difference(entry.elevation_m) : null
    const missing = entry.basis === 'dem' && !temporary && delta == null
    return station(entry.elevation_m, entry.basis, delta, entry.needs_check === true || missing)
  }

  // 兼容旧版预报和离线机位。临时选点没有档案，不能把请求中的占位 0 米当成海拔。
  if (!temporary && spot?.is_custom) {
    return original == null ? station(null, 'unknown') : station(original, 'custom')
  }
  const terrain = forecast?.terrain
  const ground = terrain?.dem_elevation
  if (finite(ground)) {
    if (temporary) return station(ground, 'dem')
    const delta = finite(terrain.delta_m) ? terrain.delta_m : difference(ground)
    return station(ground, 'dem', delta, delta == null)
  }
  return original == null ? station(null, 'unknown') : station(original, 'archive')
}

export function radarElevation(station) {
  const value = station?.elevation_m
  return finite(value) ? Math.max(0, Math.min(100, value / 30)) : null
}
