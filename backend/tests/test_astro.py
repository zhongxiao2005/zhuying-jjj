"""固定坐标、时刻与小时预报，天文和评分测试不依赖网络或数据库。"""

from datetime import UTC, datetime, timedelta

import pytest
from astral import Observer, moon, sun
from test_lunar import reference_height

from app.astro import BEIJING, _adjusted_scores, _rating, _scores, build_window, ranking_summary


SPOT = dict(id=1, lng=115.50, lat=39.98, elevation=2303, bortle_level=3, themes=["日出", "星空"])
WEATHER = dict(
    cloud_cover=0, cloud_low=0, cloud_mid=40, cloud_high=40,
    wind_speed=15, visibility=20, temperature=12,
)


def forecast(count=48, start="2026-12-21T00:00:00+08:00"):
    first = datetime.fromisoformat(start)
    return [{**WEATHER, "time": (first + timedelta(hours=i)).isoformat()} for i in range(count)]


def test_scoring():
    assert _scores(WEATHER, 1, 0) == (100, 100)
    assert _scores(WEATHER, 1, 1) == (100, 90)
    assert _scores({**WEATHER, "wind_speed": 25}, 1, 0) == (95, 98)
    assert _scores({**WEATHER, "wind_speed": 26}, 1, 0) == (90, 96)
    assert _scores({**WEATHER, "cloud_low": 10}, 1, 0)[0] == 96  # 95.5 四舍五入
    storm = dict(cloud_low=100, cloud_mid=80, cloud_high=100, cloud_cover=100,
                 visibility=0, wind_speed=42)
    assert _scores(storm, 9, 1) == (15, 4)
    assert [_rating(n) for n in (49, 50, 69, 70, 84, 85)] == [
        "谨慎前往", "一般", "一般", "良好", "良好", "极佳",
    ]


def test_local_days_and_moon_position():
    raw = forecast(61, "2026-12-31T21:00:00+08:00")
    result = build_window(SPOT, raw)
    assert len(result["hourly"]) == 61
    assert [day["date"] for day in result["days"]] == [
        "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03",
    ]
    assert result["days"][0]["sun"] == result["sun"]
    assert result["days"][0]["moon"] == result["moon"]
    assert result["hourly"][3]["moon_illumination"] == result["days"][1]["moon"]["illumination"]
    assert "score" not in raw[0]
    for row in result["hourly"]:
        assert row["score"] == row["score_night"]
        assert row["time"].endswith("+08:00")
        assert row["rating"] and row["reason"]
    first = result["hourly"][0]
    utc = datetime.fromisoformat(first["time"]).astimezone(UTC)
    assert first["moon_elevation"] == pytest.approx(reference_height(Observer(39.98, 115.50), utc), abs=0.01)
    for key in ("score", "score_day", "score_night", "rating", "reason"):
        assert result[key] == first[key]


def test_station_parallax_removes_moon_penalty_in_both_detail_and_ranking():
    spot = {**SPOT, "lng": 116.462, "lat": 39.909, "elevation": 120, "is_custom": True}
    hourly = forecast(1, "2026-02-25T02:00:00+08:00")
    first = datetime.fromisoformat(hourly[0]["time"])
    assert moon.elevation(Observer(spot["lat"], spot["lng"]), first.astimezone(UTC)) > 0
    row = build_window(spot, hourly)["hourly"][0]
    assert row["moon_elevation"] == -0.52 and row["moon_illumination"] > 0.5
    assert row["score_factors"]["moon_penalty"] == 0
    assert row["score_night"] == _scores(WEATHER, 3, 0)[1]
    assert ranking_summary(spot, hourly, first)["night"] == [row["score_night"]]


def test_solar_windows_and_altitude():
    low = build_window({**SPOT, "elevation": 0}, forecast())["sun"]
    high = build_window(SPOT, forecast())["sun"]
    assert high["sunrise"] < low["sunrise"] < low["sunset"] < high["sunset"]
    assert 110 < high["sunrise_azimuth"] < 130
    assert 230 < high["sunset_azimuth"] < 250
    morning, evening = high["blue_hour_morning"], high["blue_hour_evening"]
    assert morning[0] < morning[1] < high["golden_hour_morning"][0] < high["golden_hour_morning"][1]
    assert high["golden_hour_evening"][0] < high["golden_hour_evening"][1] < evening[0] < evening[1]
    for clock, target in zip(morning + evening, (-6, -4, -4, -6)):
        local = datetime.fromisoformat("2026-12-21T" + clock).replace(tzinfo=BEIJING)
        assert sun.elevation(Observer(39.98, 115.50), local) == pytest.approx(target, abs=0.25)


