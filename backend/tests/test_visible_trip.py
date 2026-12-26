"""黄金段太阳上缘可见分钟。使用固定天气、合成山脊和本地地形，全程离线。"""

from datetime import UTC, datetime, timedelta
from math import ceil

from astral import Observer
import pytest

from app import astro, horizons
from test_astro import forecast


MINUTE = timedelta(minutes=1)
START = datetime(2026, 12, 30, 16, tzinfo=astro.BEIJING)
OBSERVER = Observer(39.98, 115.5, 101.65)


def _profile(angle):
    return {"open_horizon_deg": -4, "angles": [angle] * 36_000}


def _ridge(profile, offset, value):
    # 在指定整分钟的太阳方向附近抬高山脊或制造缺测，两侧分钟的角度保持独立。
    az = astro.sun.azimuth(OBSERVER, START + offset * MINUTE)
    i = int(az * 100)
    profile["angles"][i - 1:i + 3] = [value] * 4


def _windows(profile, anchor=START, late_cloud=0):
    hours = []
    for i, row in enumerate(forecast(49, START.isoformat())):
        instant = datetime.fromisoformat(row["time"])
        hours.append((instant, {**row, "moon_illumination": 0.2, "cloud_low": late_cloud if i == 1 else 0}))
    return astro._trip_windows(hours, anchor, OBSERVER, 3, profile)


def test_fully_blocked_best_hour_still_finds_lower_scoring_visible_hour():
    profile = _profile(20)
    for offset in range(60, 64):
        _ridge(profile, offset, -4)
    slot = _windows(profile, late_cloud=80)["sunset"]
    assert slot["terrain_status"] == "blocked" and slot["score"] == 100
    assert slot["end"] == "2026-12-30T17:00:00+08:00"
    visible = slot["visible_window"]
    assert visible["start"] == slot["end"] and visible["score"] == 64
    assert visible["end"] == "2026-12-30T17:03:20+08:00"
    assert visible["midpoint"] == "2026-12-30T17:01:00+08:00"
    assert visible["visible_minutes"] == 4
    assert visible["terrain_status"] == "visible" and visible["terrain_blocked"] is False
    assert set(visible) == (set(slot) - {"visible_window"}) | {"visible_minutes"}


def test_equal_scores_merge_across_hour_clip_fractional_start_and_end():
    result = _windows(_profile(-4), anchor=START.replace(minute=57, second=2))
    slot = result["sunset"]["visible_window"]
    assert slot["start"] == "2026-12-30T16:58:00+08:00"
    assert slot["end"] == "2026-12-30T17:03:20+08:00"
    assert slot["visible_minutes"] == 6 and slot["midpoint"] == "2026-12-30T17:00:00+08:00"
    assert result["sunrise"]["visible_window"]["start"] == "2026-12-31T07:38:00+08:00"
    assert "visible_window" not in result["night"]
    assert _windows(_profile(-4), anchor=START.replace(hour=17, minute=3, second=1))["sunset"] is None


def test_serialized_start_never_opens_the_previous_minute():
    row = forecast(1, START.isoformat())[0]
    left = START.replace(minute=22, microsecond=117188)
    _, slots = astro._best_windows([(START, {**row, "moon_illumination": 0.2})],
                                   {"日落": [(left, left + 4 * MINUTE)]}, START, OBSERVER, 3)
    displayed = datetime.fromisoformat(slots["日落"]["start"])
    assert displayed >= left
    assert astro._first_minute(displayed) == START.replace(minute=23)


@pytest.mark.parametrize("gap", [None, 15])
def test_missing_or_blocked_minute_breaks_runs_then_prefers_longest_and_earliest(gap):
    profile = _profile(15)
    for offset in [45, 46, 47, 48, 49, 50, 54, 55, 56]:
        _ridge(profile, offset, -4)
    _ridge(profile, 47, gap)
    # 45–46、48–50、54–56 同分，取较早的三分钟。
    slot = _windows(profile)["sunset"]["visible_window"]
    assert slot["start"] == START.replace(minute=48).isoformat()
    assert slot["end"] == START.replace(minute=51).isoformat()
    assert slot["midpoint"] == START.replace(minute=49).isoformat()
    assert slot["visible_minutes"] == 3


