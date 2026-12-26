"""站位参考海拔、档案值和观察视高三种口径。沿用隔离 schema，天气只用测试应答。"""

from datetime import datetime

import pytest
from test_api import PUBLIC_IDS, client, read
from test_ranking import ANCHOR, requests

from app import horizons, profiles, weather


def test_sample_weather_uses_station_without_adjusting_saved_coordinates():
    spot = {"id": 1, "is_custom": False, "lng": 115.5, "lat": 39.98, "elevation": 2303}
    first = datetime(1986, 7, 1, tzinfo=weather.BJ)
    rows, source, _ = weather.forecast_details(spot, first, 1)
    assert source == "sample"
    assert rows == [weather._sample({**spot, "elevation": 1161.4}, first)]
    assert spot["elevation"] == 2303
    assert weather.point_forecast(spot, first, 1)[0] == [weather._sample(spot, first)]
    temporary = {**spot, "id": -1, "elevation": 0}
    height = horizons.station(temporary)["elevation_m"]
    assert height > 0
    assert weather.point_forecast(temporary, first, 1)[0] == [weather._sample({**spot, "elevation": height}, first)]


def test_station_threshold_and_archive_fallback():
    spot = {"id": 1, "is_custom": False, "lng": 115.5, "lat": 39.98, "elevation": 2303}
    for delta in (100, -100, 99.9, -99.9, 0):
        profile = {"dem_elevation": 2303 + delta, "eye_height_m": 1.65, "delta_m": 987}
        assert horizons.station(spot, profile) == {
            "elevation_m": 2303 + delta, "basis": "dem", "delta_m": delta, "needs_check": abs(delta) >= 100,
        }
    # 坐标漂移后同一编号也不得继续引用预计算 DEM。
    assert horizons.station({**spot, "lng": 116.0}) == {
        "elevation_m": 2303, "basis": "archive", "delta_m": None, "needs_check": True,
    }


def test_public_station_consistent_across_geojson_ranking_detail_and_radar(client, requests):
    spots = read(client, "spots")["features"]
    station = {s["id"]: s["properties"]["station"] for s in spots}
    assert station.keys() == PUBLIC_IDS
    for feature in spots:
        props = feature["properties"]
        dem = horizons.get_horizon(props)["dem_elevation"]
        assert feature["geometry"]["coordinates"][2] == props["elevation"]
        delta = round(dem - props["elevation"], 1)
        assert props["station"] == {
            "basis": "dem", "elevation_m": dem, "delta_m": delta, "needs_check": abs(delta) >= 100,
        }
    assert station[1] == {"basis": "dem", "elevation_m": 1161.4, "delta_m": -1141.6, "needs_check": True}
    assert read(client, "spots/1")["properties"]["station"] == station[1]
    assert read(client, "spots/1")["geometry"]["coordinates"] == [115.5, 39.98, 2303]
    nearby = read(client, "spots/6/nearby", radius_km=10)["features"]
    assert nearby and all(s["properties"]["station"] == station[s["id"]] for s in nearby)
    at = ANCHOR.isoformat()
    ranking = read(client, "spots/ranking", at=at)
    assert {row["id"]: row["station"] for row in ranking["items"]} == station
    detail = read(client, "spots/1/astro-window", at=at)
    assert detail["station"] == station[1]
    assert detail["observer_elevation"] == pytest.approx(station[1]["elevation_m"] + 1.65)
    items = read(client, "spots/compare", ids="1,4,3", at=at)["items"]
    for item in items:
        assert item["station"] == station[item["id"]]
        assert item["metrics"][2] == round(item["station"]["elevation_m"] / 30, 1)
    assert len(requests) == 1


def test_custom_station_uses_entered_value_without_private_model_in_list_or_compare(client, monkeypatch):
    body = {"name": "隔离测试机位", "lng": 116.395, "lat": 39.901, "elevation": 253.5}
    station = {"basis": "custom", "elevation_m": 253.5, "delta_m": None, "needs_check": False}
    with monkeypatch.context() as patch:
        def no_lookup(*args):
            pytest.fail("列表、增改和对比不需要私有点的地形扫描或像元采样")

        patch.setattr(horizons, "local_horizon", no_lookup)
        patch.setattr(profiles, "ground_at", no_lookup)
        saved = client.post("/api/spots", json=body).json()
        sid = saved["id"]
        assert saved["properties"]["station"] == station
        assert read(client, f"spots/{sid}")["properties"]["station"] == station
        by_id = {s["id"]: s["properties"] for s in read(client, "spots")["features"]}
        assert by_id[sid]["station"] == station
        result = read(client, "spots/compare", ids=f"{sid},1")["items"][0]
        assert result["station"] == station and result["metrics"][2] == 8.4
    detail = read(client, f"spots/{sid}/astro-window")
    assert detail["station"] == station and detail["observer_elevation"] == body["elevation"]
    assert detail["terrain"]["dem_elevation"] != station["elevation_m"]
    # 正编号的一次性预览属于自建点，不能借用同编号的公开机位校准值。
    preview = client.post("/api/spots/preview", json={"lng": 115.5, "lat": 39.98, "id": 1,
                                                      "elevation": 253.5, "online": True}).json()
    assert preview["station"] == station
    updated = client.put(f"/api/spots/{sid}", params={"revision": saved["properties"]["revision"]},
                         json={**body, "elevation": 0}).json()
    assert updated["properties"]["station"] == {**station, "elevation_m": 0}


def test_temporary_point_dem_zero_and_no_measurement(client, monkeypatch):
    point = {"id": -2, "lng": 116.395, "lat": 39.901, "elevation": 2999}
    response = client.post("/api/spots/preview", json=point).json()
    dem = response["terrain"]["dem_elevation"]
    assert response["station"] == {"basis": "dem", "elevation_m": dem, "delta_m": None, "needs_check": False}
    assert response["observer_elevation"] == pytest.approx(dem + 1.65)
    monkeypatch.setattr(horizons, "local_horizon", lambda spot: None)
    monkeypatch.setattr(profiles, "ground_at", lambda *args: 0)
    sea = client.post("/api/spots/preview", json=point).json()
    assert sea["station"]["basis"] == "dem" and sea["station"]["elevation_m"] == 0
    assert sea["observer_elevation"] == 1.65
    monkeypatch.setattr(profiles, "ground_at", lambda *args: None)
    missing = client.post("/api/spots/preview", json=point).json()
    assert missing["station"] == {"basis": "unknown", "elevation_m": None, "delta_m": None, "needs_check": True}
