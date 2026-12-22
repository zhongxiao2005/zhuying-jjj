"""公开机位的预计算地平线与临时机位的离线地形粗估。无网络和数据库依赖。

terrain_window(spot, day) 给出当天太阳上缘首次、末次可能可见时间。
terrain_visibility(spot, when) 判断一个带时区时刻，也可将已有太阳方位和
视高度直接传给 visibility_at(get_horizon(spot), azimuth, elevation)。
不可用的机位返回 None，缺测方向的遮挡判断返回 None。
"""

import json
import logging
import math
from datetime import date, datetime, timedelta
from functools import lru_cache
from pathlib import Path

from astral import Observer, sun

from . import profiles
from .planning_time import BEIJING

DATA = Path(__file__).resolve().parents[2] / "data/horizons.json"
STEP = timedelta(seconds=30)
NOTE = ("按机位坐标处 DEM 和 1.65 米视高估算 50 公里内地形对太阳上缘的遮挡。"
        "未单独建模建筑、树木，不含天气影响。首末可见之间也可能被山脊遮挡。")
LOG = logging.getLogger(__name__)
# z10 在本区像元间隔约 112–124 米。近处加密，中远处逐步放宽径向间距。
LOCAL_RINGS = ((0, 2000, 50), (2000, 8000, 100), (8000, 24000, 200))
LOCAL_ARCS = tuple(
    (math.sin(d/profiles.R), math.cos(d/profiles.R))
    for start, end, step in LOCAL_RINGS
    for d in range(start+step, end+1, step)
)


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def _dip(height):
    # 扫描范围外仍受地球本体遮挡，以海平面切线为下限。
    return -math.degrees(math.acos(profiles.R / (profiles.R + max(0.0, height))))


@lru_cache(maxsize=1)
def _read(path, stamp):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if (data["version"] != 1 or data["step_deg"] != 0.5 or data["radius_m"] != 50_000
                or data["eye_height_m"] != 1.65 or data["earth_radius_m"] != 6_371_008.8):
            raise ValueError("不支持的地形地平线数据版本")
        result = {}
        for key, entry in data["spots"].items():
            dem = entry["dem_elevation"]
            angles = tuple(entry["angles"])
            if (not all(_finite(entry[k]) for k in ("dem_elevation", "lng", "lat", "nominal_elevation"))
                    or not -500 <= dem <= 9000 or len(angles) != 720
                    or any(a is not None and (not _finite(a) or abs(a) > 90) for a in angles)
                    or not any(a is not None for a in angles)):
                continue
            dip = _dip(dem + data["eye_height_m"])
            result[key] = {
                "quality": "detailed",
                "lng": entry["lng"], "lat": entry["lat"],
                "nominal_elevation": entry["nominal_elevation"], "dem_elevation": dem,
                "delta_m": round(dem - entry["nominal_elevation"], 1),
                "eye_height_m": data["eye_height_m"], "radius_m": data["radius_m"],
                "step_deg": data["step_deg"], "complete_directions": len(angles)-angles.count(None),
                "open_horizon_deg": dip, "angles": angles,
                "source": data["source"], "attribution": data["attribution"], "note": NOTE,
            }
        return result
    except (OSError, KeyError, AttributeError, TypeError, ValueError, OverflowError) as exc:
        LOG.warning("地形地平线不可用，保留原天文计算。%s", exc)
        return {}


def get_horizon(spot: dict) -> dict | None:
    """只对公开编号和坐标同时匹配的机位返回地平线，避免坐标漂移或复用编号。"""
    sid = spot.get("id")
    if (type(sid) is not int or sid <= 0 or spot.get("is_custom") or spot.get("temporary")
            or not all(_finite(spot.get(k)) for k in ("lng", "lat"))):
        return None
    try:
        stamp = DATA.stat().st_mtime_ns
    except OSError:
        return None
    profile = _read(DATA, stamp).get(str(sid))
    if not profile or any(abs(spot[k] - profile[k]) > 1e-6 for k in ("lng", "lat")):
        return None
    return profile.copy()


