"""离线验证区域云图的本地恢复、异步调度与 HTTP 缓存契约。"""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Thread
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from app.main import app
from app.routers import clouds


HOUR = 3_600_000
RUN = 1_797_962_400_000  # 2026-12-22 18 UTC
LEFT = RUN + 6 * HOUR
OBS = LEFT + HOUR
NOW = OBS + 20 * 60_000


def satellite(t=OBS):
    return {"t": t, "bounds": [112.046875, 35.046875, 120.953125, 43.953125],
            "width": 96, "height": 96, "ir": [13, 159] * (96*96//2)}


def forecast(t=LEFT, run=RUN):
    return {"run": run, "t": t, "bounds": [112, 34.9375, 121, 44.0625],
            "width": 73, "height": 74,
            **{layer: [i] * (73*74) for i, layer in enumerate(("total", "low", "mid", "high"))}}


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    now = Mock(return_value=NOW)
    monkeypatch.setattr(clouds, "_now", now)
    # 任一 API 用例都不得接触真实云图服务或开发机上的预热数据。
    monkeypatch.setattr(clouds, "_caches", {})
    return now


@pytest.fixture
def queue(clock, monkeypatch):
    # 让测试按需推进后台工作，不依赖调度延迟或 sleep。
    jobs = []

    def worker(target, args, **kwargs):
        return Mock(start=lambda: jobs.append(lambda: target(*args)))

    monkeypatch.setattr(clouds, "Thread", worker)
    return jobs


@pytest.mark.parametrize("name,t,run,frame", [
    ("satellite", OBS, 0, satellite()),
    ("forecast", LEFT, RUN, forecast()),
])
def test_restore_and_reuse_valid_frames_when_source_is_down(name, t, run, frame, tmp_path, queue):
    plan = Mock(side_effect=TimeoutError("unreachable"))
    load = Mock()
    cache = clouds.CloudCache(name, plan, load, tmp_path)
    cache._save((run, t), frame)
    cached = tmp_path / f"{name}-{run}-{t}.json"
    assert json.loads(cached.read_text(encoding="utf-8")) == frame
    assert not list(tmp_path.glob("*.tmp"))
    invalid = tmp_path / f"{name}-{run}-{t + (3 if run else -1)*HOUR}.json"
    invalid.write_text("{bad json", encoding="utf-8")
    expired = tmp_path / f"{name}-{run}-{t - 24*HOUR}.json"
    expired.write_bytes(b"{}")
    unrelated = tmp_path / "keep.json"
    unrelated.write_bytes(b"{}")
    first = cache.snapshot()
    assert first["refreshing"] and not first["frames"]
    queue.pop()()
    restored = cache.snapshot(revision=first["revision"])
    assert restored["frames"] == [frame] and restored["issue"]
    assert not restored["refreshing"] and not expired.exists()
    assert cached.exists() and unrelated.exists()
    assert "frames" not in cache.snapshot(revision=restored["revision"])
    load.assert_not_called()


def test_offline_flag_never_calls_the_network(monkeypatch, tmp_path, queue):
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    cache = clouds.CloudCache("satellite", Mock(), Mock(), tmp_path)
    cache._save((0, OBS), satellite())
    cache.snapshot()
    while queue:
        queue.pop()()
    status = cache.snapshot(retry=True)
    assert status["offline"] is True and status["frames"] == [satellite()]
    cache.plan.assert_not_called()
    cache.load.assert_not_called()


def test_newest_observations_first_then_only_new_frames(clock, tmp_path, queue):
    plan = [{"t": OBS - i * HOUR} for i in (2, 0, 1)]
    load = Mock(side_effect=lambda item: satellite(item["t"]))
    cache = clouds.CloudCache("satellite", lambda now: plan, load, tmp_path)
    cache._save((0, OBS - HOUR), satellite(OBS - HOUR))
    cache.snapshot()
    queue.pop()()
    assert [call.args[0]["t"] for call in load.call_args_list] == [OBS, OBS - 2 * HOUR]
    saved = cache.snapshot()
    assert saved["ready"] == saved["expected"] == 3 and not saved["issue"]
    assert "frames" not in cache.snapshot(revision=saved["revision"], retry=True)
    assert not queue
    clock.return_value += HOUR
    plan.append({"t": OBS + HOUR})
    cache.snapshot()
    queue.pop()()
    update = cache.snapshot(revision=saved["revision"])
    assert load.call_count == 3
    assert update["revision"] != saved["revision"] and update["ready"] == 4
    assert [f["t"] for f in update["frames"]] == sorted(item["t"] for item in plan)


def test_busy_worker_retains_single_flight_and_reorders_for_new_target(clock, monkeypatch, tmp_path):
    started, proceed = Event(), Event()
    workers, fetched = [], []

    def worker(**kwargs):
        workers.append(Thread(**kwargs))
        return workers[-1]

    def load(item):
        fetched.append(item["t"])
        if len(fetched) == 1:
            started.set()
            assert proceed.wait(5)
        return forecast(**item)

    monkeypatch.setattr(clouds, "Thread", worker)
    plan = [{"run": RUN, "t": LEFT + i * 3 * HOUR} for i in range(8)]
    cache = clouds.CloudCache("forecast", lambda now: plan, load, tmp_path)
    try:
        cache.snapshot(at=LEFT + 4 * HOUR)
        assert started.wait(5)
        target = LEFT + 16 * HOUR
        with ThreadPoolExecutor(6) as pool:
            readers = list(pool.map(lambda _: cache.snapshot(at=target, retry=True), range(18)))
        assert all(r["refreshing"] and r["ready"] == 0 for r in readers)
        assert len(workers) == 1
    finally:
        proceed.set()
        for thread in workers:
            thread.join(5)
            assert not thread.is_alive()
    assert fetched[:3] == [LEFT + h*HOUR for h in (3, 15, 18)]
    assert len(set(fetched)) == len(fetched) == cache.snapshot()["ready"] == 8


def test_consecutive_bad_frames_stop_refresh_and_manual_retry_is_limited(clock, tmp_path, queue):
    plan = [{"t": OBS - i * HOUR} for i in range(5)]
    load = Mock(return_value={"t": OBS, "ir": []})
    cache = clouds.CloudCache("satellite", lambda now: plan, load, tmp_path)
    cache.snapshot()
    queue.pop()()
    assert load.call_count == 3 and not list(tmp_path.iterdir())
    err = cache.snapshot(retry=True)
    assert not queue and err["issue"] and not err["frames"]
    assert err["retry_after"] == 10 and err["issue_reason"] == "部分时次获取失败"
    clock.return_value += 9_999
    assert cache.snapshot(retry=True)["retry_after"] == 1 and not queue
    clock.return_value += 1
    load.side_effect = lambda item: satellite(item["t"])
    assert cache.snapshot(retry=True)["refreshing"]
    queue.pop()()
    status = cache.snapshot()
    assert status["ready"] == len(plan) and not status["issue"]
    assert status["retry_after"] == 0 and status["issue_reason"] is None


def test_directory_outage_rolls_window_then_only_downloads_missing_end(clock, tmp_path, queue):
    times = [LEFT + 3*HOUR*i for i in range(19)]
    items = [{"run": RUN, "t": t} for t in times]
    plan = Mock(side_effect=[items[:-1], ConnectionError(),items[1:]])
    load = Mock(side_effect=lambda item: forecast(**item))
    cache = clouds.CloudCache("forecast", plan, load, tmp_path)
    cache.snapshot()
    queue.pop()()
    assert cache.snapshot()["ready"] == 18
    load.reset_mock()
    clock.return_value += 3*HOUR
    cache.snapshot()
    queue.pop()()
    status = cache.snapshot()
    assert status["issue_reason"] == "天气源暂时无法连接"
    assert status["ready"] == 17 and status["expected"] == 18
    assert (RUN,times[-1]) in cache.keys and (RUN,times[0]) not in cache.keys
    clock.return_value += 10_000
    for _ in range(3):
        assert cache.snapshot(retry=True)["refreshing"]
    assert len(queue) == 1
    queue.pop()()
    after = cache.snapshot()
    assert not after["issue"] and after["ready"] == 18 and after["retry_after"] == 0
    load.assert_called_once_with(items[-1])


def test_transient_timeout_does_not_mark_a_recovered_frame_as_failed(tmp_path, queue):
    load = Mock(side_effect=[TimeoutError(), forecast()])
    cache = clouds.CloudCache("forecast", lambda now: [{"run": RUN, "t": LEFT}], load, tmp_path)
    cache.snapshot()
    queue.pop()()
    status = cache.snapshot()
    assert load.call_count == 2 and status["ready"] == 1 and not status["issue"]
    assert status["frames"] == [forecast()]


def test_outdated_frame_is_removed_even_if_still_offline(monkeypatch, clock, tmp_path, queue):
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    cache = clouds.CloudCache("satellite", Mock(), Mock(), tmp_path)
    cache._save((0, OBS), satellite())
    cache.snapshot()
    queue.pop()()
    previous = cache.snapshot()
    assert previous["frames"] == [satellite()]
    clock.return_value = OBS + 24 * HOUR
    cache.snapshot(revision=previous["revision"])
    queue.pop()()
    current = cache.snapshot(revision=previous["revision"])
    assert current["frames"] == [] and current["revision"] != previous["revision"]
    cache.plan.assert_not_called()


def test_bad_payload_cannot_masquerade_as_usable_clouds():
    assert clouds._valid(forecast(), RUN, LEFT)
    assert clouds._valid(satellite(), 0, OBS)
    assert not clouds._valid(satellite(OBS+1), 0, OBS+1)
    assert not clouds._valid(forecast(LEFT+HOUR), RUN, LEFT+HOUR)
    assert not clouds._valid(forecast(run=RUN-6*HOUR), RUN-6*HOUR, LEFT)
    for bad in ({"width": 73.0}, {"height": 96}, {"bounds": [112, 35, 121, float("nan")]},
                {"mid": [101]*(73*74)}, {"total": [False]*(73*74)}, {"high": [0]},
                {"run": RUN - 12*HOUR}, {"t": LEFT + 3*HOUR}):
        assert not clouds._valid({**forecast(), **bad}, RUN, LEFT)
    assert not clouds._valid({**satellite(), "ir": [0]*(96*96)}, 0, OBS)


def test_cloud_http_source_query_validation_and_revision(tmp_path, queue):
    cache = clouds.CloudCache("satellite", lambda now: [{"t": OBS}], lambda item: satellite(), tmp_path)
    clouds._caches["satellite"] = cache
    with TestClient(app) as client:
        for suffix in ("unknown", "satellite?at=tomorrow", "forecast?retry=invalid",
                       "satellite?revision=" + "a" * 65):
            assert client.get("/api/clouds/" + suffix).status_code == 422
        assert not queue
        path = "/api/clouds/satellite"
        response = client.get(path)
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        queue.pop()()
        data = client.get(path, params={"revision": response.json()["revision"]}).json()
        assert data["source"] == "satellite" and data["frames"] == [satellite()]
        assert "frames" not in client.get(path, params={"revision": data["revision"]}).json()


@pytest.mark.parametrize("name,items,make", [
    ("satellite", [{"t": OBS - HOUR}, {"t": OBS}], satellite),
    ("forecast", [{"run": RUN, "t": LEFT}, {"run": RUN, "t": LEFT + 3 * HOUR}], forecast),
])
def test_control_rechecks_only_selected_catalog_and_keeps_existing_frames(name, items, make, queue, clock, tmp_path):
    plan = Mock(side_effect=[items[:1], items, TimeoutError()])
    load = Mock(side_effect=lambda item: make(**item))
    cache = clouds.CloudCache(name, plan, load, tmp_path)
    cache.target = NOW + 16 * HOUR
    assert cache.control() == {"ready": 0, "expected": 0, "refreshing": False,
                               "offline": False, "issue": False, "reason": None, "latest": 0, "retry_after": 0}
    assert not queue and cache.target == NOW + 16 * HOUR
    for _ in range(3):
        assert cache.control(refresh=True)["refreshing"]
    assert len(queue) == 1
    queue.pop()()
    first = cache.control(refresh=True)
    assert first["ready"] == first["expected"] == 1 and first["latest"] == items[0]["t"]
    assert first["retry_after"] == 10 and not queue
    clock.return_value += 9_999
    assert cache.control(refresh=True)["retry_after"] == 1 and not queue
    clock.return_value += 1
    assert not cache.snapshot(retry=True)["refreshing"]
    assert cache.control(refresh=True)["refreshing"]
    queue.pop()()
    assert cache.control()["latest"] == items[1]["t"]
    assert load.call_count == plan.call_count == 2
    clock.return_value += 10_000
    cache.control(refresh=True)
    queue.pop()()
    status = cache.control(refresh=True)
    assert status["issue"] and status["reason"] and status["retry_after"] == 10
    assert status["ready"] == 2 and status["latest"] == items[1]["t"]
    assert not queue and load.call_count == 2


def test_control_status_ignores_expired_frames_without_scheduling_or_cleaning(tmp_path, queue, clock, monkeypatch):
    cache = clouds.CloudCache("satellite", Mock(), Mock(), tmp_path)
    cache.frames[(0, OBS)] = satellite()
    cache.keys = {(0, OBS)}
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert cache.control(refresh=True)["offline"]
    assert cache.control()["ready"] == 1
    clock.return_value = OBS + 24 * HOUR
    monkeypatch.delenv("WEATHER_OFFLINE")
    status = cache.control()
    assert status["ready"] == status["expected"] == status["latest"] == 0
    assert cache.frames and cache.keys and not queue
