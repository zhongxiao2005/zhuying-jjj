"""Open-Meteo 小时预报。所有时间都带北京时区，能见度用 km，风速用 km/h。"""
import logging
import math
import os
import threading
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from time import monotonic

import httpx
from psycopg2.extras import Json

from . import horizons
from .db import cursor
from .planning_time import BEIJING as BJ

HOUR = timedelta(hours=1)
_PAST_DAYS = 1
_FORECAST_DAYS = 5
FIELDS = {
    "cloud_cover": "cloud_cover", "cloud_low": "cloud_cover_low",
    "cloud_mid": "cloud_cover_mid", "cloud_high": "cloud_cover_high",
    "visibility": "visibility", "wind_speed": "wind_speed_10m",
}
EXTRA_FIELDS = {
    "relative_humidity": "relative_humidity_2m",
    "precipitation_probability": "precipitation_probability",
    "precipitation": "precipitation",
    "wind_gusts": "wind_gusts_10m",
}
MISSING_EXTRAS = dict.fromkeys((*EXTRA_FIELDS, "temperature"))
# 只在当前进程内合并请求。单点和榜单共用公开机位编号，私有点只用近似坐标元组。
_inflight = {}
_flight_guard = threading.Lock()
_WAIT_SECONDS = 3.0
_RETRY_DELAY = timedelta(minutes=1)
_retry_after = {}
_point_cache = OrderedDict()
_point_guard = threading.Lock()
logger = logging.getLogger(__name__)


def _finish(owned, keys):
    with _flight_guard:
        for key in keys:
            event = owned.pop(key)
            del _inflight[key]
            event.set()


@contextmanager
def _reserve(keys):
    """一次认领全部空闲机位。持有登记锁时不查库、不联网、不等待其他请求。"""
    owned, pending = {}, {}
    with _flight_guard:
        for key in keys:
            if key in _inflight:
                pending[key] = _inflight[key]
            else:
                _inflight[key] = owned[key] = threading.Event()
    try:
        yield owned, pending
    finally:
        _finish(owned, tuple(owned))


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _extra_value(key, value):
    # 在线响应与历史缓存走同一套校验，缺失、越界、错误类型都保留为缺测。
    if not _number(value) or (key != "temperature" and value < 0):
        return None
    if key in ("relative_humidity", "precipitation_probability") and value > 100:
        return None
    return value


def _extras(hourly, index, next_hour):
    # Open-Meteo 的雨量、降水概率和阵风代表该时间戳之前一小时。
    # 界面用起点表示时段，故 07:00 的这三项取 08:00 记录，湿度仍用 07:00。
    values = MISSING_EXTRAS.copy()
    # 温度只用于展示，缺测不影响评分。负温和零度都是有效读数。
    temperatures = hourly.get("temperature_2m")
    if isinstance(temperatures, list) and index < len(temperatures):
        values["temperature"] = _extra_value("temperature", temperatures[index])
    for key, field in EXTRA_FIELDS.items():
        series = hourly.get(field)
        if key != "relative_humidity" and not next_hour:
            continue
        pos = index if key == "relative_humidity" else index + 1
        if not isinstance(series, list) or pos >= len(series):
            continue
        values[key] = _extra_value(key, series[pos])
    return values


def _request(latitude, longitude):
    response = httpx.get("https://api.open-meteo.com/v1/forecast", params={
        # 气象服务只查询近期预报，使用服务接受的 IANA 时区名称。
        "latitude": latitude, "longitude": longitude, "timezone": "Asia/Shanghai",
        "hourly": ",".join([*FIELDS.values(), "temperature_2m", *EXTRA_FIELDS.values()]),
        "wind_speed_unit": "kmh", "precipitation_unit": "mm",
        # 覆盖跨零点切换机位、时间轴末尾 48h 及其后 12h 的折线图。
        "past_days": _PAST_DAYS, "forecast_days": _FORECAST_DAYS,
    }, timeout=8.0)
    response.raise_for_status()
    return response.json()


def _download(spot):
    return _decode(_request(spot["lat"], spot["lng"]), spot)


def _grid_axis(spot, key, value):
    return _number(value) and abs(spot[key] - value) <= 0.5


