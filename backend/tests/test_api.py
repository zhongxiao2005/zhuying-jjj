"""本机 PostGIS 集成测试。每个用例新建独立 schema，全程禁用外网天气。"""

import os
from datetime import datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from psycopg2 import sql
from psycopg2.extensions import make_dsn, parse_dsn

from app.db import cursor
from app.main import app
from seed import load, seed


PUBLIC_IDS = frozenset(spot["id"] for spot in load("data/spots.json"))


@pytest.fixture
def client(monkeypatch):
    dsn = os.getenv("DATABASE_URL")
    if not dsn:
        pytest.skip("请先启动本机数据库并配置 backend/.env")
    settings = parse_dsn(dsn)
    if (settings.get("host") not in ("127.0.0.1", "localhost", "::1")
            or settings.get("hostaddr") not in (None, "127.0.0.1", "::1")):
        pytest.skip("集成测试仅访问本机数据库")
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    monkeypatch.setattr(httpx, "get", lambda *args, **kwargs: pytest.fail("测试禁止联网取天气"))

    # 保留对 public 中既有 PostGIS 扩展的访问，所有建表和写入都在本次 schema 内。
    schema = "test_zhuying_" + uuid4().hex
    identifier = sql.Identifier(schema)
    with cursor() as cur:
        cur.execute("SELECT public.postgis_lib_version() AS version")
        assert cur.fetchone()["version"]
        cur.execute(sql.SQL("CREATE SCHEMA {}").format(identifier))
    try:
        monkeypatch.setenv("DATABASE_URL", make_dsn(dsn, options=f"-csearch_path={schema},public"))
        with cursor() as cur:
            cur.execute("SELECT current_schema() AS name")
            assert cur.fetchone()["name"] == schema
        summary = seed()
        assert summary["custom"] == 0 and summary["builtin"] == len(PUBLIC_IDS)
        with cursor() as cur:
            cur.execute("""
                SELECT table_name FROM information_schema.tables
                WHERE table_schema = %s
            """, (schema,))
            names = {row["table_name"] for row in cur.fetchall()}
            assert {"camera_spots", "regions", "target_peaks", "dark_sky_zones", "weather_cache"} <= names
        with TestClient(app) as session:
            yield session
    finally:
        with cursor() as cur:
            cur.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(identifier))


def read(client, path, **params):
    response = client.get("/api/" + path, params=params)
    assert response.status_code == 200, response.text
    return response.json()


def test_frontend_cors_allows_only_local_dev_origins():
    with TestClient(app) as session:
        for host in ("127.0.0.1", "localhost", "example.org"):
            origin = f"http://{host}:5173"
            response = session.options("/api/spots", headers={
                "Origin": origin, "Access-Control-Request-Method": "GET",
            })
            if host == "example.org":
                assert response.status_code == 400
                assert "access-control-allow-origin" not in response.headers
            else:
                assert response.status_code == 200
                assert response.headers["access-control-allow-origin"] == origin


