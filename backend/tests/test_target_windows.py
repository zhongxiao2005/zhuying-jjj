"""未来日月对齐。真实本地地形和 PostGIS，逐分钟基准对照跳步搜索。"""
from datetime import UTC, date, datetime
from math import acos, cos, degrees, radians, sin

import pytest
from astral import Observer

from app import target_windows as tw
from app.routers import sightline
from test_api import client

URL = "/api/target-windows"
QUERY = {
    "origin": {"lng": 115.5, "lat": 39.98},
    "target": {"lng": 115.52, "lat": 39.97},
    "target_height_m": 200, "spot_id": 1, "date": "2026-12-22",
    "days": 90, "body": "sun", "tolerance_deg": 2,
}


def test_real_profile_and_guards(client, monkeypatch):
    params = {k: QUERY[k] for k in ("origin", "target", "target_height_m")}
    reference = client.post("/api/sightline", json=params).json()
    for body in ("sun", "moon"):
        response = client.post(URL, json={**QUERY, "body": body})
        assert response.status_code == 200
        report = response.json()
        assert report["until_date"] == "2027-03-21"
        assert report["horizon_quality"] == "detailed"
        assert report["azimuth"] == reference["azimuth"]
        assert report["target_elevation_deg"] == reference["profile"]["target_elevation_deg"]
        assert report["target_status"] == reference["profile"]["status"]
        assert {w["terrain_status"] for w in report["windows"]} == {"visible", "blocked"}
        for w in report["windows"]:
            assert w["start"] <= w["best_time"] <= w["end"]
            assert w["start"][:10] == w["end"][:10] and w["start"].endswith("+08:00")
            assert 0 < w["elevation_deg"] and 0 <= w["separation_deg"] <= 2
            upper = w["elevation_deg"] + (tw.sun.SUN_APPARENT_RADIUS if body == "sun" else 0)
            if abs(upper - w["horizon_deg"]) > 0.001:
                assert (upper > w["horizon_deg"]) == (w["terrain_status"] == "visible")

    mismatch = client.post(URL, json={**QUERY, "spot_id": 2}).json()
    assert mismatch["horizon_quality"] is None
    assert mismatch["windows"] and all(w["terrain_status"] == "unknown" for w in mismatch["windows"])
    custom = client.post(URL, json={**params, "date": "2099-12-31"}).json()
    assert custom["horizon_quality"] == "coarse" and custom["until_date"] == custom["date"]
    monkeypatch.setattr(sightline, "sightline", lambda _: {"profile": None})
    assert client.post(URL, json=QUERY).status_code == 422


def test_invalid_parameters(client):
    invalid = {
        "date": ["1900-12-31", "2100-01-01", "2025-02-29", 0, "2026-12-22T00:00"],
        "body": ["stars"], "days": [29, 91], "spot_id": [0, 1000, True],
        "target_height_m": [-1, 1001, False], "tolerance_deg": [0, 3, True],
        "target": [QUERY["origin"], {"lng": 121.5, "lat": 31.2}],
        "origin": [{"lng": 120, "lat": 15}], "azimuth": [123],
    }
    for key, values in invalid.items():
        for value in values:
            assert client.post(URL, json={**QUERY, key: value}).status_code == 422, (key, value)


@pytest.mark.parametrize("body", ["moon", "sun"])
def test_adaptive_search_agrees_with_all_minutes(body):
    observer = Observer(39.98, 115.5)
    start = date(2027, 1, 2)
    direction = tw._direction(observer, body)
    initial = datetime(2027, 1, 2, tzinfo=tw.BEIJING).astimezone(UTC)
    bearing, elevation = direction(initial + (1440 + (275 if body == "moon" else 495)) * tw.MINUTE)
    report = tw.scan(observer, None, bearing, elevation, start, 3, body, 1)
    expected = {}
    for i in range(3 * 1440):
        minute = initial + i * tw.MINUTE
        az, alt = direction(minute)
        dot = (cos(radians(alt)) * cos(radians(elevation)) * cos(radians(az - bearing))
               + sin(radians(alt)) * sin(radians(elevation)))
        if alt > 0 and dot >= cos(radians(1)):
            expected[minute] = degrees(acos(min(1, dot)))
    found = set()
    for w in report["windows"]:
        t = datetime.fromisoformat(w["start"])
        candidates = []
        while t <= datetime.fromisoformat(w["end"]):
            candidates.append(t)
            t += tw.MINUTE
        assert not found.intersection(candidates)
        found.update(candidates)
        best = min(candidates, key=expected.get)
        assert best == datetime.fromisoformat(w["best_time"])
        assert abs(expected[best] - w["separation_deg"]) < 1e-5
    assert found and found == set(expected)


def test_midnight_split_and_north_wrap(monkeypatch):
    def fake(utc):
        minute = utc.hour * 60 + utc.minute
        return (359.9, 1) if utc.date() == date(2028, 2, 29) and 958 <= minute <= 962 else (1.5, 1)

    monkeypatch.setattr(tw, "_direction", lambda *_: fake)
    windows = tw.scan(Observer(), None, 0.1, 1, date(2028, 2, 29), 2, "moon", 0.5)["windows"]
    assert [(w["start"][:16], w["end"][11:16]) for w in windows] == [
        ("2028-02-29T23:58", "23:59"), ("2028-03-01T00:00", "00:02")]
    assert all(w["best_time"] == w["start"] and w["terrain_status"] == "unknown" for w in windows)
