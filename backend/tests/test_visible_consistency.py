"""用真实地平线和独立的整分钟扫描核对出行榜。沿用隔离 schema 与模拟天气。"""
from datetime import UTC, datetime, timedelta
from math import ceil

from astral import Observer, sun

import test_ranking as ranking
from test_api import PUBLIC_IDS, client, read
from test_ranking import requests

from app import astro, horizons
from app.routers.spots import _solar_track


MINUTE = timedelta(minutes=1)
DAY = datetime(2026, 10, 23, tzinfo=ranking.weather.BJ)
ANCHOR = DAY.replace(hour=9, minute=23)


def _visible(profile, azimuth, elevation):
    # 按浏览器 horizon.js 的圆周线性插值独立判断，不能复用后端的窗口或遮挡函数。
    angles = profile["angles"]
    position = azimuth % 360 * len(angles) / 360
    i = int(position)
    left, right = angles[i], angles[(i + 1) % len(angles)]
    if left is None or (right is None and position != i):
        return False
    ridge = left if position == i else left + (right - left) * (position - i)
    return elevation + 16 / 60 >= max(ridge, profile["open_horizon_deg"])


def _track_position(track, minute):
    origin = datetime.fromisoformat(track["start"])
    idx = (minute - origin) // MINUTE
    assert 0 <= idx < len(track["points"]) // 2
    az, alt = track["points"][2 * idx:2 * idx + 2]
    return (az / 1000) % 360, alt / 1000


def _visible_minutes(observer, profile, track, rising):
    # 以完整的天文黄金段为输入。6° 交点保留亚秒，不能直接拿一个整分钟的角度倒推起点。
    noon = DAY.replace(hour=12) + timedelta(days=int(rising))
    left, right = astro._golden(observer, noon, rising)
    stop = ceil(right.replace(microsecond=0).timestamp() / 60)
    visible = []
    for tick in range(ceil(left.timestamp() / 60), stop):
        stamp = datetime.fromtimestamp(tick * 60, DAY.tzinfo)
        zenith, azimuth = sun.zenith_and_azimuth(observer, stamp.astimezone(UTC))
        altitude = 90 - zenith
        point = _track_position(track, stamp)
        assert point == ((round(azimuth * 1000) / 1000) % 360, round(altitude * 1000) / 1000)
        if _visible(profile, *point):
            visible.append(stamp)
    return visible


def _check_window(slot, minutes, track, score):
    window = slot["visible_window"]
    if not minutes:
        assert window is None
        return
    runs = []
    for stamp in minutes:
        if not runs or runs[-1][-1] + MINUTE != stamp:
            runs.append([])
        runs[-1].append(stamp)
    # 同分时应覆盖最长连续段，包含首分钟，右端排除，不能跨过山脊遮挡。
    expected = max(runs, key=len)
    assert window is not None
    start, end, midpoint = (datetime.fromisoformat(window[key]) for key in ("start", "end", "midpoint"))
    assert start == expected[0] and expected[-1] < end <= expected[-1] + MINUTE
    assert window["visible_minutes"] == len(expected)
    assert midpoint == (start + (end - start) / 2).replace(second=0, microsecond=0)
    assert midpoint in expected
    assert (window["sun_azimuth"], window["sun_elevation"]) == _track_position(track, midpoint)
    assert window["terrain_status"] == "visible" and window["terrain_blocked"] is False
    assert window["score"] == score


def test_all_public_visible_windows_match_minute_tracks(client, requests, monkeypatch):
    # 用八达岭确有舍入差异的日期。日景唯一随小时变化的气象项是低云，固定它以核验整段。
    monkeypatch.setattr(ranking, "TODAY", DAY)
    monkeypatch.setattr(ranking, "NOW", ANCHOR)
    payload = ranking._payload

    def steady(lat, lng):
        result = payload(lat, lng)
        hourly = result["hourly"]
        hourly["cloud_cover_low"] = [10] * len(hourly["time"])
        return result

    monkeypatch.setattr(ranking, "_payload", steady)
    spots = {f["id"]: f["properties"] for f in read(client, "spots")["features"]}
    report = read(client, "spots/ranking", at=ANCHOR.isoformat())
    assert len(spots) == len(report["items"]) == len(PUBLIC_IDS)
    assert {r["id"] for r in report["items"]} == spots.keys()
    counts = {"sunset": 0, "sunrise": 0}
    for item in report["items"]:
        sid = item["id"]
        spot = spots[sid]
        profile = horizons.get_horizon(spot)
        observer = Observer(spot["lat"], spot["lng"], profile["dem_elevation"] + profile["eye_height_m"])
        if sid in (1, 49, 51):
            detail = read(client, f"spots/{sid}/astro-window", at=ANCHOR.isoformat())
            assert detail["trip_windows"] == item["windows"]
            track = detail["solar_track"]
            profile = detail["terrain"]
        else:
            track = _solar_track(spot["lat"], spot["lng"], observer.elevation,
                                 ANCHOR.replace(minute=0).astimezone(UTC))
        assert track["step_seconds"] == 60 and track["scale"] == 1000
        for key in counts:
            minutes = _visible_minutes(observer, profile, track, key == "sunrise")
            # 同一天气下本区上午 9 点和黄金段的日光系数均为 100%。
            _check_window(item["windows"][key], minutes, track, item["day"][0])
            counts[key] += bool(minutes)
        if sid == 51:
            edge = DAY.replace(hour=17, minute=26)
            zenith, azimuth = sun.zenith_and_azimuth(observer, edge.astimezone(UTC))
            assert not _visible(profile, azimuth, 90 - zenith)
            assert _visible(profile, *_track_position(track, edge))
            assert not _visible(profile, *_track_position(track, edge + MINUTE))
            assert item["windows"]["sunset"]["visible_window"]["end"] == (edge + MINUTE).isoformat()
    assert all(0 < n < len(PUBLIC_IDS) for n in counts.values())
    assert len(requests) == 1 and len(requests[0]) == len(PUBLIC_IDS)