def test_geojson_targets_and_zone_intersection(client):
    health = read(client, "health")
    assert health["status"] == "ok" and health["postgis"] and health["spots"] == len(PUBLIC_IDS)
    spots = read(client, "spots")
    assert spots["type"] == "FeatureCollection"
    by_id = {f["id"]: f for f in spots["features"]}
    assert by_id.keys() == PUBLIC_IDS and len(spots["features"]) == health["spots"]
    layer = read(client, "spots/nightlights")
    assert layer["available"] and layer["overlay"]["available"]
    for entry in by_id.values():
        point = entry["properties"]["nightlight"]
        assert point["period"] == layer["period"] and point["radiance"] is not None
    window = read(client, "spots/1/astro-window", date="2026-12-22")
    assert window["nightlight"] == by_id[1]["properties"]["nightlight"]
    assert len(window["terrain"]["angles"]) == 720
    assert window["observer_basis"] == "terrain"
    assert window["observer_elevation"] == pytest.approx(1161.4 + 1.65)
    assert len(window["solar_track"]["points"]) == 49 * 60 * 2
    assert window["solar_track"]["points"][0] / 1000 == pytest.approx(window["hourly"][0]["sun_azimuth"], abs=0.006)
    for day in window["days"]:
        terrain = day["terrain"]
        assert terrain["date"] == day["date"]
        assert terrain["open_sunrise"] <= terrain["first_visible"] < terrain["last_visible"] <= terrain["open_sunset"]
        assert terrain["delta_m"] < -1000
    mountain = by_id[1]
    assert mountain["type"] == "Feature"
    assert mountain["geometry"] == {"type": "Point", "coordinates": [115.5, 39.98, 2303]}
    target = mountain["properties"]["target_peak"]
    assert target["name"] == "东灵山主峰" and target["approximate"]
    assert target["lng"] is target["lat"] is target["elevation"] is None
    assert "reference" not in target  # 东灵山主峰参考点在北京市界外
    assert mountain["properties"]["surface_reference"]["meters"] == 1158.6
    assert by_id[4]["properties"]["target_peak"]["status"] == "待核实"
    assert {k for k, v in by_id.items() if "reference" in (v["properties"]["target_peak"] or {})} == {3, 6, 7, 27, 28}
    assert set(by_id) == {1, 3, 4, 5, 6, 7, 27, 28, 29, *range(32, 53)}
    for sid in range(32, 53):
        props = by_id[sid]["properties"]
        assert props["region"] == "北京" and not props["is_custom"]
        assert props["target_peak"] is None and props["difficulty"] == "未知"
        assert props["station"]["basis"] == "dem"
        assert not (props.get("field_notes") or {}).get("target")

    zones = read(client, "zones")
    assert zones["type"] == "FeatureCollection" and len(zones["features"]) == 3
    for zone in zones["features"]:
        obs = zone["properties"]["observation"]
        assert obs["period"] == "2025-12" and 0 < obs["usable"] <= obs["cells"]
    central = next(zone for zone in zones["features"] if zone["id"] == 1)
    assert central["geometry"]["type"] == "MultiPolygon"
    assert central["geometry"]["coordinates"][0][0]
    park = read(client, "spots/6")["properties"]
    assert park["zones"][0]["name"] == central["properties"]["name"] == "北京市中心高光污染区"
    assert park["zones"][0]["bortle_level"] == 9


def test_region_theme_bortle_and_viewport_filters(client):
    def ids(**filters):
        return [spot["id"] for spot in read(client, "spots", **filters)["features"]]

    assert ids(region="天津") == []
    assert ids(region="河北") == []
    assert ids(region="北京", theme="长城") == [4, 29, 51]
    assert ids(region="北京", theme="长城", max_bortle=4) == [4]
    # 西南边界上的点也应命中 ST_Intersects。
    assert ids(theme="长城", bbox="116.53,40.47,117,41") == [4]
    assert ids(region="天津", theme="长城", bbox="116.53,40.47,117,41") == []
    assert ids(max_bortle=2, theme="星空") == []


def test_geographic_distance_and_radius(client):
    def nearby(km):
        return read(client, "spots/6/nearby", radius_km=km)["features"]

    # 景山万春亭至正阳门广场约 2.69 km，至国贸约 6 km。
    assert 28 not in {p["id"] for p in nearby(2)}
    assert 28 in {p["id"] for p in nearby(3)}
    points = nearby(10)
    distances = {p["id"]: p["properties"]["distance_km"] for p in points}
    assert 6 not in distances and list(distances.values()) == sorted(distances.values())
    assert distances[28] == pytest.approx(2.69, abs=0.05)
    assert distances[7] == pytest.approx(6.08, abs=0.05)


