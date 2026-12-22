"""规划日期按固定 UTC+8 解释。仅使用本地示例小时行与内存中的机位。"""

from datetime import UTC, datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app import astro, horizons, weather
from app.routers import spots


FIXED = timezone(timedelta(hours=8))
HOUR = timedelta(hours=1)
SPOT = {
    "id": 1, "lng": 115.50, "lat": 39.98, "elevation": 2303,
    "bortle_level": 3, "themes": ["日出", "星空"], "is_custom": False,
}


@pytest.mark.parametrize("stamp, expected", [
    ("1900-12-31T16:00:00Z", "1901-01-01T00:00:00+08:00"),
    ("1986-07-01T23:30:00+08:00", "1986-07-01T23:30:00+08:00"),
    ("1986-07-01T23:30:00", "1986-07-01T23:30:00+08:00"),
    ("2099-12-31T15:59:59Z", "2099-12-31T23:59:00+08:00"),
])
def test_beijing_planning_minute(stamp, expected):
    assert spots._beijing(datetime.fromisoformat(stamp)).isoformat() == expected


@pytest.mark.parametrize("stamp", ["1900-12-31T15:59:00Z", "2099-12-31T16:00:00Z"])
def test_calendar_rejects_instant_outside_beijing_years(stamp):
    with pytest.raises(HTTPException) as err:
        spots._beijing(datetime.fromisoformat(stamp))
    assert err.value.status_code == 422


@pytest.mark.parametrize("local", [
    "1901-01-01T00:00", "1986-05-04T00:37", "1986-07-01T23:30",
    "1986-09-13T23:20", "1986-09-14T01:10", "2024-02-29T23:59", "2099-12-31T23:59",
])
def test_hourly_detail_ranking_and_terrain_share_one_calendar(local):
    requested = datetime.fromisoformat(local).replace(tzinfo=FIXED)
    anchor = spots._beijing(requested.astimezone(UTC))
    first = requested.replace(minute=0)
    rows, _, _ = weather.point_forecast(SPOT, anchor.replace(minute=0), online=False)
    detail = astro.build_window(SPOT, rows, anchor, include_trip=True)
    ranking = astro.ranking_summary(SPOT, rows, anchor)
    assert detail["timezone"] == "UTC+08:00"
    assert [r["time"] for r in detail["hourly"]] == [(first+i*HOUR).isoformat() for i in range(61)]
    assert detail["date"] == requested.date().isoformat()
    assert detail["moon"] == astro._moon_info(requested.date())
    assert detail["sun"]["sunrise"].endswith("+08:00")
    terrain = horizons.terrain_window(SPOT, requested.date())
    assert terrain["first_visible"].endswith("+08:00")
    assert terrain["last_visible"].endswith("+08:00")
    for field in ("day", "night"):
        assert ranking[field] == [r["score_"+field] for r in detail["hourly"][:49]]
    assert ranking["windows"] == detail["trip_windows"]
    if local == "2099-12-31T23:59":
        # 最后一分钟仍可选。推荐右端为排他边界，不能把 2100 年当作可选日期。
        assert detail["best_window"]["start"] == "2099-12-31T23:59:00+08:00"
        assert detail["best_window"]["end"] == "2100-01-01T00:00:00+08:00"


@pytest.mark.parametrize("local", ["1986-05-04T00:37", "1986-09-13T23:20"])
def test_compare_accepts_the_last_hour_across_historical_transitions(monkeypatch, local):
    def fake_spot(sid):
        return {**SPOT, "id": sid, "name": "本地测试", "is_custom": True, "difficulty": "中等"}

    monkeypatch.setattr(spots.spatial, "get_spot", fake_spot)
    start = datetime.fromisoformat(local).replace(tzinfo=FIXED)
    end = start + 48*HOUR
    comparison = spots.compare("1,2", at=end, start=start)
    assert comparison["time"] == end.replace(minute=0).isoformat()
    expected = weather._sample(SPOT, end.replace(minute=0))
    row = astro.build_window(fake_spot(1), [expected])["hourly"][0]
    assert comparison["items"][0]["score_night"] == row["score_night"]