def _grid_matches(spot, grid):
    # 单点旧缓存可能没有网格字段。出现网格时，单点、批量、缓存统一限制偏移。
    if grid is None:
        return True
    return isinstance(grid, dict) and all(
        _grid_axis(spot, key, grid.get(key)) for key in ("lat", "lng")
    )


def _decode(payload, spot):
    if payload["utc_offset_seconds"] != 28800:
        raise ValueError("天气时区不符")
    hourly = payload["hourly"]
    lat, lng = payload.get("latitude"), payload.get("longitude")
    # 单点响应允许缺测某一轴，但必须验证已返回的另一轴，且永不输出半个网格。
    if any(value is not None and not _grid_axis(spot, key, value)
           for key, value in (("lat", lat), ("lng", lng))):
        raise ValueError("预报网格位置不符")
    grid = {"lat": lat, "lng": lng} if lat is not None and lng is not None else None
    times = [datetime.fromisoformat(stamp).replace(tzinfo=BJ) for stamp in hourly["time"]]
    series = {key: hourly[field] for key, field in FIELDS.items()}
    rows = []
    for index, local in enumerate(times):
        row = {key: values[index] if index < len(values) else None for key, values in series.items()}
        if not all(_number(v) for v in row.values()):
            continue
        if (any(not 0 <= row[k] <= 100 for k in ("cloud_cover", "cloud_low", "cloud_mid", "cloud_high"))
                or row["visibility"] < 0 or row["wind_speed"] < 0):
            continue
        row["visibility"] = round(row["visibility"] / 1000, 1)
        has_next = index + 1 < len(times) and times[index + 1] == local + HOUR
        rows.append({"time": local.isoformat(), **row, **_extras(hourly, index, has_next)})
    return rows, grid


def _read_cache(spot):
    with cursor() as cur:
        cur.execute("SELECT payload, updated_at FROM weather_cache WHERE spot_id = %s AND NOT is_fallback",
                    (spot["id"],))
        cache = cur.fetchone()
    if cache:
        data = cache["payload"]
        if (data["lng"], data["lat"]) == (spot["lng"], spot["lat"]):
            return data["hours"], cache["updated_at"].astimezone(BJ), data.get("grid_location")
    return [], None, None


def _write_cache(cur, spot, rows, grid, fetched):
    data = {"lng": spot["lng"], "lat": spot["lat"], "hours": rows, "grid_location": grid}
    cur.execute("""
        INSERT INTO weather_cache (spot_id, payload, updated_at) VALUES (%s, %s, %s)
        ON CONFLICT (spot_id) DO UPDATE SET payload = EXCLUDED.payload,
            is_fallback = false, updated_at = EXCLUDED.updated_at
        WHERE weather_cache.updated_at <= EXCLUDED.updated_at
    """, (spot["id"], Json(data), fetched))


def _save_cache(spot, rows, grid, fetched):
    with cursor() as cur:
        _write_cache(cur, spot, rows, grid, fetched)


def _sample(spot, stamp):
    # 固定地点、时刻的示例值可复现，始终标记为示例，绝不写入天气缓存。
    t = (stamp.hour - 16.5) * math.pi / 12
    angle = t + (spot["lng"] - 117) * 2 + (spot["lat"] - 40) * 3
    low = round(26 - 18 * math.cos(angle))
    mid = round(30 + 22 * math.sin(angle))
    high = round(33 + 11 * math.cos(2 * angle))
    cloud = round(100 - (100 - low) * (100 - mid) * (100 - high) / 10000)
    temp = 13 - 16 * math.cos((stamp.month - 1) * math.pi / 6) + 5 * math.cos(t)
    return {**MISSING_EXTRAS, "time": stamp.isoformat(), "cloud_cover": cloud, "cloud_low": low,
            "cloud_mid": mid, "cloud_high": high, "visibility": round(28 - low * 0.42, 1),
            "wind_speed": round(14 - 8 * math.cos(2 * angle) + spot.get("elevation", 0) / 350, 1),
            "temperature": round(temp - spot.get("elevation", 0) * 0.006, 1)}


