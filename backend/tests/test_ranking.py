"""排名、详情和对比共用一个时间轴。仅用 test_api 的隔离 schema 和模拟气象响应。"""
from datetime import UTC, datetime, timedelta
from math import ceil, floor

import pytest
from astral import Observer, sun
from test_api import PUBLIC_IDS, client, read
from test_lunar import reference_height

from app import astro, horizons, weather
from app.db import cursor

HOUR = weather.HOUR
TODAY = datetime(2026, 12, 30, tzinfo=weather.BJ)
NOW = TODAY + 9 * HOUR
ANCHOR = TODAY + 23 * HOUR + timedelta(minutes=47)


class Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz)


def _payload(lat, lng):
    times = [(TODAY + i * HOUR).strftime("%Y-%m-%dT%H:%M") for i in range(120)]
    hourly = {
        "time": times, "cloud_cover": [i % 100 for i in range(120)],
        "cloud_cover_low": [i % 50 for i in range(120)], "cloud_cover_mid": [25] * 120,
        "cloud_cover_high": [40] * 120, "visibility": [18000] * 120,
        "wind_speed_10m": [8] * 120, "temperature_2m": [-3] * 120,
    }
    return {"latitude": lat, "longitude": lng, "utc_offset_seconds": 28800, "hourly": hourly}


@pytest.fixture
def requests(client, monkeypatch):
    calls = []

    def batch(lat, lng):
        pairs = list(zip(map(float, str(lat).split(",")), map(float, str(lng).split(",")), strict=True))
        calls.append(pairs)
        rows = [_payload(*pair) for pair in pairs]
        return rows if len(rows) > 1 else rows[0]

    # test_api 已禁用真实 HTTP。只允许走上面的模拟入口，保留实际解码、查库和写入。
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    monkeypatch.delenv("WEATHER_CUSTOM_SPOTS", raising=False)
    monkeypatch.setattr(weather, "datetime", Clock)
    monkeypatch.setattr(weather, "_request", batch)
    monkeypatch.setattr(weather, "_retry_after", {})
    with cursor() as cur:
        cur.execute("SELECT current_schema() AS name")
        assert cur.fetchone()["name"].startswith("test_zhuying_")
    return calls


def _custom(client):
    result = client.post("/api/spots", json={"name": "隔离测试点", "lng": 116.39563, "lat": 39.90125})
    assert result.status_code == 201
    return result.json()["id"]


def test_ranking_excludes_private_spots_and_reuses_public_cache(client, requests, monkeypatch):
    sid = _custom(client)
    monkeypatch.setenv("WEATHER_CUSTOM_SPOTS", "1")
    public = [f["properties"] for f in read(client, "spots")["features"] if f["properties"]["is_custom"] is False]
    ranking = read(client, "spots/ranking", at=ANCHOR.isoformat())
    assert ranking["total"] == len(public) == len(PUBLIC_IDS)
    assert [r["id"] for r in ranking["items"]] == [s["id"] for s in public]
    assert requests == [[(s["lat"], s["lng"]) for s in public]]
    for item in ranking["items"]:
        assert len(item["day"]) == len(item["night"]) == 49
        assert item["fetched_at"] == NOW.isoformat()
        assert item["expires_at"] == (NOW + HOUR).isoformat()
        assert item["windows"]["sunset"] is None  # 当日 23:47 已过日落，不借用次日日落。
        assert item["windows"]["night"]["start"] >= ANCHOR.isoformat()
        assert item["windows"]["sunrise"]["start"].startswith("2026-12-31T")
    assert read(client, "spots/ranking", at=ANCHOR.isoformat()) == ranking
    shifted = read(client, "spots/ranking", at=(ANCHOR + HOUR).isoformat())
    assert shifted["items"][0]["day"][:48] == ranking["items"][0]["day"][1:]
    comparison = read(client, "spots/compare", ids=f"1,{sid}", start=ANCHOR.isoformat())
    assert comparison["mixed_sources"] is True
    assert [item["source"] for item in comparison["items"]] == ["cache", "sample"]
    assert len(requests) == 1
    with cursor() as cur:
        cur.execute("SELECT spot_id FROM weather_cache ORDER BY spot_id")
        assert [row["spot_id"] for row in cur.fetchall()] == [s["id"] for s in public]


