"""使用 Astral 的独立逐分钟计算做对照，无需气象网络和数据库。"""

from datetime import UTC, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from astral import Observer, moon, sun

from app.lunar import build_lunar


BJ = timezone(timedelta(hours=8))
MINUTE = timedelta(minutes=1)
BEIJING = Observer(39.9, 116.4, 45)


def test_minute_reference_including_new_year_and_events():
    start = datetime(2026, 12, 31, 13, 13, tzinfo=BJ)
    end = start + timedelta(hours=48)
    result = build_lunar(BEIJING, start, end)
    windows = result["dark_windows"]
    assert len(windows) == 2
    assert windows[0]["start"].startswith("2026-12-31T")
    assert windows[0]["end"].startswith("2027-01-01T")

    # 严格对照整分钟集合，同时检查未因跨午夜而拆分，也没有把事件错移 8 小时。
    minutes, events = [], []
    previous = moon.elevation(BEIJING, start.astimezone(UTC) - MINUTE)
    for offset in range(48 * 60 + 1):
        utc = start.astimezone(UTC) + offset * MINUTE
        elevation = moon.elevation(BEIJING, utc)
        if elevation < 0 and sun.elevation(BEIJING, utc) <= -18:
            minutes.append(utc)
        if (elevation < 0) != (previous < 0):
            events.append({"kind": "rise" if previous < 0 else "set", "time": utc.astimezone(BJ).isoformat()})
        previous = elevation
    computed = []
    for window in windows:
        left, right = map(datetime.fromisoformat, (window["start"], window["end"]))
        assert start <= left <= right <= end
        computed.extend(left + i * MINUTE for i in range((right - left) // MINUTE + 1))
    assert computed == minutes
    assert result["moon_events"] == events and len(events) == 4
    assert result == build_lunar(BEIJING, start.astimezone(UTC), end.astimezone(UTC))


def test_track_angles_across_north_and_high_transit():
    start = datetime(2026, 12, 23, 13, 13, tzinfo=BJ)
    result = build_lunar(BEIJING, start, start + timedelta(hours=48))
    assert result["dark_windows"] == []
    track = result["lunar_track"]
    assert track["fields"] == ["azimuth", "elevation"]
    assert track["step_seconds"] == 300 and track["scale"] == 1000
    assert track["start"] == start.isoformat()
    azimuths, heights = track["points"][::2], track["points"][1::2]
    assert len(azimuths) == len(heights) == 48 * 12 + 1
    assert max(heights) > 75000
    assert any(abs(a - b) > 350000 for a, b in zip(azimuths, azimuths[1:]))
    for i, (az, el) in enumerate(zip(azimuths, heights)):
        utc = start.astimezone(UTC) + 5 * i * MINUTE
        assert 0 <= az < 360000
        error = (az / 1000 - moon.azimuth(BEIJING, utc) + 180) % 360 - 180
        assert abs(error) <= 0.0005
        assert el / 1000 == pytest.approx(moon.elevation(BEIJING, utc), abs=0.0005)


def test_one_dark_minute_between_five_minute_samples_and_clipped_event():
    observer = Observer(42.4, 116.4, 45)
    first = datetime(2026, 2, 3, 19, 5, tzinfo=BJ)
    dark, rise = first + 2 * MINUTE, first + 3 * MINUTE
    expected = [{"start": dark.isoformat(), "end": dark.isoformat()}]
    result = build_lunar(observer, first, dark)
    assert len(result["lunar_track"]["points"]) == 4  # 末段插值补点不能引入后续升月事件。
    assert result["moon_events"] == []
    assert result["dark_windows"] == expected
    full = build_lunar(observer, first, first + 5 * MINUTE)
    assert full["dark_windows"] == expected
    event = [{"kind": "rise", "time": rise.isoformat()}]
    assert full["moon_events"] == event
    assert build_lunar(observer, rise, rise)["moon_events"] == event
    assert not build_lunar(observer, rise + MINUTE, rise + 2 * MINUTE)["moon_events"]


def test_partial_minutes_empty_interval_and_fixed_east_eight():
    midnight = datetime(2027, 1, 1, tzinfo=BJ)
    result = build_lunar(BEIJING, midnight - timedelta(seconds=12), midnight + timedelta(seconds=75))
    assert result["lunar_track"]["start"] == midnight.isoformat()
    assert result["dark_windows"] == [{"start": midnight.isoformat(), "end": (midnight + MINUTE).isoformat()}]
    empty = build_lunar(BEIJING, midnight + timedelta(seconds=2), midnight + timedelta(seconds=59))
    assert empty["lunar_track"]["points"] == empty["dark_windows"] == empty["moon_events"] == []
    summer = datetime(1988, 7, 2, 22, tzinfo=ZoneInfo("Asia/Shanghai"))
    assert build_lunar(BEIJING, summer, summer)["lunar_track"]["start"] == "1988-07-02T21:00:00+08:00"
    with pytest.raises(ValueError):
        build_lunar(BEIJING, midnight.replace(tzinfo=None), midnight)
    with pytest.raises(ValueError):
        build_lunar(BEIJING, midnight, midnight - MINUTE)


def test_lunar_window_available_without_weather_or_public_profile(monkeypatch):
    from app.routers import spots

    site = {"id": -2, "is_custom": True, "lng": 116.4, "lat": 39.9,
            "themes": ["星空"], "elevation": 45, "bortle_level": 5}
    first = datetime(2026, 12, 31, 13, 13, tzinfo=BJ)
    monkeypatch.setattr(spots.horizons, "local_horizon", lambda spot: None)
    def private_cache_must_stay_unused(*args):
        pytest.fail("临时点不能写入公开月球轨迹缓存")
    monkeypatch.setattr(spots, "_public_lunar", private_cache_must_stay_unused)
    result = spots.weather.point_forecast(site, first.replace(minute=0), online=False)
    data = spots._window(site, first, result)
    assert data["source"] == "sample"
    assert data["lunar_track"]["step_seconds"] == 300
    assert data["lunar_track"]["start"] == "2026-12-31T13:00:00+08:00"
    assert len(data["dark_windows"]) == 2 and len(data["moon_events"]) == 4
    assert not any(data["trip_windows"].values())