def test_best_window_only_uses_shootable_hours_and_first_48_hours():
    # 前 48 小时只有 10～12 点总云量小，后 13 小时完全晴朗。
    rows = forecast(61)
    for row in rows[:48]:
        row.update(cloud_cover=95, cloud_low=90)
    for row in rows[10:12]:
        row.update(cloud_cover=30, cloud_low=10)
    day = build_window({**SPOT, "themes": ["水景"]}, rows)
    assert day["score"] == day["score_day"]
    assert day["best_window"] == {
        "start": rows[10]["time"], "end": rows[12]["time"], "score": 96,
        "missing_inputs": ["precipitation", "precipitation_probability", "wind_gusts"],
    }
    night = build_window(SPOT, rows)["best_window"]
    start = datetime.fromisoformat(night["start"])
    end = datetime.fromisoformat(night["end"])
    assert end <= datetime.fromisoformat(rows[48]["time"])
    assert sun.elevation(Observer(39.98, 115.50), start + (end - start) / 2) < -18
    assert build_window(SPOT, rows[10:12])["best_window"] is None


def test_short_blue_and_golden_periods_are_not_lost_between_hourly_ticks():
    for theme, key in (("蓝调", "blue_hour_morning"), ("日出", "golden_hour_morning")):
        result = build_window({**SPOT, "themes": [theme]}, forecast(12))
        best = result["best_window"]
        assert [best[k][11:16] for k in ("start", "end")] == result["sun"][key]


def test_daylight_darkness_and_visible_moon():
    data = build_window(SPOT, forecast(24))
    assert data["score_version"] == "v6.0" and data["score_explanation"]
    midnight, before_sunrise, noon = (data["hourly"][i] for i in (0, 5, 12))
    assert midnight["score_day"] == 0 and noon["score_night"] == noon["score"] == 0
    assert noon["score_day"] == 100 and noon["score_factors"]["night_dark_pct"] == 0
    assert midnight["moon_illumination"] == before_sunrise["moon_illumination"] > 0.7
    assert midnight["moon_elevation"] > 0 > before_sunrise["moon_elevation"]
    assert midnight["score_factors"] == data["score_factors"]
    assert midnight["score_factors"]["moon_penalty"] > 0
    assert before_sunrise["score_factors"]["moon_penalty"] == 0
    assert midnight["score_night"] == _scores(WEATHER, 3, midnight["moon_illumination"])[1]
    assert before_sunrise["score_night"] == _scores(WEATHER, 3, 0)[1]


def test_twilight_weights_and_moon_horizon():
    # 太阳落至 −6° 时尚有蓝调，−18° 后达到完整天文黑夜。月亮在地平线上不扣分。
    scores = [_adjusted_scores(WEATHER, 1, solar, 0, 1)[:2] for solar in (20, -6, -9, -12, -18, -40)]
    assert scores == [(100, 0), (100, 0), (50, 25), (0, 50), (0, 100), (0, 100)]
    assert _adjusted_scores(WEATHER, 1, -18, 1, 1)[1] == 90


@pytest.mark.parametrize(("extra", "rain", "gust"), [
    ({}, 0, 0),
    ({"precipitation": None, "precipitation_probability": None, "wind_gusts": None}, 0, 0),
    ({"precipitation": 1, "precipitation_probability": 50, "wind_gusts": 30}, 12, 0),
    ({"precipitation": 0.2, "precipitation_probability": 75}, 9, 0),
    ({"wind_gusts": 50}, 0, 10),
    ({"precipitation": 8, "wind_gusts": 100}, 30, 20),
])
def test_weather_penalties_apply_to_both_subjects_without_double_counting(extra, rain, gust):
    raw = forecast(13)
    for row in raw:
        row.update(extra)
    result = build_window({**SPOT, "themes": ["水景"]}, raw)
    night, noon = (result["hourly"][i] for i in (5, 12))
    for row in (night, noon):
        assert row["score_factors"]["precipitation_penalty"] == rain
        assert row["score_factors"]["gust_penalty"] == gust
    assert night["score_night"] == _scores(WEATHER, 3, 0)[1] - rain - gust
    assert noon["score_day"] == 100 - rain - gust
    if rain:
        assert "降水" in noon["reason"]
    elif gust:
        assert "阵风" in noon["reason"]
    assert all("score_factors" not in row for row in raw)


