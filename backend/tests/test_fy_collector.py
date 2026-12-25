"""仅使用临时目录和模拟会话。验证采集器的授权、心跳、独占和退出边界。"""
import asyncio
from contextlib import asynccontextmanager
import json
from unittest.mock import Mock

import pytest

from app import fy_collector as worker, fy_session as state
from app.routers.fy_clouds import FyCache, now_ms


@pytest.fixture
def cache(tmp_path, monkeypatch):
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    return FyCache(tmp_path, tmp_path / "isolated")


def test_unattended_restart_requires_opt_in_and_only_starts_hidden(cache, monkeypatch):
    root, now = cache.root, now_ms()
    start = Mock()
    monkeypatch.setattr(state, "launch", start)
    (root / "enabled").touch()  # 旧标志不能启用本版
    state.backend_tick(root, now, 0)
    assert worker.run(False, cache) == 1
    start.assert_not_called()
    (root / state.ENABLED).touch()
    cache.status = "ok"
    state.report(cache, now)
    assert state.backend_tick(root, now, 0) == 0
    later = now + state.EXPIRE
    with state.exclusive(root) as acquired:
        assert acquired
        assert worker.run(True, cache) == 2
        state.backend_tick(root, later, 0)
        start.assert_not_called()
    due = state.backend_tick(root, later, 0)
    assert due > later
    state.backend_tick(root, later + 1, due)
    start.assert_called_once_with(interactive=False)
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert worker.run(True, cache) == 1
    state.backend_tick(root, due, 0)
    assert not state.online(root, now_ms()) and state.status(root, now)[0] == "offline"
    assert start.call_count == 1