def test_upgrade_keeps_custom_but_hides_non_beijing_rows(client):
    with cursor() as cur:
        cur.execute("""
            INSERT INTO target_peaks (id,name,region,category,elevation,geom)
            VALUES (17,'旧目标','天津','地标',4,ST_SetSRID(ST_MakePoint(117.2,39.1,4),4326))
        """)
        cur.execute("""
            INSERT INTO camera_spots (id,name,region,is_custom,target_peak_id,geom)
            SELECT id,'旧机位',region,personal,17,ST_SetSRID(ST_MakePoint(117.2,39.1,4),4326)
            FROM (VALUES (17,'天津',false), (1005,'天津',true), (1006,'北京',true)) old(id,region,personal)
        """)
        cur.execute("""
            INSERT INTO weather_cache (spot_id,payload)
            VALUES (17,'{}'),(1005,'{}'),(32,'{"lng":117.2,"lat":39.1}'),(1,'{"lng":115.5,"lat":39.98}')
        """)
    assert seed()["builtin"] == 30
    assert read(client, "health")["spots"] == 30
    with cursor() as cur:
        cur.execute("SELECT id FROM camera_spots WHERE id IN (17,1005,1006)")
        assert {r["id"] for r in cur.fetchall()} == {1005, 1006}
        cur.execute("SELECT spot_id FROM weather_cache")
        assert {r["spot_id"] for r in cur.fetchall()} == {1, 1005}
        cur.execute("SELECT target_peak_id FROM camera_spots WHERE id=1005")
        assert cur.fetchone()["target_peak_id"] == 17
    assert not {1005, 1006}.intersection(
        p["id"] for p in read(client, "spots/6/nearby", radius_km=1000)["features"]
    )
    for sid in (17, 1005, 1006):
        assert client.get(f"/api/spots/{sid}").status_code == 404
        assert client.get(f"/api/spots/{sid}/nearby").status_code == 404
        assert client.get(f"/api/spots/compare?ids=1,{sid}").status_code == 404
        assert client.get(f"/api/spots/{sid}/astro-window").status_code == 404
        assert client.delete(f"/api/spots/{sid}?confirm=true&revision=1").status_code == 404
    outside = {"lng":117.2, "lat":39.1}
    for path in ("ground", "spots/preview"):
        assert client.post("/api/" + path, json=outside).status_code == 422
    assert client.post("/api/spots", json=dict(outside, name="天津")).status_code == 422
    trial = {"origin":{"lng":116.4,"lat":39.91},"target":outside}
    assert client.post("/api/spots", json=dict(trial["origin"], name="旧目标", target_peak_id=17)).status_code == 422
    assert client.post("/api/sightline", json=trial).status_code == 422
    assert client.post("/api/target-windows", json=dict(trial,date="2026-12-21")).status_code == 422


def test_custom_id_collision_aborts_import_without_reassigning_plans(client):
    with cursor() as cur:
        cur.execute("UPDATE camera_spots SET is_custom=true, name='历史记录' WHERE id=32")
    with pytest.raises(ValueError, match="32"):
        seed()
    saved = read(client, "spots/32")["properties"]
    assert saved["is_custom"] and saved["name"] == "历史记录"


def test_new_spot_survives_reseeding(client):
    body = {"name": "  测试机位  ", "region": "天津", "lng": 116.395, "lat": 39.901,
            "themes": "水景，古建、日出", "target_peak_id": 6}
    response = client.post("/api/spots", json=body)
    assert response.status_code == 201, response.text
    custom = response.json()
    assert custom["id"] >= 1000
    assert custom["geometry"]["coordinates"] == [116.395, 39.901, 0]
    fields = custom["properties"]
    assert fields["region"] == "北京" and fields["name"] == "测试机位" and fields["is_custom"]
    assert fields["themes"] == ["水景", "古建", "日出"]
    assert fields["difficulty"] == "中等" and fields["bortle_level"] == 5
    assert fields["target_peak"]["name"] == "故宫紫禁城"
    assert "surface_reference" not in fields and "reference" not in fields["target_peak"]
    assert fields["target_peak"]["lng"] is None
    counts = seed()
    assert (counts["builtin"], counts["custom"]) == (len(PUBLIC_IDS), 1)
    saved = read(client, f"spots/{custom['id']}")["properties"]
    assert saved["zones"] and saved["is_custom"] and saved["name"] == fields["name"]
    assert saved["target_peak"] == fields["target_peak"]
    assert read(client, "health")["spots"] == len(PUBLIC_IDS) + 1