@pytest.mark.parametrize("profile", [None, _profile(None), _profile(20),
                                      {"open_horizon_deg": 10, "angles": [-4] * 360}])
def test_no_confirmed_visible_minute_keeps_original_golden_recommendation(profile):
    slots = _windows(profile)
    for key in ("sunrise", "sunset"):
        assert slots[key]["score"] == 100
        assert slots[key]["visible_window"] is None
    assert slots["night"]["terrain_status"] is None
    assert "visible_window" not in slots["night"]


def test_one_minute_at_badaling_matches_quantized_frontend_and_both_apis():
    # 此时使用未量化的太阳高度会少算一个临界分钟。太阳中心低于山脊，上缘仍可见。
    spot = {"id": 51, "is_custom": False, "lng": 116.0158611, "lat": 40.3608343, "elevation": 864,
            "themes": ["长城", "山峰", "日出"], "bortle_level": 5}
    anchor = datetime(2026, 10, 23, 17, 26, tzinfo=astro.BEIJING)
    hours = forecast(61, anchor.replace(minute=0).isoformat())
    ranking = astro.ranking_summary(spot, hours, anchor)["windows"]
    detail = astro.build_window(spot, hours, anchor, include_trip=True)["trip_windows"]
    assert ranking == detail
    slot = ranking["sunset"]["visible_window"]
    assert slot["start"] == slot["midpoint"] == anchor.isoformat()
    assert slot["end"] == (anchor + MINUTE).isoformat() and slot["visible_minutes"] == 1
    assert slot["terrain_status"] == "visible" and slot["terrain_blocked"] is False
    assert slot["sun_azimuth"] == 255.759 and slot["sun_elevation"] == -0.681
    # 不用已经四舍五入到 0.001° 的显示值复算临界时刻。
    ridge = horizons.horizon_at(horizons.get_horizon(spot), slot["sun_azimuth"])
    assert slot["sun_elevation"] < ridge < slot["sun_elevation"] + 16/60
    # 让原黄金窗口中点也落在 17:26，不能一边称该分钟可见一边提示被遮挡。
    earlier = anchor - 2 * MINUTE
    original = astro.ranking_summary(spot, forecast(61, earlier.replace(minute=0).isoformat()), earlier)
    assert original["windows"]["sunset"]["midpoint"] == anchor.isoformat()
    assert original["windows"]["sunset"]["terrain_status"] == "visible"
    assert not any(astro.build_window(spot, hours, anchor)["trip_windows"].values())
    profile = horizons.get_horizon(spot)
    observer = astro._observer(spot, profile)
    for key in ("sunset", "sunrise"):
        candidate = ranking[key]["visible_window"]
        left, right = (datetime.fromisoformat(candidate[k]) for k in ("start", "end"))
        assert candidate["visible_minutes"] == ceil((right - left) / MINUTE)
        while left < right:
            z, az = astro.sun.zenith_and_azimuth(observer, left.astimezone(UTC))
            state = horizons.visibility_at(profile, round(az * 1000) / 1000, round((90 - z) * 1000) / 1000)
            assert state["visible"] is True
            left += MINUTE


def test_visibility_excludes_48h_endpoint_and_year_2100():
    open_sky = {"open_horizon_deg": -90, "angles": [-90] * 360}
    for start, end in [(START, START + 48 * astro.HOUR),
                       (datetime(2099, 12, 31, 16, tzinfo=astro.BEIJING), datetime(2100, 1, 1, tzinfo=astro.BEIJING))]:
        period = (end - timedelta(seconds=90), end + MINUTE)
        assert astro._visible_intervals(OBSERVER, open_sky, period, start) == [(end - MINUTE, end)]
        assert astro._visible_intervals(OBSERVER, open_sky, (end, end + MINUTE), start) == []