def test_shutdown_legacy_worker_preserves_opt_in_without_granting_download(cache, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from time import sleep

    root = cache.root
    flag = root / state.ENABLED
    flag.touch()
    (root / "api.online").touch()
    cache.status = "ok"
    state.report(cache, now_ms())
    with ThreadPoolExecutor() as pool:
        with state.exclusive(root) as owned:
            assert owned
            job = pool.submit(worker.shutdown, root)
            for _ in range(50):
                if (root / "session.stop").is_file():
                    break
                sleep(.05)
            assert (root / "session.stop").is_file()
            assert not job.done()
            flag.unlink()  # 旧版收到信号时清除开关
            cache.status = "manual"
            state.report(cache, now_ms())
        assert job.result(timeout=4)
    assert flag.exists() and not (root / "session.stop").exists()
    assert not state.online(root, now_ms())
    start = Mock()
    monkeypatch.setattr(state, "launch", start)
    state.backend_tick(root, now_ms(), 0)
    start.assert_called_once_with(interactive=False)
    assert not (root / "api.active").exists()


def test_shutdown_timeout_and_manual_disable_remain_distinct(cache, monkeypatch):
    root = cache.root
    flag = root / state.ENABLED
    assert worker.shutdown(root)
    assert not flag.exists()
    flag.touch()
    with state.exclusive(root) as owned:
        assert owned
        assert not worker.shutdown(root, timeout=0)
        flag.unlink()
    start = Mock()
    monkeypatch.setattr(state, "launch", start)
    state.backend_tick(root, now_ms(), 0)
    assert flag.exists() and not (root / "session.stop").exists()
    assert start.call_count == 1
    worker.disable(root)
    assert worker.shutdown(root)
    state.backend_tick(root, now_ms(), 0)
    assert not flag.exists() and (root / "session.stop").exists()
    assert start.call_count == 1


def test_same_browser_survives_api_restart_and_ends_on_login_required(cache, monkeypatch):
    root = cache.root
    sessions, calls = [], []
    flag = root / state.ENABLED
    state.backend_tick(root, now_ms(), 0)
    start = Mock()
    monkeypatch.setattr(state, "launch", start)

    @asynccontextmanager
    async def browser(profile, *, interactive):
        assert state.status(root, now_ms())[0] == "authorizing"
        assert not flag.exists()
        sessions.append((profile, interactive))
        try:
            yield object(), lambda: True
        finally:
            sessions.append("closed")

    async def update(now, fetch):
        assert flag.is_file()
        calls.append(fetch)
        cache.checked = now
        if len(calls) == 1:
            cache.status = "ok"
            state.report(cache, now)
            worker.fy_daily.sync(root, now, 0)
            (root / "api.online").unlink()  # API 中断
        else:
            cache.status = "login"

    waits = []
    async def wait(_):
        waits.append(len(calls))
        if len(waits) == 1:
            assert not calls  # 仅登录和心跳不会下载
            worker.fy_daily.request(root, now_ms(), 0)
            worker.fy_daily.sync(root, now_ms(), 0)
        if len(waits) == 3:
            assert len(calls) == 1  # API 退出不再下载，保留同一上下文
            state.backend_tick(root, now_ms(), 0)
            worker.fy_daily.request(root, now_ms(), 0)
            worker.fy_daily.sync(root, now_ms(), 0)
        if len(waits) == 4:
            assert len(calls) == 1
            daily = worker.fy_daily.view(root, now_ms(), 0)
            worker.fy_daily.request(root, now_ms(), 0, (daily["day"], daily["revision"]))
            worker.fy_daily.sync(root, now_ms(), 0)
        if len(waits) > 5:
            raise RuntimeError("unexpected polling")

    monkeypatch.setattr(worker.fy_portal, "session", browser)
    monkeypatch.setattr(cache, "tick", update)
    monkeypatch.setattr(asyncio, "sleep", wait)
    assert worker.run(True, cache) == 0
    assert sessions == [(cache.profile, True), "closed"]
    assert len(calls) == 2 and calls[0] is calls[1]
    assert not flag.exists()
    assert state.status(root, now_ms())[0] == "login"
    state.backend_tick(root, now_ms() + state.EXPIRE, 0)
    start.assert_not_called()


def test_disable_survives_pending_login_and_keeps_cached_data(cache, monkeypatch):
    root = cache.root
    (root / "retained.json").touch()
    (root / state.ENABLED).touch()
    (root / "enabled").touch()
    launch = Mock()
    monkeypatch.setattr(worker.fy_portal, "session", launch)
    worker.disable(root)
    for interactive in (True, False):
        assert worker.run(interactive, cache) == 1
    assert state.status(root, now_ms())[0] == "manual"
    assert (root / "retained.json").is_file()
    assert not (root / "enabled").exists() and not (root / state.ENABLED).exists()
    launch.assert_not_called()


def test_recovered_worker_ignores_old_permit_before_api_sees_last_heartbeat(cache, monkeypatch):
    root = cache.root
    (root / state.ENABLED).touch()
    cache.status = "ok"
    state.report(cache, now_ms())
    launch = Mock()
    monkeypatch.setattr(state, "launch", launch)
    state.backend_tick(root, now_ms(), 0)
    worker.fy_daily.request(root, now_ms(), 0)
    worker.fy_daily.sync(root, now_ms(), 0)
    assert (root / "api.active").is_file()
    fetch = Mock()

    @asynccontextmanager
    async def browser(profile, *, interactive):
        assert not interactive
        yield fetch, iter([True, False]).__next__

    async def wait(_):
        pass

    monkeypatch.setattr(worker.fy_portal, "session", browser)
    monkeypatch.setattr(asyncio, "sleep", wait)
    assert worker.run(False, cache) == 0
    assert not (root / "api.active").exists()
    fetch.assert_not_called()
    launch.assert_not_called()


def test_closed_browser_and_reboot_try_hidden_once_then_require_user(cache, monkeypatch):
    root = cache.root
    sessions = []
    state.backend_tick(root, now_ms(), 0)

    @asynccontextmanager
    async def browser(profile, *, interactive):
        sessions.append(interactive)
        if not interactive:
            raise worker.fy_portal.LoginRequired("private error")
        yield object(), lambda: False

    monkeypatch.setattr(worker.fy_portal, "session", browser)
    assert worker.run(True, cache) == 0
    assert state.status(root, now_ms())[0] == "stopped"
    assert worker.run(False, cache) == 0
    assert state.status(root, now_ms())[0] == "login"
    assert worker.run(False, cache) == 1
    assert sessions == [True, False]
    assert "private" not in (root / "session.json").read_text()


@pytest.mark.parametrize("bad", [[], {}, {"status": "private"}, {"status": [], "heartbeat": 0,
                        "checked": 0, "nextCheck": 0}])
def test_untrusted_state_stays_local(cache, bad):
    (cache.root / "session.json").write_text(json.dumps(bad))
    assert state.status(cache.root, now_ms()) == ("manual", 0, 0)