def test_reject_invalid_spot_without_writing(client):
    valid = {"name": "测试", "lng": 116.395, "lat": 39.901}
    for invalid in ({"name": " "}, {"name": "a\x00b"}, {"lng": 121.47, "lat": 31.23}, {"lat": 91},
                    {"bortle_level": 10}, {"target_peak_id": 999999}):
        response = client.post("/api/spots", json={**valid, **invalid})
        assert response.status_code == 422 and response.json()["detail"]
    assert read(client, "health")["spots"] == len(PUBLIC_IDS)


def test_invalid_get_and_compare(client):
    for path in ("spots?bbox=115,40,114,41", "spots?bbox=1,2,3", "spots?max_bortle=0",
                 "spots/1/nearby?radius_km=-1", "spots/1/astro-window?date=2026-02-31",
                 "spots/compare?ids=1", "spots/compare?ids=1,01", "spots/compare?ids=1,2,3,4",
                 "spots/compare?ids=1,x"):
        response = client.get("/api/" + path)
        assert response.status_code == 422 and response.json()["detail"], path
    for path in ("spots/999999", "spots/compare?ids=1,999999", "spots/999999/nearby"):
        assert client.get("/api/" + path).status_code == 404


def test_preview_keeps_coordinates_local_and_window_in_range(client):
    point = {"lng": 116.395, "lat": 39.901, "id": -2, "elevation": 84,
             "at": "2026-12-21T07:54:12+08:00", "themes": ["日出"]}
    response = client.post("/api/spots/preview", json=point)
    assert response.status_code == 200
    data = response.json()
    assert data["source"] == "sample" and data["spot_id"] == -2 and data["region"] == "北京"
    assert data["nightlight"]["nights"] > 0
    assert data["terrain"]["quality"] == "coarse"
    assert len(data["terrain"]["angles"]) == 360
    assert data["days"][0]["terrain"]["date"] == "2026-12-21"
    assert data["observer_elevation"] == pytest.approx(data["terrain"]["dem_elevation"] + 1.65)
    assert len(data["solar_track"]["points"]) == 49 * 60 * 2
    assert data["start"] == "2026-12-21T07:54:00+08:00"
    assert data["best_window"]["start"] >= data["start"]
    assert data["weather_meta"]["step_minutes"] == 60 and data["weather_meta"]["fetched_at"] is None
    assert len(data["hourly"]) == 48 and len(data["outlook"]) == 13
    for fields in ({"lng": 121.6}, {"online": "true"}, {"name": "个人信息"}):
        assert client.post("/api/spots/preview", json={**point, **fields}).status_code == 422
    assert read(client, "health")["spots"] == len(PUBLIC_IDS)
    with cursor() as cur:
        cur.execute("SELECT count(*) AS n FROM weather_cache")
        assert cur.fetchone()["n"] == 0


