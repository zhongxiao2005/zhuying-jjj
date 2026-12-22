"""按京津冀摄影时间轴计算月球方向、月升落和无月天文黑夜。"""

from datetime import UTC, datetime, timedelta
from math import atan2, cos, degrees, hypot, radians, sin

from astral import Observer, moon, sun
from astral.julian import julianday_2000
from astral.sidereal import lmst

from .planning_time import BEIJING

_MINUTE = timedelta(minutes=1)
_STEP = 5
_SCALE = 1000


def _direction(observer: Observer, utc: datetime) -> tuple[float, float]:
    """与 Astral 3.2 的 azimuth 和 elevation 同口径，每个采样点只求一次月球位置。"""
    position = moon.moon_position(julianday_2000(utc))
    angle = radians(lmst(utc, observer.longitude)) - position.right_ascension
    lat, dec = radians(observer.latitude), position.declination
    # 赤道坐标转本地东、北、天坐标，方位从正北顺时针量取。
    meridian = cos(angle) * cos(dec)
    east = -sin(angle) * cos(dec)
    north = sin(dec) * cos(lat) - meridian * sin(lat)
    up = sin(dec) * sin(lat) + meridian * cos(lat)
    return degrees(atan2(east, north)) % 360, degrees(atan2(up, hypot(east, north)))


def _iso(utc: datetime) -> str:
    return utc.astimezone(BEIJING).isoformat()


def build_lunar(observer: Observer, first: datetime, until: datetime) -> dict:
    """返回闭区间 [first, until] 内可选的整分钟，统一用固定东八区表达。

    月升、月落分别取月心几何高度首次达到 0°、首次低于 0° 的分钟。
    与逐小时天文数据使用同一 Astral 月心模型，不计地形山脊、折射、
    月面半径及视差。无月黑夜还要求太阳高度 ≤ −18°，不保证天气或能见度。
    轨迹末端补足一个五分钟采样间隔供插值，事件和窗口严格限于查询范围。
    """
    if first.utcoffset() is None or until.utcoffset() is None:
        raise ValueError("月球轨迹的起止时间必须包含时区")
    first, until = first.astimezone(UTC), until.astimezone(UTC)
    if until < first:
        raise ValueError("月球轨迹的终点不能早于起点")
    start = first.replace(second=0, microsecond=0)
    if start < first:
        start += _MINUTE
    last = (until - start) // _MINUTE
    points, windows, events = [], [], []
    result = {
        "lunar_track": {"start": _iso(start), "step_seconds": 60 * _STEP, "scale": _SCALE,
                        "fields": ["azimuth", "elevation"], "points": points},
        "dark_windows": windows,
        "moon_events": events,
    }
    if last < 0:
        return result

    # 查询首分钟也可能恰好升落。Astral 3.2 使用传入的日历时分，月球位置必须传 UTC。
    below = moon.elevation(observer, start - _MINUTE) < 0
    dark_start = None
    for offset in range(0, last + _STEP, _STEP):
        stamp = start + offset * _MINUTE
        azimuth, elevation = _direction(observer, stamp)
        points.extend((round(azimuth * _SCALE) % (360 * _SCALE), round(elevation * _SCALE)))
        # 五分钟内月球高度变化不到 2°。只在近地平线时逐分钟重算月球。
        # 太阳条件独立逐分钟判断，避免升月和暮光同时落在两采样点之间而漏掉短窗口。
        for i in range(min(_STEP, last - offset + 1)):
            utc = stamp + i * _MINUTE
            height = moon.elevation(observer, utc) if i and abs(elevation) <= 2 else elevation
            if (height < 0) != below:
                below = height < 0
                events.append({"kind": "set" if below else "rise", "time": _iso(utc)})
            if below and sun.elevation(observer, utc) <= -18:
                if dark_start is None:
                    dark_start = utc
            elif dark_start is not None:
                windows.append({"start": _iso(dark_start), "end": _iso(utc - _MINUTE)})
                dark_start = None
    if dark_start is not None:
        windows.append({"start": _iso(dark_start), "end": _iso(start + last * _MINUTE)})
    return result
