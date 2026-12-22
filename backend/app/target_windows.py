"""按北京日期搜索日月与目标顶部的整分钟对齐机会。只读本地天文及山脊数据。"""

from datetime import UTC, date, datetime, time, timedelta
from functools import lru_cache
from math import asin, atan2, cos, degrees, hypot, radians, sin, sqrt

from astral import Observer, sun

from .horizons import horizon_at, visibility_at
from .lunar import lunar_direction
from .planning_time import BEIJING

MINUTE = timedelta(minutes=1)
LAST_DAY = date(2099, 12, 31)


def separation(azimuth, altitude, bearing, elevation):
    """半正矢计算空间夹角，跨越正北时沿短弧量取。"""
    alt, target = radians(altitude), radians(elevation)
    h = sin((alt - target) / 2) ** 2 + cos(alt) * cos(target) * sin(radians(azimuth - bearing) / 2) ** 2
    return degrees(2 * asin(sqrt(min(1, h))))


def _direction(observer, body):
    # 保持与页面方向线一致，太阳每分钟取样，月球每 5 分钟取样，均量化到 0.001°。
    def solar(utc):
        zenith, az = sun.zenith_and_azimuth(observer, utc)
        return round(az * 1000) / 1000 % 360, round((90 - zenith) * 1000) / 1000

    if body == "sun":
        return solar

    @lru_cache(maxsize=2)  # 仅当前请求最近两点，查询后不保留私有站位。
    def sample(utc):
        az, alt = lunar_direction(observer, utc)
        return round(az * 1000) / 1000 % 360, round(alt * 1000) / 1000

    def lunar(utc):
        offset = utc.minute % 5
        left = utc - offset * MINUTE
        az, alt = sample(left)
        if offset == 0:
            return az, alt
        # 与前端 solar.js 的月心插值相同，使用东、北、天向量，避免跨北方位角跳变。
        a, b = radians(az), radians(alt)
        c, d = map(radians, sample(left + 5 * MINUTE))
        f = offset / 5
        w1, w2 = (1 - f) * cos(b), f * cos(d)
        east, north = w1 * sin(a) + w2 * sin(c), w1 * cos(a) + w2 * cos(c)
        up = (1 - f) * sin(b) + f * sin(d)
        return degrees(atan2(east, north)) % 360, degrees(atan2(up, hypot(east, north)))

    return lunar


def _terrain(body, profile, azimuth, altitude):
    if body == "sun":
        visible = visibility_at(profile, azimuth, altitude)
        return (visible["status"], visible["horizon_deg"]) if visible else ("unknown", None)
    angle = horizon_at(profile, azimuth)
    if angle is None:
        return "unknown", None
    return ("visible" if altitude >= angle else "blocked"), round(angle, 3)


def scan(observer: Observer, horizon: dict | None, bearing: float, elevation: float,
         start: date, days: int, body: str, tolerance: float) -> dict:
    """按日和山脊遮挡状态切分，首尾分钟均可选。相同最小角距取较早的时刻。"""
    end = min(LAST_DAY, start + timedelta(days=days - 1))
    utc = datetime.combine(start, time(), BEIJING).astimezone(UTC)
    stop = datetime.combine(end + timedelta(days=1), time(), BEIJING).astimezone(UTC)
    direction = _direction(observer, body)
    windows = []
    active = None
    while utc < stop:
        az, alt = direction(utc)
        difference = separation(az, alt, bearing, elevation)
        if alt <= 0 or difference > tolerance + 1e-9:
            active = None
            # 日月朝向随地转每分钟移动约 0.25°。按 0.35°/分放宽，再留 1° 给
            # 近地平线折射、量化和插值，远离目标时跳过空段，邻近目标时逐分钟查。
            step = max(1, int((difference - tolerance - 1) / 0.35))
            utc += step * MINUTE
            continue

        stamp = utc.astimezone(BEIJING)
        status, angle = _terrain(body, horizon, az, alt)
        if active is None or status != active["terrain_status"] or stamp.time() == time():
            active = {"start": stamp.isoformat(), "terrain_status": status}
            windows.append(active)
            best = float("inf")
        active["end"] = stamp.isoformat()
        if difference + 1e-9 < best:
            best = difference
            active.update(best_time=active["end"], separation_deg=round(difference, 5),
                          azimuth_deg=round(az, 5) % 360, elevation_deg=round(alt, 5), horizon_deg=angle)
        utc += MINUTE

    return {"date": start.isoformat(), "until_date": end.isoformat(), "body": body, "days": days,
            "tolerance_deg": tolerance, "azimuth": bearing, "target_elevation_deg": elevation,
            "horizon_quality": horizon["quality"] if horizon else None, "windows": windows}
