"""复用 test_api 的临时 schema，不对正式机位写入任何记录。"""
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_api import client

from app.db import cursor
from app.routers.custom import router
from app.routers.spots import router as spots

BASE = "/api/spots"
START = {"name": "测试观景台", "lng": 116.395, "lat": 39.901, "elevation": 38, "target_peak_id": 6}


@pytest.fixture
def api(client):
    with cursor() as cur:
        cur.execute("SELECT current_schema() AS schema")
        assert cur.fetchone()["schema"].startswith("test_zhuying_")
    app = FastAPI()
    app.include_router(spots)
    app.include_router(router)
    with TestClient(app) as session:
        yield session


def _revision(sid):
    with cursor() as cur:
        cur.execute("SELECT xmin::text AS revision FROM camera_spots WHERE id = %s", (sid,))
        return cur.fetchone()["revision"]


def _add(api):
    response = api.post(BASE, json=START)
    assert response.status_code == 201
    sid = response.json()["id"]
    with cursor() as cur:
        cur.execute("INSERT INTO weather_cache(spot_id, payload) VALUES (%s, '{}'::jsonb)", (sid,))
    return sid, _revision(sid)


def _cached(sid):
    with cursor() as cur:
        cur.execute("SELECT 1 FROM weather_cache WHERE spot_id = %s", (sid,))
        return bool(cur.fetchone())


def test_builtin_and_unknown_are_protected(api):
    path = BASE + "/1"
    before = api.get(path).json()
    params = {"revision": _revision(1), "confirm": "true"}
    assert api.put(path, params=params, json={**START, "is_custom": True}).status_code == 403
    assert api.delete(path, params=params).status_code == 403
    assert api.get(path).json() == before
    assert api.put(BASE + "/999999", params=params, json=START).status_code == 404
    assert api.delete(BASE + "/999999", params=params).status_code == 404


def test_move_updates_geometry_region_target_and_cache(api):
    sid, revision = _add(api)
    path = f"{BASE}/{sid}"
    update = {**START, "name": "  在天津  ", "region": "北京", "lng": 117.185, "lat": 39.154,
              "elevation": 10, "difficulty": "轻松", "description": "河畔", "target_peak_id": 17,
              "themes": "蓝调、都市", "bortle_level": 8}
    response = api.put(path, params={"revision": revision}, json=update)
    assert response.status_code == 200, response.text
    feature = response.json()
    fields = feature["properties"]
    assert feature["type"] == "Feature" and feature["id"] == sid
    assert feature["geometry"]["coordinates"] == [117.185, 39.154, 10]
    assert fields["is_custom"] and fields["name"] == "在天津" and fields["region"] == "天津"
    assert fields["description"] == "河畔" and fields["difficulty"] == "轻松"
    assert fields["themes"] == ["蓝调", "都市"] and fields["bortle_level"] == 8
    assert fields["target_peak"]["id"] == 17
    assert fields["revision"] == _revision(sid) != revision
    assert api.get(path).json()["properties"]["region"] == "天津"
    assert not _cached(sid)


def test_invalid_edit_rolls_back(api):
    sid, revision = _add(api)
    path = f"{BASE}/{sid}"
    before = api.get(path).json()
    for invalid in ({"name": "  "}, {"lng": 121.47, "lat": 31.23}, {"target_peak_id": 999999},
                    {"bortle_level": 0}, {"difficulty": "失效"}):
        response = api.put(path, params={"revision": revision}, json={**START, **invalid})
        assert response.status_code == 422
    assert api.put(path, json=START).status_code == 422
    assert _revision(sid) == revision
    assert api.get(path).json() == before
    assert _cached(sid)


def test_delete_requires_current_revision_and_literal_confirmation(api):
    sid, revision = _add(api)
    path = f"{BASE}/{sid}"
    response = api.put(path, params={"revision": revision}, json={**START, "name": "新名称"})
    current = response.json()["properties"]["revision"]
    assert _cached(sid)  # 只改名称无需重新联网
    for params in ({"revision": current}, {"confirm": "true"}, {"revision": current, "confirm": "false"},
                   {"revision": current, "confirm": "1"}):
        assert api.delete(path, params=params).status_code == 422
    assert api.delete(path, params={"revision": revision, "confirm": "true"}).status_code == 409
    assert api.get(path).json()["properties"]["name"] == "新名称"
    assert _cached(sid)
    params = {"revision": current, "confirm": "true"}
    deleted = api.delete(path, params=params)
    assert deleted.status_code == 200 and deleted.json() == {"id": sid, "deleted": True}
    assert api.get(path).status_code == 404 and not _cached(sid)
    assert api.delete(path, params=params).status_code == 404


def test_same_revision_cannot_overwrite_concurrent_edits(api):
    sid, revision = _add(api)
    path = f"{BASE}/{sid}"

    def edit(name):
        return api.put(path, params={"revision": revision}, json={**START, "name": name})

    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(edit, ["第一个页面", "第二个页面"]))
    assert sorted(r.status_code for r in replies) == [200, 409]
    saved = next(r for r in replies if r.status_code == 200).json()["properties"]
    assert api.get(path).json()["properties"]["name"] == saved["name"]
    assert saved["revision"] == _revision(sid)