def _select(rows, times):
    # 过期缓存只允许按原时间命中，不能把历史同一小时当成今天的预报。
    by_time = {row["time"]: row for row in rows}
    if all(stamp.isoformat() in by_time for stamp in times):
        # 旧缓存没有附加字段，保留有效的原预报，新增指标用 null 标注缺测。
        selected = []
        for stamp in times:
            row = by_time[stamp.isoformat()]
            selected.append({**row, **{k: _extra_value(k, row.get(k)) for k in MISSING_EXTRAS}})
        return selected
    return []


@dataclass(frozen=True)
class _Retry:
    """同一网格短时退避。仍完整覆盖其他起点的实报只保留在内存，不覆盖上次成功缓存。"""

    at: datetime
    coordinates: tuple | None = None
    rows: list | None = None
    grid: dict | None = None

    def waiting(self, now):
        return now < self.at + _RETRY_DELAY

    def available(self, query, times, now):
        # Open-Meteo 每次返回同一范围。仅使用单一批次中完整匹配的小时，不拼接新旧数据。
        if (self.rows and self.coordinates == (query["lng"], query["lat"])
                and now - HOUR < self.at <= now):
            return _select(self.rows, times)
        return []


def _metadata(reason, fetched=None, grid=None):
    # fetched_at 是本地收到有效响应的时间，不能用当前时间代替缓存原始时间。
    return {
        "provider": "Open-Meteo" if fetched else "本地示例",
        "step_minutes": 60, "reason": reason, "grid_location": grid,
        "fetched_at": fetched.isoformat() if fetched else None,
        "expires_at": (fetched + HOUR).isoformat() if fetched else None,
    }


def _remember_point(key, rows, fetched, grid, retry=None):
    # 临时点按近似经纬度合并请求。缓存仅驻留进程内，至多保留 32 个网格，不写入机位库。
    with _point_guard:
        _point_cache[key] = (rows, fetched, grid, retry)
        _point_cache.move_to_end(key)
        if len(_point_cache) > 32:
            _point_cache.popitem(last=False)


def _availability(start, count):
    first = start.astimezone(BJ) if start.tzinfo else start.replace(tzinfo=BJ)
    # forecast_days=5 包含今天，最后一行的日期往前数四天才覆盖完整时段。
    last = first + (count - 1) * HOUR
    earliest = last.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=_FORECAST_DAYS - 1)
    latest = first.date() + timedelta(days=_PAST_DAYS)
    now = datetime.now(BJ)
    if count < 1 or now.date() > latest or earliest.date() > latest:
        return False, None
    return (False, earliest) if earliest > now else (True, None)


def next_available(start: datetime, count: int = 61) -> datetime | None:
    """窗口仅因日期太靠后而无法完整查询时，返回首次可查的北京零点。"""
    return _availability(start, count)[1]


