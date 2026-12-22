"""分项缺测标记的逐小时、时段和跨接口核验。使用固定预报，不联网。"""
from datetime import datetime

import pytest
from astral import Observer

from app import astro, weather
from app.routers import spots
from test_astro import SPOT, WEATHER, forecast

FIELDS = ["precipitation", "precipitation_probability", "wind_gusts"]
ZERO = dict.fromkeys(FIELDS, 0)
START = datetime(2026, 12, 31, 10, tzinfo=astro.BEIJING)


@pytest.mark.parametrize(("extra", "missing", "penalty"), [
    (ZERO, [], 0),
    ({}, FIELDS, 0),
    (dict.fromkeys(FIELDS), FIELDS, 0),
    ({"precipitation": 2}, FIELDS[1:], 24),
    ({"precipitation_probability": 100, "wind_gusts": 0}, ["precipitation"], 12),
    ({"wind_gusts": 42}, FIELDS[:2], 6),
    ({**ZERO, "temperature": None, "relative_humidity": None}, [], 0),
])
def test_missing_differs_from_measured_zero(extra, missing, penalty):
    day, _, factors = astro._adjusted_scores({**WEATHER, **extra}, 3, 30, 0, 0)
    assert day == 100 - penalty
    assert factors["missing_inputs"] == missing


def test_invalid_cache_does_not_turn_into_a_measurement():
    raw = [{**WEATHER, "time": START.isoformat(), "temperature": -7, "precipitation": -1,
            "precipitation_probability": 101, "wind_gusts": False}]
    row = weather._select(raw, [START])[0]
    assert row["temperature"] == -7 and all(row[key] is None for key in FIELDS)
    assert raw[0]["precipitation"] == -1


def test_window_aggregates_only_covered_hours_including_before_midpoint():
    rows = [{**row, **ZERO, "moon_illumination": 0} for row in forecast(4, START.isoformat())]
    rows[0]["precipitation_probability"] = None
    rows[2]["precipitation"] = None
    rows[3]["wind_gusts"] = None
    hours = [(datetime.fromisoformat(row["time"]), row) for row in rows]
    best, windows = astro._best_windows(hours, {"日景": [(START, START + 3 * astro.HOUR)]},
                                        START, Observer(40, 116), 3)
    assert best == windows["日景"] and best["score"] == 100
    assert best["end"] == rows[3]["time"]
    assert best["missing_inputs"] == FIELDS[:2]


def test_detail_ranking_and_compare_select_same_hour_and_declare_window_gaps(monkeypatch):
    rows = [{**row, **ZERO} for row in forecast(61, START.isoformat())]
    rows[0]["wind_gusts"] = None
    rows[48]["precipitation"] = None
    rows[48]["wind_gusts"] = None
    spot = {**SPOT, "is_custom": False, "name": "测试机位"}
    monkeypatch.setattr(spots.spatial, "get_spot", lambda i: {**spot, "id": i})
    monkeypatch.setattr(weather, "forecast_details", lambda *_: (rows, "cache", {"fetched_at": START.isoformat()}))
    detail = astro.build_window(spot, rows, START, include_trip=True)
    ranking = astro.ranking_summary(spot, rows, START)
    assert detail["trip_windows"] == ranking["windows"]
    assert detail["score_factors"]["missing_inputs"] == ["wind_gusts"]
    assert len(ranking["missing_inputs"]) == 49
    for i, expected in [(0, ["wind_gusts"]), (1, []), (48, ["precipitation", "wind_gusts"])]:
        compare = spots.compare("1,2", at=START + i * astro.HOUR, start=START)
        assert compare["items"][0]["missing_inputs"] == expected
        assert detail["hourly"][i]["score_factors"]["missing_inputs"] == expected
        assert ranking["missing_inputs"][i] == expected
    for name in ["sunset", "sunrise"]:
        slot = ranking["windows"][name]
        assert slot["missing_inputs"] == []
        if slot["visible_window"]:
            assert slot["visible_window"]["missing_inputs"] == []