def station(spot: dict, profile: dict | None = None) -> dict:
    """地图坐标处的站位海拔，不含 1.65 米视高。档案值及原始三维坐标保持不变。"""
    archive = spot.get("elevation")
    temporary = spot.get("temporary") or spot["id"] <= 0
    if temporary:
        # 部分山脊方向缺测时仍可读取中心像元，不能把预览表单的默认 0 当作地面实测值。
        dem = profile["dem_elevation"] if profile else profiles.ground_at(spot["lng"], spot["lat"])
        if _finite(dem):
            return {"basis": "dem", "elevation_m": round(dem, 1), "delta_m": None, "needs_check": False}
    elif spot.get("is_custom") is not False:
        # 自建点及显式用正编号预览的私人机位只采用填写值，列表和对比不计算私有地形。
        if _finite(archive):
            return {"basis": "custom", "elevation_m": archive, "delta_m": None, "needs_check": False}
    else:
        profile = profile or get_horizon(spot)
        if profile:
            dem = profile["dem_elevation"]
            delta = round(dem - archive, 1) if _finite(archive) else None
            return {"basis": "dem", "elevation_m": dem, "delta_m": delta,
                    "needs_check": delta is None or abs(delta) >= 100}
        if _finite(archive):
            return {"basis": "archive", "elevation_m": archive, "delta_m": None, "needs_check": True}
    return {"basis": "unknown", "elevation_m": None, "delta_m": None, "needs_check": True}


@lru_cache(maxsize=8)
def _local(lng, lat, stamp):
    """仅在内存暂存最近 8 处坐标的不可变角度序列，文件替换后不复用旧结果。"""
    sample = profiles._sampler()
    dem = sample(lng, lat)
    if dem is None:
        return None
    phi = math.radians(lat)
    sp, cp = math.sin(phi), math.cos(phi)
    radius = profiles.R
    eye = radius + dem + profiles.EYE
    west, south, east, north = profiles.BOUNDS
    angles = []
    for degree in range(360):
        az = math.radians(degree)
        eastward, northward = cp*math.sin(az), cp*math.cos(az)
        highest = -math.inf
        for sa, ca in LOCAL_ARCS:
            # 与公开机位预处理同一球面正算，竖直和水平距离按地球曲率修正。
            sin_lat = sp*ca + northward*sa
            x = lng + math.degrees(math.atan2(eastward*sa, ca-sp*sin_lat))
            y = math.degrees(math.asin(sin_lat))
            h = sample(x, y) if west <= x <= east and south <= y <= north else None
            if h is None:
                angles.append(None)
                break
            # 对水平距离为正的射线，最大斜率与最大仰角等价。
            ground = radius+h
            slope = (ground*ca-eye)/(ground*sa)
            if slope > highest:
                highest = slope
        else:
            angles.append(round(math.degrees(math.atan(highest)), 3))

    complete = len(angles)-angles.count(None)
    if not complete:
        return None
    resolution = math.tau * radius * cp / profiles.WORLD
    return {
        "quality": "coarse", "resolution_m": round(resolution, 1),
        "lng": lng, "lat": lat, "dem_elevation": round(dem, 1),
        "nominal_elevation": None, "delta_m": None,
        "eye_height_m": profiles.EYE, "radius_m": LOCAL_RINGS[-1][1],
        "step_deg": 1, "complete_directions": complete,
        "open_horizon_deg": _dip(dem + profiles.EYE), "angles": tuple(angles),
        "source": profiles.SOURCE + " · z10",
        "attribution": "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
        "note": (f"本地地形粗估，像元间隔约 {resolution:.0f} 米。按地面以上 1.65 米视高估算"
                 "24 公里内地形对太阳上缘的遮挡，近处山脊可能遗漏。"
                 "未单独建模建筑和树木，不含天气影响。首末可见之间仍可能被遮挡。"
                 + ("部分方向缺测。" if complete < 360 else "")),
    }


def local_horizon(spot: dict) -> dict | None:
    """仅根据经纬度和本地地面高程估计，不使用草稿海拔、建筑高度、编号或名称。"""
    lng, lat = spot.get("lng"), spot.get("lat")
    if not profiles.in_coverage(lng, lat):
        return None
    try:
        directory = profiles.DATA
        stamp = (directory, (directory / "terrain-z10.json").stat().st_mtime_ns,
                 (directory / "terrain-z10.bin").stat().st_mtime_ns)
    except OSError:
        return None
    result = _local(lng, lat, stamp)
    return result.copy() if result else None


def _interpolate(angles, azimuth):
    position = (azimuth % 360) * len(angles) / 360
    index = math.floor(position)
    fraction = position - index
    left, right = angles[index % len(angles)], angles[(index+1) % len(angles)]
    if fraction == 0:
        return left
    if left is None or right is None:
        return None
    return left + (right-left)*fraction


def horizon_at(profile: dict | None, azimuth: float) -> float | None:
    """真北 0°，顺时针。跨北方向环形插值，不跨缺测方向插值。"""
    if profile is None or not _finite(azimuth):
        return None
    return _interpolate(profile["angles"], azimuth)


