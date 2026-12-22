"""整分钟天文区间与逐小时天气的交集。只使用固定预报和本地天文计算。"""

from datetime import UTC, datetime, timedelta

import pytest
from astral import Observer, sun

from app import astro
from app.astro import BEIJING, HOUR, MINUTE
from app.routers import spots
from test_astro import SPOT, WEATHER, forecast
from test_lunar import reference_height


START = datetime(2026, 12, 31, 23, tzinfo=BEIJING)
OBSERVER = Observer(SPOT["lat"], SPOT["lng"])
CLEAR = {**WEATHER, "precipitation": 0, "precipitation_probability": 0, "wind_gusts": 0}
EMPTY = {"30": None, "60": None, "90": None}


def _slots(rows, intervals, anchor=START):
    windows = [{"start": (START + i * MINUTE).isoformat(), "end": (START + j * MINUTE).isoformat()}
               for i, j in intervals]
    return astro._moonless_windows(rows, anchor, OBSERVER, 1, (START, START + 3 * HOUR), windows)


@pytest.mark.parametrize("minutes", [29, 30, 59, 60, 89, 90])
def test_inclusive_last_dark_minute_and_exclusive_end(minutes):
    rows = [(START + i * HOUR, CLEAR) for i in range(2)]
    slots = _slots(rows, [(3, minutes + 2)])
    for key, slot in slots.items():
        if int(key) > minutes:
            assert slot is None
            continue
        assert slot["moonless_minutes"] == int(key)
        assert slot["start"] == (START + 3 * MINUTE).isoformat()
        assert slot["midpoint"] == (START + (3 + int(key) // 2) * MINUTE).isoformat()
        assert slot["end"] == (START + (3 + int(key)) * MINUTE).isoformat()
        assert slot["score"] == 100 and not slot["missing_inputs"]


def test_neither_weather_gaps_nor_moon_rise_can_be_bridged():
    rows = [(START, CLEAR), (START + 2 * HOUR, CLEAR)]
    assert _slots(rows, [(0, 179)])["90"] is None
    assert _slots(rows, [(1, 29), (31, 59)]) == EMPTY
    assert _slots(rows, [(0, 59)], START + 30 * MINUTE + timedelta(seconds=1)) == EMPTY


def test_weighted_score_and_weather_summary_cross_midnight():
    rows = [(START, {**CLEAR, "wind_gusts": None, "cloud_cover": 25, "wind_speed": 20}),
            (START + HOUR, {**CLEAR, "precipitation": None}),
            (START + 2 * HOUR, {**CLEAR, "precipitation_probability": None, "wind_speed": 40})]
    slots = _slots(rows, [(0, 119)])
    assert slots["60"]["start"] == (START + HOUR).isoformat()
    assert slots["60"]["missing_inputs"] == ["precipitation"]
    ninety = slots["90"]
    assert ninety["start"] == (START + 30 * MINUTE).isoformat()
    assert ninety["end"] == (START + 2 * HOUR).isoformat()
    assert ninety["score"] == 96  # (88 × 30 + 100 × 60) / 90
    assert ninety["max_cloud_cover"] == 25 and ninety["max_wind_speed"] == 20
    assert ninety["missing_inputs"] == ["precipitation", "wind_gusts"]


def test_tie_prefers_fewer_missing_inputs_then_earlier_start():
    rows = [(START, WEATHER), (START + HOUR, CLEAR), (START + 2 * HOUR, CLEAR)]
    slots = _slots(rows, [(0, 179)])
    assert all(slot["start"] == (START + HOUR).isoformat() for slot in slots.values())


def test_real_moonset_matches_independent_minute_check_and_ranking():
    anchor = datetime(2026, 12, 12, 13, 13, tzinfo=BEIJING)
    rows = forecast(61, anchor.replace(minute=0).isoformat())
    spot = {**SPOT, "is_custom": False}
    detail = spots._window(spot, anchor, (rows, "cache", {}))
    ranking = astro.ranking_summary(spot, rows, anchor)
    assert detail["trip_windows"] == ranking["windows"]
    slot = ranking["windows"]["night"]["moonless_windows"]["90"]
    first = datetime.fromisoformat(slot["start"]).astimezone(UTC)
    assert reference_height(OBSERVER, first - MINUTE) >= 0
    for i in range(90):
        assert reference_height(OBSERVER, first + i * MINUTE) < 0
        assert sun.elevation(OBSERVER, first + i * MINUTE) <= -18
    assert slot["score"] == astro._scores(WEATHER, SPOT["bortle_level"], 0)[1]
    assert slot["score"] > ranking["night"][6]  # 19 点整月亮尚未落下。


def test_full_moon_keeps_ordinary_night_only():
    anchor = datetime(2026, 12, 23, 12, tzinfo=BEIJING)
    night = astro.ranking_summary(SPOT, forecast(49, anchor.isoformat()), anchor)["windows"]["night"]
    assert night["score"] > 0 and night["moonless_windows"] == EMPTY


@pytest.mark.parametrize("source", ["stale", "sample"])
def test_unusable_weather_keeps_astronomy_without_scored_trips(source):
    rows = forecast(61, START.isoformat())
    detail = spots._window({**SPOT, "is_custom": False}, START, (rows, source, {}))
    assert detail["dark_windows"] and detail["trip_windows"]["night"] is None
