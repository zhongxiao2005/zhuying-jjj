"""系统控制窗口的本机 HTTP 合约。隔离数据库、外部服务、账号以及全部采集进程。"""
from contextlib import nullcontext
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock, call

from fastapi.testclient import TestClient
import httpx
import psycopg2
import pytest
from starlette.datastructures import State

import seed
from app import fy_session
from app.main import app
from app.routers import control, fy_clouds

URL = "/api/control/sources"
INSTANCE = "a" * 32
HEADER = "X-Zhuying-Instance"
NOW = int(datetime.fromisoformat("2026-12-24T11:35:00+08:00").timestamp() * 1000)
LOCAL_DB = "postgresql://postgres@127.0.0.1:5432/zhuying"


@pytest.fixture
def api(tmp_path, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail("控制窗口测试禁止联网、打开真实数据库或启动风云浏览器")

    monkeypatch.setattr(psycopg2, "connect", unexpected)
    monkeypatch.setattr(httpx, "get", unexpected)
    monkeypatch.setattr(fy_session, "launch", unexpected)
    monkeypatch.setattr(app, "state", State({"control_instance": INSTANCE}))
    monkeypatch.setenv("DATABASE_URL", LOCAL_DB)
    for name in ("PGHOSTADDR", "PGSERVICE", "PGOPTIONS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)

    events = Mock()
    caches = {}
    for name in ("satellite", "forecast", "profiles"):
        cache = Mock()
        cache.control.return_value = dict(offline=False, refreshing=False, issue=False,
                                          ready=18, expected=18, latest=NOW)
        events.attach_mock(cache.control, name)
        caches[name] = cache
    monkeypatch.setattr(control.clouds, "_caches", {k: caches[k] for k in ("satellite", "forecast")})
    monkeypatch.setattr(control.cloud_profiles, "_cache", caches["profiles"])

    # 使用临时的真实每日授权文件，便于验证确认后同一版本不能第二次领取。
    fy = fy_clouds.FyCache(tmp_path, tmp_path / "empty-profile")
    fy.status, fy.checked, fy.next_check = "ok", 0, 0
    (tmp_path / fy_session.ENABLED).touch()
    fy_session.report(fy, NOW)
    monkeypatch.setattr(fy_clouds, "_cache", fy)
    monkeypatch.setattr(fy_clouds, "now_ms", lambda: NOW)

    db = Mock()
    db.fetchone.return_value = {"total": 29, "recent": 12}
    db.fetchall.return_value = [{"id": 1, "is_custom": False, "lng": 115.5, "lat": 39.98}]
    cursor = Mock(return_value=nullcontext(db))
    monkeypatch.setattr(control, "cursor", cursor)
    events.library.return_value = {"builtin": 29, "targets": 26}
    events.weather.return_value = dict(offline=False, issue=False, ready=1, expected=1, latest=NOW)
    monkeypatch.setattr(seed, "seed", events.library)
    monkeypatch.setattr(control.weather, "refresh_public", events.weather)

    # 不进入 lifespan，避免启动后台定时任务。使用 ASGI 传输模拟本机控制器。
    client = TestClient(app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 53000),
                        headers={HEADER: INSTANCE})
    try:
        yield SimpleNamespace(client=client, events=events, caches=caches, cursor=cursor, db=db,
                              record=tmp_path / "daily.json")
    finally:
        client.close()


def submit(api, sources, **extra):
    response = api.client.post(URL, json={"sources": sources, **extra})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    rows = response.json()["rows"]
    assert set(rows) == set(sources)
    return rows


@pytest.mark.parametrize("case", ["missing", "wrong", "unmanaged", "remote", "browser"])
def test_rejects_requests_outside_active_local_controller(api, case):
    client = api.client
    if case == "unmanaged":
        app.state.control_instance = None
    elif case == "remote":
        client = TestClient(app, client=("192.0.2.10", 53000), headers={HEADER: INSTANCE})
    elif case == "missing":
        del client.headers[HEADER]
    elif case == "wrong":
        client.headers[HEADER] = "b" * 32
    else:
        client.headers["Origin"] = "http://127.0.0.1:5173"
    try:
        assert client.get(URL).status_code == 403
        assert client.post(URL, json={"sources": ["satellite", "library"]}).status_code == 403
    finally:
        if client is not api.client:
            client.close()
    assert not api.events.mock_calls
    api.cursor.assert_not_called()


def test_status_only_reads_cache_and_database(api):
    api.caches["forecast"].control.return_value.update(ready=15, refreshing=True)
    api.caches["profiles"].control.return_value.update(ready=12, issue=True)
    response = api.client.get(URL)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    rows = response.json()["rows"]
    assert set(rows) == {"satellite", "forecast", "profiles", "fy4b", "library", "weather"}
    assert "12-24 11:35" in rows["satellite"]["label"]
    assert not rows["forecast"]["enabled"] and rows["forecast"]["tone"] == "busy"
    assert rows["profiles"]["tone"] == "warn"
    assert rows["fy4b"]["enabled"] and rows["fy4b"]["day"] == "2026-12-24"
    assert "12/29" in rows["weather"]["label"]
    assert "29" in rows["library"]["label"]
    assert api.events.mock_calls == [call.satellite(False), call.forecast(False), call.profiles(False)]
    assert not api.record.exists()
    assert "NOT s.is_custom" in api.db.execute.call_args.args[0]
    assert URL not in api.client.get("/openapi.json").json()["paths"]


def test_database_outage_does_not_hide_cloud_status(api):
    api.cursor.side_effect = RuntimeError("sensitive database error")
    response = api.client.get(URL)
    assert response.status_code == 200 and "sensitive" not in response.text
    rows = response.json()["rows"]
    assert not rows["library"]["enabled"] and not rows["weather"]["enabled"]
    assert rows["satellite"]["enabled"] and rows["fy4b"]["enabled"]


def test_failed_source_does_not_hide_the_rest(api):
    api.caches["satellite"].control.side_effect = ValueError("private details")
    response = api.client.get(URL)
    assert response.status_code == 200 and "private details" not in response.text
    rows = response.json()["rows"]
    assert not rows["satellite"]["enabled"] and rows["forecast"]["enabled"]


def test_forecast_cooldown_does_not_block_profiles(api):
    api.caches["forecast"].control.return_value.update(retry_after=6)
    rows = submit(api, ["profiles", "forecast"])
    assert "6 秒" in rows["forecast"]["label"]
    assert api.events.mock_calls == [call.forecast(True), call.profiles(True)]


@pytest.mark.parametrize("key", ["PGHOSTADDR", "PGSERVICE", "PGOPTIONS"])
def test_no_database_override(api, monkeypatch, key):
    monkeypatch.setenv(key, "untrusted")
    assert submit(api, ["library"])["library"]["tone"] == "warn"
    api.events.library.assert_not_called()


@pytest.mark.parametrize("source", ["satellite", "forecast"])
def test_single_cloud_source_does_not_start_other_sources(api, source):
    assert submit(api, [source])[source]["tone"] == "ok"
    assert api.events.mock_calls == [getattr(call, source)(True)]
    assert not api.record.exists()
    api.cursor.assert_not_called()


def test_profile_dependency_and_independent_failures(api):
    api.caches["forecast"].control.side_effect = RuntimeError("sensitive cache error")
    rows = submit(api, ["profiles", "weather", "forecast", "satellite"])
    assert rows["forecast"]["tone"] == rows["profiles"]["tone"] == "warn"
    assert "sensitive" not in str(rows)
    assert rows["satellite"]["tone"] == rows["weather"]["tone"] == "ok"
    assert api.events.mock_calls == [call.satellite(True), call.forecast(True),
                                     call.weather(api.db.fetchall.return_value)]
    assert "WHERE NOT s.is_custom" in api.db.execute.call_args.args[0]
    assert "ST_Covers" in api.db.execute.call_args.args[0]
    api.caches["forecast"].control.side_effect = None
    api.events.reset_mock()
    rows = submit(api, ["profiles", "forecast"])
    assert api.events.mock_calls == [call.forecast(True), call.profiles(True)]
    assert rows["profiles"]["tone"] == "ok"


@pytest.mark.parametrize("body", [
    {"sources": []}, {"sources": ["unknown"]}, {"sources": ["forecast", "forecast"]},
    {"sources": ["profiles"]}, {"sources": ["library"], "path": "other.json"},
    {"sources": ["fy4b"]}, {"sources": ["fy4b"], "fy": {"day": "2026-12-24", "revision": "idle"}},
    *[{"sources": ["fy4b"], "fy": {"day": "2026-12-24", "revision": "idle", "confirm": value}}
      for value in (False, "true", 1)],
    {"sources": ["weather"], "fy": {"day": "2026-12-24", "revision": "idle", "confirm": True}},
])
def test_invalid_selection_never_starts_any_task(api, body):
    assert api.client.post(URL, json=body).status_code == 422
    assert not api.record.exists() and not api.events.mock_calls
    api.cursor.assert_not_called()


def test_fy4b_confirmation_is_single_use_and_does_not_block_other_sources(api):
    info = api.client.get(URL).json()["rows"]["fy4b"]
    token = {"day": info["day"], "revision": info["revision"], "confirm": True}
    stale = submit(api, ["fy4b"], fy=token | {"day": "2026-12-23"})
    assert stale["fy4b"]["tone"] == "warn" and not api.record.exists()
    updated = submit(api, ["fy4b"], fy=token)["fy4b"]
    assert updated["tone"] == "busy" and not updated["enabled"]
    version = api.record.read_bytes()
    replay = submit(api, ["fy4b", "library"], fy=token)
    assert replay["fy4b"]["tone"] == "warn" and replay["library"]["tone"] == "ok"
    assert api.record.read_bytes() == version
    api.events.library.assert_called_once_with()


@pytest.mark.parametrize("dsn", [
    "", "invalid", LOCAL_DB.replace("127.0.0.1", "192.0.2.1"), LOCAL_DB.replace("5432", "5434"),
    LOCAL_DB.replace("zhuying", "other"), LOCAL_DB + "?hostaddr=192.0.2.1",
    LOCAL_DB + "?service=other",
])
def test_library_sync_rejects_unrecognized_database(api, monkeypatch, dsn):
    monkeypatch.setenv("DATABASE_URL", dsn)
    assert submit(api, ["library"])["library"]["tone"] == "warn"
    assert not api.events.mock_calls
    api.cursor.assert_not_called()


@pytest.mark.parametrize("port", ["5432", "5433"])
def test_library_sync_precedes_weather_and_reports_partial_refresh(api, monkeypatch, port):
    monkeypatch.setenv("DATABASE_URL", LOCAL_DB.replace("5432", port))
    api.events.weather.return_value.update(issue=True, ready=0)
    rows = submit(api, ["weather", "library"])
    assert api.events.mock_calls == [call.library(), call.weather(api.db.fetchall.return_value)]
    assert rows["library"]["tone"] == "ok" and "26" in rows["library"]["label"]
    assert rows["weather"]["tone"] == "warn" and "0/1" in rows["weather"]["label"]


def test_concurrent_batch_is_rejected_before_work(api):
    with control._update_lock:
        assert api.client.post(URL, json={"sources": ["library"]}).status_code == 409
    assert not api.events.mock_calls
    assert submit(api, ["library"])["library"]["tone"] == "ok"