def test_topical_windows_are_independent_and_keep_default_night():
    themes = ["日落", "星空", "蓝调", "日出"]
    raw = forecast(61)
    data = build_window({**SPOT, "themes": themes}, raw)
    assert set(data["best_windows"]) == set(themes)
    for theme in themes:
        standalone = build_window({**SPOT, "themes": [theme]}, raw)
        assert data["best_windows"][theme] == standalone["best_window"]
    assert data["best_window"] == data["best_windows"]["星空"]
    assert all(row["score"] == row["score_night"] for row in data["hourly"])


def test_golden_time_uses_daylight_inside_forecast_hour_and_respects_anchor():
    raw = forecast(2, "2026-12-21T07:00:00+08:00")
    raw[1].update(precipitation=2, wind_gusts=50)
    anchor = datetime.fromisoformat("2026-12-21T07:43:00+08:00")
    data = build_window(SPOT, raw, anchor=anchor)
    assert data["hourly"][0]["sun_elevation"] < -6 and data["hourly"][0]["score_day"] < 100
    # 整点光线不佳，但 07:43 已经过日出，08:00 后预报变差。
    assert data["best_windows"]["日出"] == {
        "start": anchor.isoformat(), "end": raw[1]["time"], "score": 100,
        "missing_inputs": ["precipitation", "precipitation_probability", "wind_gusts"],
    }
    assert data["best_window"] is None and data["best_windows"]["星空"] is None
    late = datetime.fromisoformat("2026-12-21T08:30:00+08:00")
    assert build_window(SPOT, raw, anchor=late)["best_windows"]["日出"] is None


def test_evening_twilight_does_not_suppress_night_after_astronomical_dusk():
    data = build_window(SPOT, forecast(1, "2026-12-21T18:00:00+08:00"))
    row, best = data["hourly"][0], data["best_window"]
    assert -18 < row["sun_elevation"] < -6
    assert row["time"] < best["start"] < best["end"] == "2026-12-21T19:00:00+08:00"
    assert row["score"] < best["score"] == _scores(WEATHER, 3, row["moon_illumination"])[1]


def test_generic_day_and_evening_selection_do_not_default_to_stars():
    raw = forecast(24)
    assert set(build_window({**SPOT, "themes": ["水景"]}, raw)["best_windows"]) == {"日景"}
    for row in raw[6:10]:
        row["precipitation_probability"] = 100
    result = build_window({**SPOT, "themes": ["日出", "日落"]}, raw)
    assert result["best_window"] == result["best_windows"]["日落"]
    assert result["best_windows"]["日出"]["score"] < result["best_window"]["score"]
    assert all(row["score"] == row["score_day"] for row in result["hourly"])


def test_last_partial_hour_stays_inside_48_hours_and_matches_single_hour_scoring():
    raw = forecast(61, "2026-12-21T10:00:00+08:00")
    for row in raw[:48]:
        row["cloud_low"] = 90
    spot = {**SPOT, "themes": ["水景"]}
    anchor = datetime.fromisoformat("2026-12-21T10:17:00+08:00")
    full = build_window(spot, raw, anchor=anchor)
    assert full["best_window"] == {
        "start": raw[48]["time"], "end": "2026-12-23T10:17:00+08:00", "score": 100,
        "missing_inputs": ["precipitation", "precipitation_probability", "wind_gusts"],
    }
    ranked = build_window(spot, raw[:49], anchor=anchor)
    for index in (0, 8, 24, 48):
        single = build_window(spot, [raw[index]])
        for key in ("score", "score_day", "score_night", "score_factors"):
            assert single[key] == ranked["hourly"][index][key] == full["hourly"][index][key]