def _resolve(spot, start, count, *, private, online):
    times = [start + i * HOUR for i in range(count)]

    def samples(reason, *, retryable=True, retry_at=None):
        meta = _metadata(reason + "，使用示例天气")
        if not retryable:
            meta["retryable"] = False
        if retry_at is not None:
            meta["retry_at"] = retry_at.isoformat()
        # 只调整主动查看的示例。真实预报及其缓存保留气象服务原值。
        sample_spot = spot
        if type(spot.get("id")) is int and (not private or spot["id"] <= 0):
            height = horizons.station(spot)["elevation_m"]
            if height is not None:
                sample_spot = {**spot, "elevation": height}
        return [_sample(sample_spot, t) for t in times], "sample", meta

    if not online:
        return samples("临时或自建机位未开启在线预报，坐标未提交给气象服务", retryable=False)
    covered, retry_at = _availability(start, count)
    if not covered:
        return samples("所选时段超出可用预报范围", retryable=False, retry_at=retry_at)

    if private:
        query = {k: round(spot[k], 2) for k in ("lng", "lat")}
        key = (query["lng"], query["lat"])
    else:
        query = spot
        key = spot["id"]
    with _reserve([key]) as (_, pending):
        # 后到者只等一次，超时仍可使用匹配的旧预报，不再发起第二个下载。
        completed = not pending or pending[key].wait(_WAIT_SECONDS)
        if private:
            with _point_guard:
                cached, updated, grid, retry = _point_cache.get(key, ([], None, None, None))
        else:
            cached, updated, grid = _read_cache(spot)
            retry = _retry_after.get(key)
        # 排队期间其它请求可能已经更新了缓存，用查库后的时钟计算缓存年龄。
        now = datetime.now(BJ)
        if not _grid_matches(query, grid):
            cached, updated, grid = [], None, None
        matched = _select(cached, times) if updated and updated <= now else []
        if matched and now - updated < HOUR:
            return matched, "cache", _metadata("使用有效期内的 Open-Meteo 预报缓存", updated, grid)
        if retry and (available := retry.available(query, times, now)):
            return available, "cache", _metadata("使用有效期内的 Open-Meteo 预报缓存", retry.at, retry.grid)
        if os.getenv("WEATHER_OFFLINE") == "1":
            reason = "已关闭在线天气"
        elif not completed:
            reason = "同一机位的预报仍在更新，请稍后重试"
        elif retry and retry.waiting(now):
            reason = "上次预报未覆盖所选时段" if retry.rows else "上次天气请求失败，稍后重试"
        elif pending:
            reason = "本次共享预报未覆盖所选时段"
        else:
            try:
                rows, new_grid = _download(query)
                selected = _select(rows, times)
            except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, OverflowError) as exc:
                logger.warning("机位 %s 气象请求降级 (%s)", "临时" if private else key, type(exc).__name__)
                retry = _Retry(datetime.now(BJ))
                reason = "天气请求失败" if isinstance(exc, httpx.HTTPError) else "天气数据异常或时段覆盖不完整"
            else:
                fetched = datetime.now(BJ)
                if selected:
                    if private:
                        _remember_point(key, rows, fetched, new_grid)
                    else:
                        _retry_after.pop(key, None)
                        _save_cache(spot, rows, new_grid, fetched)
                    return selected, "open-meteo", _metadata("已获取 Open-Meteo 逐小时预报", fetched, new_grid)
                retry = _Retry(fetched, (query["lng"], query["lat"]), rows, new_grid)
                reason = "天气数据异常或时段覆盖不完整"
            if private:
                _remember_point(key, cached, updated, grid, retry)
            else:
                _retry_after[key] = retry
        if matched:
            return matched, "stale", _metadata(reason + "，使用时段匹配的过期预报", updated, grid)
        return samples(reason + "且无完整匹配缓存")


def point_forecast(spot, start, count=61, *, online=False):
    """临时选点或显式查询自建点的天气。仅在本次允许联网时使用近似坐标。"""
    return _resolve(spot, start, count, private=True, online=online is True)


def forecast_details(spot, start, count=61):
    """返回小时序列、来源、获取时间等信息。自建坐标默认留在本机。"""
    if spot.get("is_custom") is not False:
        return point_forecast(spot, start, count, online=os.getenv("WEATHER_CUSTOM_SPOTS") == "1")
    return _resolve(spot, start, count, private=False, online=True)


def forecast(spot, start, count=61):
    """兼容只读取预报和来源的旧调用。"""
    hours, source, _ = forecast_details(spot, start, count)
    return hours, source


def _ranking_cache(spots, ids, times):
    results = {}
    if not ids:
        return results
    now = datetime.now(BJ)
    with cursor() as cur:
        cur.execute("""
            SELECT spot_id, payload, updated_at FROM weather_cache
            WHERE spot_id = ANY(%s) AND updated_at > %s AND updated_at <= %s AND NOT is_fallback
        """, (list(ids), now - HOUR, now))
        for cache in cur.fetchall():
            sid, data = cache["spot_id"], cache["payload"]
            if ((data["lng"], data["lat"]) != (spots[sid]["lng"], spots[sid]["lat"])
                    or not _grid_matches(spots[sid], data.get("grid_location"))):
                continue
            matched = _select(data["hours"], times)
            if matched:
                results[sid] = matched, cache["updated_at"].astimezone(BJ)
    for sid in ids:
        retry = _retry_after.get(sid)
        if sid not in results and retry and (available := retry.available(spots[sid], times, now)):
            results[sid] = available, retry.at
    return results