def test_offline_forecast_and_comparison_same_instant(client):
    # 当前时段即使在预报覆盖范围内，也必须遵守离线开关。
    current = read(client, "spots/1/astro-window")
    assert current["source"] == "sample" and current["is_fallback"]
    assert current["hourly"][0]["time"].endswith(":00:00+08:00")
    anchored = read(client, "spots/1/astro-window", at="2026-12-30T15:59:00Z")
    assert anchored["hourly"][0]["time"] == "2026-12-30T23:00:00+08:00"
    assert anchored["outlook"][-1]["time"] == "2027-01-02T11:00:00+08:00"
    assert client.get("/api/spots/1/astro-window?date=2026-12-30&at=2026-12-30T15:59:00Z").status_code == 422
    data = read(client, "spots/1/astro-window", date="2026-12-31")
    assert data["source"] == "sample" and data["is_fallback"]
    assert len(data["hourly"]) == 48 and len(data["outlook"]) == 13
    assert [d["date"] for d in data["days"]] == ["2026-12-31", "2027-01-01", "2027-01-02"]
    assert data["sun"]["sunrise"].startswith("2026-12-31T07")
    assert data["best_window"]["start"] < data["best_window"]["end"]
    start = datetime.fromisoformat("2026-12-31T00:00:00+08:00")
    for i, row in enumerate(data["hourly"] + data["outlook"]):
        assert row["time"] == (start + timedelta(hours=i)).isoformat()
        assert 0 <= row["score"] == row["score_night"] <= 100
        assert row["reason"] and row["rating"]

    comparison = read(client, "spots/compare", ids="29,1,7", at="2026-12-30T16:43:00Z")
    assert comparison["time"] == start.isoformat()
    assert len(comparison["dimensions"]) == 5
    assert [item["id"] for item in comparison["items"]] == [29, 1, 7]
    for item in comparison["items"]:
        assert item["is_fallback"] and item["source"] == "sample"
        assert len(item["metrics"]) == 5 and all(0 <= n <= 100 for n in item["metrics"][:4])
        assert item["metrics"][4] == item["access"]["score"]
        if item["id"] == 1:
            assert item["access"] == {"basis": "unknown", "difficulty": "未知", "score": None}
        else:
            assert item["access"] == {"basis": "archive", "difficulty": "中等", "score": 60}
    assert comparison["items"][1]["metrics"][3] == data["score"]
    assert len(read(client, "spots/compare", ids="7,1")["items"]) == 2
    with cursor() as cur:
        cur.execute("SELECT count(*) AS n FROM weather_cache")
        assert cur.fetchone()["n"] == 0


def test_astro_year_validated_in_beijing(client):
    route = "spots/1/astro-window"
    assert read(client, route, at="1900-12-31T16:00:00Z")["date"] == "1901-01-01"
    assert read(client, route, at="2099-12-31T15:59:00Z")["date"] == "2099-12-31"
    for at in ("1900-12-31T15:59:00Z", "2099-12-31T16:00:00Z", "9999-12-31T23:00:00Z"):
        assert client.get("/api/" + route, params={"at": at}).status_code == 422


def test_geodesic_target_is_local_and_read_only(client):
    start = {"lng":116.4, "lat":39.9}
    target = {"lng":116.5, "lat":39.9}
    def measure(other, **more):
        return client.post("/api/sightline", json={"origin":start, "target":other, **more})
    data = measure(target, target_height_m=32).json()
    assert 8500 < data["distance_m"] < 8580
    assert 89.9 < data["azimuth"] < 90
    assert data["target_height_m"] == 32
    section = data["profile"]
    assert section["target_height_m"] == 32
    assert section["samples"][0]["clearance_m"] == 1.65
    assert section["samples"][-1]["clearance_m"] == 32
    assert section["missing_count"] == 0
    assert measure({"lng":116.4,"lat":40.1}).json()["azimuth"] == 0
    for invalid in (start, {"lat":0,"lng":0}, {"lat":44,"lng":116}, {**target,"name":"测试"}):
        assert measure(invalid).status_code == 422
    assert measure(target, target_height_m=-1).status_code == 422
    assert measure(target, target_height_m=1001).status_code == 422
    assert read(client, "health")["spots"] == len(PUBLIC_IDS)


def test_local_ground(client, monkeypatch):
    from app import profiles
    point = {"lng":116.4, "lat":39.9}
    ground = client.post("/api/ground", json=point).json()
    assert ground["region"] == "北京" and 50 < ground["elevation_m"] < 60
    assert 110 < ground["resolution_m"] < 120
    assert client.post("/api/ground", json={"lng":130,"lat":42}).status_code == 422
    assert client.post("/api/ground", json={**point, "name":"不可上传"}).status_code == 422
    for value in (None, 0, -1):
        monkeypatch.setattr(profiles, "ground_at", lambda lng, lat: value)
        assert client.post("/api/ground", json=point).json()["elevation_m"] == value