def visibility_at(profile: dict | None, azimuth: float, elevation: float) -> dict | None:
    """角度单位为度。elevation 为 Astral 含折射的太阳中心视高度。"""
    if profile is None or not _finite(azimuth) or not _finite(elevation):
        return None
    angle = horizon_at(profile, azimuth)
    upper = elevation + sun.SUN_APPARENT_RADIUS
    above = upper >= profile["open_horizon_deg"]
    if not above:
        visible, blocked, status = False, False, "below_horizon"
    elif angle is None:
        visible, blocked, status = None, None, "unknown"
    else:
        visible = upper >= angle
        blocked, status = not visible, "visible" if visible else "blocked"
    return {
        "sun_azimuth": round(azimuth % 360, 3), "sun_elevation": round(elevation, 3),
        "horizon_deg": round(angle, 3) if angle is not None else None,
        "visible": visible, "blocked": blocked, "status": status,
    }


def terrain_visibility(spot: dict, when: datetime) -> dict | None:
    profile = get_horizon(spot)
    if profile is None:
        return None
    if when.utcoffset() is None:
        raise ValueError("遮挡计算需要带时区的时间")
    obs = Observer(profile["lat"], profile["lng"], profile["dem_elevation"] + profile["eye_height_m"])
    zenith, azimuth = sun.zenith_and_azimuth(obs, when)
    return visibility_at(profile, azimuth, 90 - zenith)


def _edge(obs, start, limit, angles, dip):
    """从清晨向后或傍晚向前逐步找可见时刻。山脊可能多次遮挡，不能直接二分全天。"""
    direction = 1 if start < limit else -1

    def check(instant):
        zenith, bearing = sun.zenith_and_azimuth(obs, instant)
        upper = 90 - zenith + sun.SUN_APPARENT_RADIUS
        if upper < dip:
            return False
        if angles is None:
            return True
        angle = _interpolate(angles, bearing)
        return None if angle is None else upper >= angle

    probe = start
    while (limit-probe)*direction >= timedelta(0):
        visible = check(probe)
        if visible is None:
            return None  # 更早（或更晚）的视线缺测，不能推定首末时刻。
        if visible:
            if probe == start:
                return start
            # 局部收窄到可见侧的整秒，输出仍是地形估计。
            lo, hi = 0, int(STEP.total_seconds())
            while lo+1 < hi:
                mid = (lo+hi)//2
                value = check(probe - timedelta(seconds=mid*direction))
                if value is None:
                    return None
                if value:
                    lo = mid
                else:
                    hi = mid
            return probe - timedelta(seconds=lo*direction)
        probe += STEP*direction
    return None


def _events(lat, lng, eye, angles, dip, day):
    obs = Observer(lat, lng, eye)
    # Astral 的日出日落用作搜索起点。无山、带山均以同一太阳视高度公式判定。
    margin = timedelta(minutes=6)
    start = sun.sunrise(obs, day, BEIJING).replace(microsecond=0) - margin
    stop = sun.sunset(obs, day, BEIJING).replace(microsecond=0) + margin
    dawn = _edge(obs, start, stop, None, dip)
    dusk = _edge(obs, stop, start, None, dip)
    first = _edge(obs, start, stop, angles, dip)
    last = _edge(obs, stop, start, angles, dip)
    return dawn, dusk, first, last


# 私有点只复用上面的小型地平线缓存，不进入公开机位的多日缓存。
_public_events = lru_cache(maxsize=512)(_events)


def terrain_window(spot: dict, day: date, profile: dict | None = None) -> dict | None:
    """按北京时间的公历日期返回可见性估计，缺测或当天未检出则相应时间为 None。"""
    if profile is None:
        profile = get_horizon(spot)
    if profile is None:
        return None
    if profile.get("quality") == "detailed" and (spot.get("is_custom") or spot.get("temporary")):
        return None
    if any(not _finite(spot.get(k)) or not _finite(profile.get(k))
           or abs(spot[k]-profile[k]) > 1e-6 for k in ("lng", "lat")):
        return None
    profile = profile.copy()
    angles = tuple(profile.pop("angles"))
    eye = profile["dem_elevation"] + profile["eye_height_m"]
    calculate = _public_events if profile.get("quality") == "detailed" else _events
    dawn, dusk, first, last = calculate(
        profile["lat"], profile["lng"], eye, angles, profile["open_horizon_deg"], day)

    def iso(instant):
        return instant.isoformat(timespec="seconds") if instant else None

    return {
        **profile, "date": day.isoformat(), "scan_seconds": int(STEP.total_seconds()),
        "open_sunrise": iso(dawn), "open_sunset": iso(dusk),
        "first_visible": iso(first), "last_visible": iso(last),
        "delay_minutes": round((first-dawn).total_seconds()/60) if first and dawn else None,
        "advance_minutes": round((dusk-last).total_seconds()/60) if last and dusk else None,
    }