def _fetch_batch(missing, times):
    """批量超时或单个网格异常时，仅对失败的公开机位退避。"""
    try:
        payload = _request(",".join(str(s["lat"]) for s in missing),
                           ",".join(str(s["lng"]) for s in missing))
        if not isinstance(payload, list):
            payload = [payload]
        if len(payload) != len(missing):
            raise ValueError("返回地点数量不符")
    except (httpx.HTTPError, ValueError):
        retry = _Retry(datetime.now(BJ))
        for spot in missing:
            _retry_after[spot["id"]] = retry
        logger.warning("批量预报不可用，榜单仅显示有效缓存")
        return {}

    fetched = datetime.now(BJ)
    results, writes = {}, []
    for spot, entry in zip(missing, payload):
        sid = spot["id"]
        try:
            rows, grid = _decode(entry, spot)
            if not grid:
                raise ValueError("预报网格位置不符")
            matched = _select(rows, times)
        except (ValueError, KeyError, IndexError, TypeError, OverflowError):
            _retry_after[sid] = _Retry(fetched)
            continue
        if not matched:
            _retry_after[sid] = _Retry(fetched, (spot["lng"], spot["lat"]), rows, grid)
            continue
        _retry_after.pop(sid, None)
        writes.append((spot, rows, grid))
        results[sid] = matched, fetched
    if writes:
        with cursor() as cur:
            for spot, rows, grid in writes:
                _write_cache(cur, spot, rows, grid, fetched)
    return results


def ranking_forecasts(spots, start):
    """一次拉取缺报的公开机位。榜单只使用新鲜且覆盖相同时间段的预报。"""
    spots = {s["id"]: s for s in spots if s["is_custom"] is False}
    return _batch_forecasts(spots, start)


def refresh_public(spots):
    """主动刷新公开机位。只计本次完整到达的实报，不计已有缓存或示例天气。"""
    public = {s["id"]: s for s in spots
              if s.get("is_custom") is False and not s.get("temporary")
              and type(s.get("id")) is int and 0 < s["id"] < 1000}
    offline = os.getenv("WEATHER_OFFLINE") == "1"
    now = datetime.now(BJ)
    start = now.replace(minute=0, second=0, microsecond=0)
    reports = {} if offline else _batch_forecasts(public, start, refresh_since=now)
    latest = max((fetched.timestamp() for _, fetched in reports.values()), default=0)
    return {"ready": len(reports), "expected": len(public), "offline": offline,
            "latest": int(latest * 1000), "issue": not public or len(reports) < len(public)}


def _batch_forecasts(spots, start, *, refresh_since=None):
    """榜单和手动刷新共用批量请求、并发去重和失败退避。"""
    times = [start + HOUR * i for i in range(61)]
    if not spots or not _availability(start, len(times))[0]:
        return {}
    deadline = monotonic() + _WAIT_SECONDS
    with _reserve(spots) as (owned, pending):
        results = _ranking_cache(spots, owned, times) if refresh_since is None else {}
        now = datetime.now(BJ)
        missing = [spots[sid] for sid in owned if sid not in results
                   and not ((retry := _retry_after.get(sid)) and retry.waiting(now))]
        # 命中缓存的机位立即释放，单点请求不用等其他机位的气象服务响应。
        _finish(owned, owned.keys() - {s["id"] for s in missing})
        if missing and os.getenv("WEATHER_OFFLINE") != "1":
            results.update(_fetch_batch(missing, times))

    # 先释放自己认领的全部机位，再等其他请求，避免互相等待。全榜共用一个等待上限。
    if pending:
        for event in pending.values():
            remaining = deadline - monotonic()
            if remaining <= 0 or not event.wait(remaining):
                break
        if refresh_since is not None:
            # 等待超时、共享请求失败或仅命中旧缓存时，不能向控制窗口报告已更新。
            pending = [sid for sid, event in pending.items() if event.is_set() and sid not in _retry_after]
        results.update(_ranking_cache(spots, pending, times))
    now = datetime.now(BJ)
    return {sid: item for sid, item in results.items() if now - HOUR < item[1] <= now
            and (refresh_since is None or item[1] >= refresh_since)}
