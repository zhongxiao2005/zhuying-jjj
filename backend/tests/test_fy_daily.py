"""临时目录和模拟心跳下验证每日限次。禁止开启真实浏览器、访问账号或依赖墙钟。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import os
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from app import fy_collector, fy_daily as daily, fy_session
from app.main import app
from app.routers import fy_clouds as fy

URL = "/api/clouds/fy4b"
NOW = int(datetime.fromisoformat("2026-12-23T23:30:00+08:00").timestamp() * 1000)
MIDNIGHT = NOW + 30 * fy.MINUTE


def heartbeat(cache, t, status="ok", checked=0, due=0):
    cache.status, cache.checked, cache.next_check = status, checked, due
    fy_session.report(cache, t)
    online = cache.root / "api.online"
    online.touch()
    os.utime(online, (t / 1000, t / 1000))


@pytest.fixture
def setup(tmp_path, monkeypatch):
    api = fy.FyCache(tmp_path, tmp_path / "isolated")
    clock = Mock(return_value=NOW)
    monkeypatch.setattr(fy, "now_ms", clock)
    monkeypatch.setattr(fy, "_cache", api)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    (tmp_path / fy_session.ENABLED).touch()
    heartbeat(api, NOW)
    return api, clock, TestClient(app)


def confirm(info):
    return dict(day=info["day"], revision=info["revision"], confirm=True)


def test_opening_pages_in_parallel_launches_once_and_manual_update_cannot_replay(setup):
    api, clock, client = setup
    root = api.root
    for _ in range(3):
        assert client.get(URL).json()["daily"]["state"] == "idle"
        daily.sync(root, NOW, 0)
        assert not daily.claim(root, NOW)
    with ThreadPoolExecutor(max_workers=5) as pool:
        attempts = list(pool.map(lambda _: client.post(URL + "/start", json={}), range(10)))
    assert all(r.status_code == 200 for r in attempts)
    assert len({r.json()["daily"]["revision"] for r in attempts}) == 1
    assert attempts[0].json()["daily"]["state"] == "pending"
    daily.sync(root, NOW, 0)
    assert daily.claim(root, NOW)
    assert not daily.claim(root, NOW)
    daily.sync(root, NOW + 1, 0)
    assert not daily.claim(root, NOW + 1)
    heartbeat(api, NOW + 10, checked=NOW)
    daily.sync(root, NOW + 10, NOW - fy.MINUTE)
    clock.return_value += 10
    saved = client.get(URL).json()["daily"]
    assert saved["state"] == "updated" and saved["canRequest"]
    restarted = fy.FyCache(root, api.profile)
    assert restarted.snapshot()["daily"] == saved
    assert client.post(URL + "/start", json={}).json()["daily"] == saved
    daily.sync(root, NOW + 10, 0)
    assert not daily.claim(root, NOW + 10)
    with ThreadPoolExecutor(max_workers=4) as pool:
        responses = list(pool.map(lambda _: client.post(URL + "/refresh", json=confirm(saved)), range(4)))
    assert sorted(r.status_code for r in responses) == [200, 409, 409, 409]
    daily.sync(root, NOW + 10, 0)
    assert daily.claim(root, NOW + 10)
    heartbeat(api, NOW + 20, checked=NOW + 10)
    daily.sync(root, NOW + 20, 0)
    assert client.get(URL).json()["daily"]["state"] == "unchanged"
    assert client.post(URL + "/refresh", json=confirm(saved)).status_code == 409
    assert not daily.claim(root, NOW + 20)


def test_beijing_midnight_requires_a_new_open_and_rejects_yesterdays_confirmation(setup):
    api, clock, client = setup
    root = api.root
    token = confirm(client.get(URL).json()["daily"])
    client.post(URL + "/start", json={})
    daily.sync(root, NOW, 0)
    assert daily.claim(root, NOW)
    heartbeat(api, NOW + 5, checked=NOW)
    daily.sync(root, NOW + 5, 0)
    for t in (MIDNIGHT - 1, MIDNIGHT, MIDNIGHT + 60_000):
        heartbeat(api, t, checked=NOW)
        clock.return_value = t
        daily.sync(root, t, 0)
        assert not daily.claim(root, t)
    current = client.get(URL).json()["daily"]
    assert current["day"] == "2026-12-24" and current["state"] == "idle"
    assert client.post(URL + "/refresh", json=token).status_code == 409
    assert client.post(URL + "/start", json={}).json()["daily"]["state"] == "pending"
    daily.sync(root, t, 0)
    assert daily.claim(root, t)


@pytest.mark.parametrize("change", [{"confirm": False}, {"confirm": "true"}, {"confirm": 1},
                                    {"force": True}, {"day": "2026-12-24"}, {"revision": "old"}])
def test_permission_requires_exact_json_day_revision_and_explicit_true(setup, change):
    api, _, client = setup
    token = confirm(client.get(URL).json()["daily"])
    assert client.post(URL + "/refresh", json=token | change).status_code in (409, 422)
    assert client.post(URL + "/refresh", json={}).status_code == 422
    assert client.post(URL + "/start", json={"force": True}).status_code == 422
    for path, body in (("/start", {}), ("/refresh", token)):
        assert client.post(URL + path, json=body, headers={"Origin": "https://example.org"}).status_code == 403
        assert client.post(URL + path, content=b"{}").status_code in (415, 422)
    daily.sync(api.root, NOW, 0)
    assert not daily.claim(api.root, NOW)


@pytest.mark.parametrize("failure", ["error", "login", "no_reply", "offline"])
def test_failed_attempt_cannot_be_rescheduled_by_reload_or_recovery(setup, monkeypatch, failure):
    api, _, client = setup
    root = api.root
    client.post(URL + "/start", json={})
    daily.sync(root, NOW, 0)
    if failure != "no_reply":
        assert daily.claim(root, NOW)
    if failure == "offline":
        monkeypatch.setenv("WEATHER_OFFLINE", "1")
    if failure in ("login", "error"):
        heartbeat(api, NOW + 1, failure, checked=NOW)
    daily.sync(root, NOW + 91_000, 0)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    heartbeat(api, NOW + 91_001)
    assert daily.view(root, NOW + 91_001, 0)["state"] == ("login" if failure == "login" else "error")
    daily.request(root, NOW + 91_001, 0)
    daily.sync(root, NOW + 91_002, 0)
    assert not daily.claim(root, NOW + 91_002)


def test_legacy_worker_today_is_preserved_and_only_gets_one_pulse_after_confirmation(setup):
    api, clock, client = setup
    root = api.root
    due = NOW + 10_000
    heartbeat(api, NOW, checked=NOW - 1000, due=due)
    saved = client.post(URL + "/start", json={}).json()["daily"]
    assert saved["requested"] == NOW - 1000 and saved["nextEligible"] == due
    daily.sync(root, NOW, 0)
    assert not (root / "api.active").exists()
    response = client.post(URL + "/refresh", json=confirm(saved))
    assert response.json()["daily"]["state"] == "pending"
    daily.sync(root, due - 1, 0)
    assert not (root / "api.active").exists()
    daily.sync(root, due, 0)
    assert (root / "api.active").exists()
    heartbeat(api, due + 1, "updating", checked=due)
    daily.sync(root, due + 1, 0)
    heartbeat(api, due + 2, checked=due, due=due + 300_000)
    daily.sync(root, due + 2, NOW - 10_000)
    assert not (root / "api.active").exists()
    clock.return_value = due + 300_001
    heartbeat(api, clock(), checked=due)
    assert client.post(URL + "/start", json={}).json()["daily"]["state"] == "updated"
    daily.sync(root, clock(), 0)
    assert not (root / "api.active").exists()


def test_disabled_session_expired_permit_and_corrupt_record_never_download(setup):
    api, _, client = setup
    root = api.root
    flag = root / fy_session.ENABLED
    flag.unlink()
    info = client.post(URL + "/start", json={}).json()["daily"]
    assert info["state"] == "idle" and not info["canRequest"]
    assert client.post(URL + "/refresh", json=confirm(info)).status_code == 409
    flag.touch()
    (root / "daily.json").write_bytes(b"{")
    assert client.post(URL + "/start", json={}).json()["daily"]["state"] == "error"
    daily.sync(root, NOW, 0)
    assert not daily.claim(root, NOW)
    token = confirm(client.get(URL).json()["daily"])
    client.post(URL + "/refresh", json=token)
    daily.sync(root, NOW, 0)
    (root / "api.online").unlink()
    assert not daily.claim(root, NOW)
    heartbeat(api, NOW + 61_000)
    assert not daily.claim(root, NOW + 61_000)


def test_heartbeat_sampled_before_request_waits_for_the_next_tick(setup):
    api, _, client = setup
    root = api.root
    client.post(URL + "/start", json={})
    # API 线程先采样时间，等待锁期间另一个请求刚好写入任务。
    daily.sync(root, NOW - 1, 0)
    assert client.get(URL).json()["daily"]["state"] == "pending"
    assert not daily.claim(root, NOW)
    daily.sync(root, NOW + 1, 0)
    assert daily.claim(root, NOW + 1)
    assert not daily.claim(root, NOW + 1)


def test_catalog_and_manual_availability_share_the_current_session_heartbeat(setup):
    api, _, client = setup
    # API 目录每 5 秒刷新一次。期间采集器发现登录失效时界面应立即给出同一状态。
    worker = fy.FyCache(api.root, api.profile)
    heartbeat(worker, NOW, status="login", checked=NOW)
    assert api.status == "ok"
    catalog = client.get(URL).json()
    assert catalog["status"] == "login" and catalog["checked"] == NOW
    assert not catalog["daily"]["canRequest"]
    api.status = "login"
    heartbeat(worker, NOW)
    catalog = client.get(URL).json()
    assert catalog["status"] == "ok" and catalog["daily"]["canRequest"]


def test_disable_cancels_pending_request_even_if_api_was_down_when_reauthenticated(setup, monkeypatch):
    api, _, client = setup
    root = api.root
    monkeypatch.setattr(fy_collector, "now_ms", lambda: NOW)
    heartbeat(api, NOW, due=NOW + 5000)
    client.post(URL + "/start", json={})
    daily.sync(root, NOW, 0)
    assert client.get(URL).json()["daily"]["state"] == "pending"
    fy_collector.disable(root)
    (root / "session.stop").unlink()
    (root / fy_session.ENABLED).touch()
    heartbeat(api, NOW + 5001)
    daily.request(root, NOW + 5001, 0)
    daily.sync(root, NOW + 5001, 0)
    assert not daily.claim(root, NOW + 5001)
    assert daily.view(root, NOW + 5001, 0)["canRequest"]


@pytest.mark.parametrize("status", ["updating", "stopped"])
def test_legacy_worker_started_then_closed_cannot_leave_a_replayable_permit(setup, status):
    api, _, client = setup
    root = api.root
    client.post(URL + "/start", json={})
    daily.sync(root, NOW, 0)
    assert (root / "api.active").is_file()
    # 旧进程取走授权只看文件时间，不主动删除授权。恢复进程不得再次发起相同下载。
    heartbeat(api, NOW + 1000, status, checked=NOW + 5)
    daily.sync(root, NOW + 1000, 0)
    heartbeat(api, NOW + 2000)
    assert not daily.claim(root, NOW + 2000)