def test_boundary_hour_scores_match_detail_and_ranking(client, requests):
    ranking = read(client, "spots/ranking", at=ANCHOR.isoformat())
    by_id = {r["id"]: r for r in ranking["items"]}
    detail = {sid: read(client, f"spots/{sid}/astro-window", at=ANCHOR.isoformat()) for sid in (29, 1)}
    for sid, window in detail.items():
        assert window["trip_windows"] == by_id[sid]["windows"]
    for offset in (0, 1, 24, 48):
        at = ANCHOR + offset * HOUR
        data = read(client, "spots/compare", ids="29,1", start=ANCHOR.isoformat(), at=at.isoformat())
        assert data["time"] == at.replace(minute=0).isoformat()
        assert data["start"] == ANCHOR.isoformat() and data["mixed_sources"] is False
        assert [r["id"] for r in data["items"]] == [29, 1]
        for item in data["items"]:
            sid = item["id"]
            window = detail[sid]
            row = (window["hourly"] + window["outlook"])[offset]
            assert item["source"] == window["source"] == "cache"
            assert item["fetched_at"] == window["weather_meta"]["fetched_at"] == by_id[sid]["fetched_at"]
            assert item["metrics"][1] == 100 - row["cloud_cover"]
            assert item["metrics"][3] == row["score"]
            assert item["score_day"] == row["score_day"] == by_id[sid]["day"][offset]
            assert item["score_night"] == row["score_night"] == by_id[sid]["night"][offset]
    assert len(requests) == 1


def test_partial_period_does_not_turn_sample_into_forecast(client, requests):
    # 缓存有第 4 天当前整点，但没有本次窗口结尾的第 6 天。三个接口必须做相同判断。
    read(client, "spots/ranking", at=ANCHOR.isoformat())
    start = TODAY + 72 * HOUR
    at = start + 8 * HOUR
    detail = read(client, "spots/1/astro-window", at=start.isoformat())
    assert detail["source"] == "sample"
    assert detail["trip_windows"] == {"sunrise": None, "night": None, "sunset": None}
    result = read(client, "spots/compare", ids="1,2", start=start.isoformat(), at=at.isoformat())
    assert result["mixed_sources"] is False
    assert all(r["source"] == "sample" and r["is_fallback"] for r in result["items"])
    assert result["items"][0]["metrics"][3] == detail["hourly"][8]["score"]
    ranking = read(client, "spots/ranking", at=start.isoformat())
    assert ranking["items"] == []
    assert ranking["retry_at"] == detail["weather_meta"]["retry_at"] == (TODAY + 24 * HOUR).isoformat()
    assert len(requests) == 1


def test_stale_and_incomplete_cache_excluded_from_ranking(client, requests, monkeypatch):
    read(client, "spots/ranking", at=ANCHOR.isoformat())
    with cursor() as cur:
        cur.execute("UPDATE weather_cache SET updated_at = %s WHERE spot_id = 1", (NOW - HOUR,))
        cur.execute("UPDATE weather_cache SET payload = payload #- '{hours,80}' WHERE spot_id = 2")
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    data = read(client, "spots/ranking", at=ANCHOR.isoformat())
    assert data["total"] == len(PUBLIC_IDS)
    assert sorted(r["id"] for r in data["items"]) == sorted(PUBLIC_IDS - {1, 2})
    comparison = read(client, "spots/compare", ids="1,2", start=ANCHOR.isoformat())
    assert [item["source"] for item in comparison["items"]] == ["stale", "sample"]
    assert comparison["mixed_sources"] is True
    expired = read(client, "spots/1/astro-window", at=ANCHOR.isoformat())
    assert expired["source"] == "stale" and not any(expired["trip_windows"].values())
    assert len(requests) == 1


def test_compare_rejects_hours_outside_timeline(client, requests):
    for offset in (-1, 49):
        response = client.get("/api/spots/compare", params={
            "ids": "1,2", "start": ANCHOR.isoformat(), "at": (ANCHOR + offset * HOUR).isoformat(),
        })
        assert response.status_code == 422
    assert not requests


def test_trip_dates_angles_and_obstruction_for_all_public_spots(client, requests):
    # 北京时间跨年。即使机位原题材仅有城市或长城，也按相同的三种出行目的计算。
    anchor = TODAY + timedelta(days=1, hours=9, minutes=23)
    report = read(client, "spots/ranking", at=anchor.astimezone(UTC).isoformat())
    assert report["anchor"] == anchor.isoformat()
    assert report["start"] == anchor.replace(minute=0).isoformat()
    spots = {f["id"]: f["properties"] for f in read(client, "spots")["features"]}
    assert sorted(item["id"] for item in report["items"]) == sorted(PUBLIC_IDS)
    assert any("星空" not in spot["themes"] for spot in spots.values())
    for item in report["items"]:
        spot = spots[item["id"]]
        windows = item["windows"]
        assert set(windows) == {"sunset", "night", "sunrise"}
        assert windows["sunset"]["start"].startswith("2026-12-31T")
        assert windows["sunrise"]["start"].startswith("2027-01-01T")
        assert windows["sunset"]["end"] < windows["night"]["start"] < windows["sunrise"]["start"]
        assert windows["night"]["end"] < windows["sunrise"]["start"]
        profile = horizons.get_horizon(spot)
        observer = Observer(spot["lat"], spot["lng"], profile["dem_elevation"] + profile["eye_height_m"])
        for key, slot in windows.items():
            left, right, middle = (datetime.fromisoformat(slot[k]) for k in ("start", "end", "midpoint"))
            assert anchor <= left < right <= anchor + 48 * HOUR
            first_minute = ceil(left.timestamp() / 60)
            expected_minute = floor((first_minute + right.timestamp() / 60) / 2)
            assert middle.timestamp() == expected_minute * 60 and 0 <= slot["score"] <= 100
            assert slot["sun_elevation"] == pytest.approx(sun.elevation(observer, middle), abs=0.01)
            assert slot["moon_elevation"] == pytest.approx(reference_height(observer, middle.astimezone(UTC)), abs=0.01)
            assert 0 <= slot["moon_illumination"] <= 1
            if key == "night":
                assert slot["sun_elevation"] <= -18
                assert slot["terrain_status"] is slot["terrain_blocked"] is slot["horizon_deg"] is None
            else:
                assert slot["sun_elevation"] <= 6
                expected = horizons.terrain_visibility(spot, middle)
                assert slot["terrain_status"] == expected["status"]
                assert slot["terrain_blocked"] == expected["blocked"]
                assert slot["horizon_deg"] == expected["horizon_deg"]
    for item in report["items"][:2]:
        detail = read(client, f"spots/{item['id']}/astro-window", at=anchor.isoformat())
        assert detail["trip_windows"] == item["windows"]
    assert len(requests) == 1


def test_preview_trip_requires_valid_forecast(client, requests):
    point = {"id": -1, "lat": 39.901, "lng": 116.395, "at": NOW.isoformat()}
    offline = client.post("/api/spots/preview", json=point).json()
    assert offline["source"] == "sample" and not any(offline["trip_windows"].values())
    assert not requests
    online = client.post("/api/spots/preview", json={**point, "online": True}).json()
    assert online["source"] == "open-meteo"
    assert all(online["trip_windows"].values())
    assert online["trip_windows"]["night"]["terrain_status"] is None
    assert len(requests) == 1


def test_best_contiguous_periods_clip_at_anchor_and_merge_over_midnight(monkeypatch):
    spot = {"id": 90, "is_custom": False, "lat": 39.98, "lng": 115.5,
            "elevation": 100, "bortle_level": 2, "themes": ["城市"]}
    # 固定月亮在地平线下，让零点两侧的星空条件相同。
    monkeypatch.setattr(astro, "lunar_direction", lambda observer, when: (90, -8))
    monkeypatch.setattr(astro, "get_horizon", lambda spot: None)
    anchor = TODAY + timedelta(hours=16, minutes=43)
    first = anchor.replace(minute=0)
    rows = []
    for i in range(61):
        time = first + i * HOUR
        rows.append({"time": time.isoformat(), "cloud_cover": 0 if 7 <= i < 10 else 85,
                     "cloud_low": 0 if i in (0, 16) else 80, "cloud_mid": 40, "cloud_high": 40,
                     "visibility": 20, "wind_speed": 8})
    result = astro.ranking_summary(spot, rows, anchor)
    windows = result["windows"]
    assert windows["sunset"]["start"] == anchor.isoformat()
    assert windows["sunset"]["end"] == (first + HOUR).isoformat()
    assert windows["sunset"]["midpoint"] == TODAY.replace(hour=16, minute=51).isoformat()
    assert windows["sunset"]["score"] == windows["sunrise"]["score"] == 100
    assert windows["sunrise"]["start"] == (first + 16 * HOUR).isoformat()
    assert windows["night"]["start"] == (first + 7 * HOUR).isoformat()
    assert windows["night"]["end"] == (first + 10 * HOUR).isoformat()
    assert windows["sunrise"]["terrain_status"] == "unknown"
    assert windows["sunrise"]["terrain_blocked"] is None
    assert astro.ranking_summary({**spot, "themes": ["星空", "日出"]}, rows, anchor) == result
    assert astro.build_window(spot, rows, anchor, include_trip=True)["trip_windows"] == windows
