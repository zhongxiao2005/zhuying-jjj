"""用隔离的预报帧和本地剖面验证按需加载，不访问外网。"""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Thread
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from app.main import app
from app.routers import cloud_profiles as profiles, clouds


HOUR = 3_600_000
RUN = 1_797_962_400_000
T = RUN + 6 * HOUR
NOW = T + HOUR
STEP = 3 * HOUR
SIZE = 73 * 74
GRID = {"bounds": [112, 34.9375, 121, 44.0625], "width": 73, "height": 74}


def forecast(t=T, run=RUN):
    return {**GRID, "run": run, "t": t,
            **{name: [55] * SIZE for name in ("total", "low", "mid", "high")}}


def profile(t=T, run=RUN):
    levels = [{"hpa": hpa, "height": [100 + 1000 * i] * SIZE, "water": [i] * SIZE}
              for i, hpa in enumerate(profiles.LEVELS)]
    return {**GRID, "run": run, "t": t, "levels": levels}


@pytest.fixture
def cache(tmp_path, monkeypatch):
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    monkeypatch.setattr(clouds, "_now", Mock(return_value=NOW))
    base = clouds.CloudCache("forecast", Mock(), Mock(), tmp_path)
    monkeypatch.setattr(clouds, "_caches", {"forecast": base})
    monkeypatch.setattr(profiles, "profile_frame", Mock(side_effect=lambda item: profile(**item)))
    result = profiles.ProfileCache(tmp_path / "volume")
    monkeypatch.setattr(profiles, "_cache", result)
    yield result
    base.plan.assert_not_called()
    base.load.assert_not_called()


@pytest.fixture
def queue(cache, monkeypatch):
    jobs = []

    def worker(target, args, **kwargs):
        return Mock(start=lambda: jobs.append(lambda: target(*args)))

    monkeypatch.setattr(profiles, "Thread", worker)
    return jobs


def test_only_verified_forecast_for_same_run_and_time_unlocks_profile(cache, queue):
    base = clouds._caches["forecast"]
    base.frames[RUN, T] = {**forecast(), "total": [True] * SIZE}
    base._save((RUN, T), forecast(run=RUN - 12 * HOUR))
    base.frames[RUN, T + HOUR] = forecast(T + HOUR)
    base.frames[RUN, T - STEP] = forecast(T - STEP)
    base.frames[RUN, T + STEP * 18] = forecast(T + STEP * 18)
    base.frames[RUN - 24 * HOUR, T] = forecast(run=RUN - 24 * HOUR)
    for key in [*base.frames, (RUN, T + STEP)]:
        response = cache.snapshot(*key)
        assert response["status"] == "unavailable" and response["reason"] and "frame" not in response
    assert not queue
    profiles.profile_frame.assert_not_called()


def test_http_profile_uses_specific_route_and_disallows_coordinates(cache, queue):
    clouds._caches["forecast"].frames[RUN, T] = forecast()
    path = "/api/clouds/profile"
    params = {"run": RUN, "t": T}
    with TestClient(app) as client:
        for bad in ({"run": RUN}, {"t": T}, {**params, "run": "bad"}, {**params, "lng": 114, "lat": 38}):
            assert client.get(path, params=bad).status_code == 422
        assert client.post(path, json=params).status_code == 405
        assert not queue
        for _ in range(2):
            response = client.get(path, params=params)
            assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
            assert response.json() == {"status": "loading", "offline": False, "retry_after": 0}
        assert len(queue) == 1
        queue.pop()()
        assert client.get(path, params=params).json() == {"status": "ready", "offline": False, "frame": profile(),
                                                         "retry_after": 0}
    profiles.profile_frame.assert_called_once_with(params)


def test_disk_only_forecast_and_offline_restore_with_expiry(cache, queue, monkeypatch):
    base = clouds._caches["forecast"]
    base._save((RUN, T), forecast())
    assert cache.snapshot(RUN, T)["status"] == "loading"
    queue.pop()()
    path = cache.directory / f"profile-{RUN}-{T}.json"
    assert json.loads(path.read_bytes()) == profile()
    assert not list(cache.directory.glob("*.tmp"))
    assert not base.frames
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    restored = profiles.ProfileCache(cache.directory)
    assert restored.snapshot(RUN, T) == {"status": "ready", "offline": True, "frame": profile(), "retry_after": 0}
    base._save((RUN, T + STEP), forecast(T + STEP))
    missing = restored.snapshot(RUN, T + STEP)
    assert missing["status"] == "unavailable" and missing["offline"]
    unrelated = cache.directory / "profile-notes.json"
    unrelated.write_bytes(b"{}")
    clouds._now.return_value = T + STEP
    assert restored.snapshot(RUN, T)["status"] == "unavailable"
    assert not restored.frames and not path.exists() and unrelated.exists()
    assert not queue and profiles.profile_frame.call_count == 1


def test_dragging_retains_only_latest_valid_time_with_one_worker(cache, monkeypatch):
    base = clouds._caches["forecast"]
    times = [T + i * STEP for i in range(6)]
    for t in times:
        base.frames[RUN, t] = forecast(t)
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
        return profile(**item)

    monkeypatch.setattr(profiles, "Thread", worker)
    profiles.profile_frame.side_effect = load
    try:
        assert cache.snapshot(RUN, T)["status"] == "loading"
        assert started.wait(5)
        with ThreadPoolExecutor(5) as pool:
            results = list(pool.map(lambda t: cache.snapshot(RUN, t), times * 3))
        assert all(r["status"] == "loading" for r in results)
        cache.snapshot(RUN, times[-1])
        assert cache.snapshot(RUN, T + HOUR)["status"] == "unavailable"
    finally:
        proceed.set()
        for thread in workers:
            thread.join(5)
            assert not thread.is_alive()
    assert len(workers) == 1 and fetched == [T, times[-1]]
    assert cache.snapshot(RUN, T)["frame"] == profile()
    assert cache.snapshot(RUN, times[-1])["frame"] == profile(times[-1])


def test_selecting_active_or_ready_frame_cancels_pending_time(cache, queue):
    for t in (T, T + STEP, T + 2 * STEP):
        clouds._caches["forecast"].frames[RUN, t] = forecast(t)
    for t in (T, T + STEP, T):
        cache.snapshot(RUN, t)
    queue.pop()()
    assert profiles.profile_frame.call_count == 1
    for t in (T + STEP, T + 2 * STEP, T):
        cache.snapshot(RUN, t)
    queue.pop()()
    assert [call.args[0]["t"] for call in profiles.profile_frame.call_args_list] == [T, T + STEP]


@pytest.mark.parametrize("change", ["offline", "expired", "missing"])
def test_worker_rechecks_source_before_network(cache, queue, monkeypatch, change):
    base = clouds._caches["forecast"]
    base.frames[RUN, T] = forecast()
    cache.snapshot(RUN, T)
    if change == "offline":
        monkeypatch.setenv("WEATHER_OFFLINE", "1")
    elif change == "expired":
        clouds._now.return_value = T + STEP
    else:
        base.frames.clear()
    queue.pop()()
    profiles.profile_frame.assert_not_called()
    assert cache.snapshot(RUN, T)["status"] == "unavailable"
    assert not queue and not cache.frames


def test_corrupt_disk_and_failed_download_never_become_ready(cache, queue):
    clouds._caches["forecast"].frames[RUN, T] = forecast()
    path = cache._path((RUN, T))
    cache.directory.mkdir()
    path.write_bytes(b"{bad json")
    profiles.profile_frame.side_effect = [TimeoutError("connection info"), profile(T + STEP), profile()]
    for _ in range(2):
        assert cache.snapshot(RUN, T)["status"] == "loading"
        queue.pop()()
        unavailable = cache.snapshot(RUN, T)
        assert unavailable["status"] == "unavailable" and "connection" not in unavailable["reason"]
        assert not queue and path.read_bytes() == b"{bad json"
        clouds._now.return_value += 90_000
    cache.snapshot(RUN, T)
    queue.pop()()
    assert cache.snapshot(RUN, T)["frame"] == profile()
    assert json.loads(path.read_bytes()) == profile()


def test_memory_still_works_after_atomic_write_failure(cache, queue, monkeypatch):
    clouds._caches["forecast"].frames[RUN, T] = forecast()
    cache.snapshot(RUN, T)
    with monkeypatch.context() as patch:
        patch.setattr(type(cache.directory), "replace", Mock(side_effect=PermissionError()))
        queue.pop()()
    assert not list(cache.directory.iterdir())
    assert cache.snapshot(RUN, T)["frame"] == profile()
    assert not queue


def test_third_frame_evicts_memory_only_and_reuses_disk(cache, queue):
    for t in (T, T + STEP, T + STEP * 2):
        clouds._caches["forecast"].frames[RUN, t] = forecast(t)
        cache.snapshot(RUN, t)
        queue.pop()()
    assert list(cache.frames) == [(RUN, T + STEP), (RUN, T + STEP * 2)]
    assert cache.snapshot(RUN, T)["frame"] == profile()
    assert list(cache.frames) == [(RUN, T + STEP * 2), (RUN, T)]
    assert profiles.profile_frame.call_count == 3 and not queue


def test_profile_requires_exact_levels_grid_units_and_monotone_height():
    key = RUN, T
    data = profile()
    assert profiles._valid(data, key)
    for bad in ({"t": T + STEP}, {"run": RUN - 12 * HOUR}, {"bounds": [112, 35, 121, 44]},
                {"width": 73.0}, {"height": 73}, {"levels": data["levels"][:-1]}):
        assert not profiles._valid({**data, **bad}, key)
    for bad in ({"hpa": 999}, {"height": [1500] * SIZE}, {"water": [0]}, {"water": [False] * SIZE},
                {"height": [-1001] * SIZE}, {"water": [50_001] * SIZE}, {"water": [-1] * SIZE}):
        first, *rest = data["levels"]
        assert not profiles._valid({**data, "levels": [{**first, **bad}, *rest]}, key)


@pytest.fixture
def batch(cache, monkeypatch):
    base = clouds._caches["forecast"]
    # 固定普通预报清单，专门测试剖面调度。异步跟进用例另用真正的 CloudCache 线程。
    monkeypatch.setattr(base, "snapshot", Mock())
    return base


@pytest.mark.parametrize("now,count", [(T, 17), (NOW, 18)])
def test_profiles_http_covers_both_ends_latest_batch_and_reuses_verified_frames(cache, queue, batch, now, count):
    clouds._now.return_value = now
    times = [T + i * STEP for i in range(count)]
    for t in times:
        for run in (RUN, RUN - 12 * HOUR):
            batch.frames[run, t] = forecast(t, run)
    path = "/api/clouds/profiles"
    target = times[5] + HOUR
    with TestClient(app) as client:
        assert client.get(path, params={"lat": 39}).status_code == 422
        assert client.get(path, params={"at": "bad"}).status_code == 422
        assert client.post(path).status_code == 405
        batch.snapshot.assert_not_called()
        response = client.get(path, params={"at": target})
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        batch.snapshot.assert_called_once_with(at=target)
        pending = response.json()
        assert pending == {"offline": False, "refreshing": True, "expected": count, "ready": 0, "retry_after": 0,
                           "frames": [{"run": RUN, "t": t, "status": "queued"} for t in times]}
        assert client.get(path, params={"at": target}).json() == pending
        assert len(queue) == 1
        queue.pop()()
        ready = client.get(path).json()
    assert ready == {**pending, "refreshing": False, "ready": count,
                     "frames": [{"run": RUN, "t": t, "status": "ready"} for t in times]}
    assert not queue and len(cache.frames) == 2
    calls = [call.args[0] for call in profiles.profile_frame.call_args_list]
    assert calls == [{"run": RUN, "t": t} for t in sorted(times, key=lambda t: abs(t-target))]


@pytest.mark.parametrize("controller", [False, True])
def test_background_follows_new_forecast_frames_without_more_client_polls(cache, monkeypatch, tmp_path, controller):
    release, first_profile = Event(), Event()
    workers, fetched = [], []

    def plan(now):
        assert release.wait(5)
        return [{"run": RUN, "t": t} for t in (T, T + STEP)]

    def load(item):
        if item["t"] != T:
            assert first_profile.wait(5)
        return forecast(**item)

    def fetch(item):
        fetched.append(item["t"])
        first_profile.set()
        return profile(**item)

    def worker(**kwargs):
        workers.append(Thread(**kwargs))
        return workers[-1]

    base = clouds.CloudCache("forecast", plan, load, tmp_path)
    monkeypatch.setitem(clouds._caches, "forecast", base)
    monkeypatch.setattr(profiles, "Thread", worker)
    monkeypatch.setattr(clouds, "Thread", worker)
    profiles.profile_frame.side_effect = fetch
    try:
        if controller:
            assert base.control(refresh=True)["refreshing"]
            assert not cache.control()["refreshing"]
            for _ in range(3):
                assert cache.control(refresh=True)["refreshing"]
        else:
            assert cache.prefetch() == {"offline": False, "refreshing": True, "expected": 18, "ready": 0,
                                        "retry_after": 0, "frames": []}
    finally:
        release.set()
        for thread in workers:
            thread.join(8)
            assert not thread.is_alive()
    assert len(workers) == 2 and fetched == [T, T + STEP]
    assert not cache.running and not base.busy and not base.issue


def test_manual_selection_preempts_background_and_cached_reads_do_not_change_priority(cache, queue, batch):
    times = [T + i * STEP for i in range(5)]
    batch.frames = {(RUN, t): forecast(t) for t in times}
    observed = []

    def fetch(item):
        if item["t"] == T:
            observed.append(cache.prefetch()["frames"][0]["status"])
            for index in (2, 4):
                observed.append(cache.snapshot(RUN, times[index])["status"])
            observed.append(cache.snapshot(RUN, times[1], cached=True)["status"])
        return profile(**item)

    profiles.profile_frame.side_effect = fetch
    cache.prefetch()
    queue.pop()()
    assert observed == ["loading", "loading", "loading", "unavailable"]
    assert not queue
    assert [call.args[0]["t"] for call in profiles.profile_frame.call_args_list] == [
        times[i] for i in (0, 4, 1, 2, 3)]
    with TestClient(app) as client:
        path = "/api/clouds/profile"
        params = {"run": RUN, "t": T, "cached": 1}
        assert client.get(path, params=params).json()["frame"] == profile()
        assert client.get(path, params={**params, "cached": 2}).status_code == 422
        batch.frames[RUN, times[-1] + STEP] = forecast(times[-1] + STEP)
        assert client.get(path, params={**params, "t": times[-1] + STEP}).json()["status"] == "unavailable"
    assert not queue and profiles.profile_frame.call_count == 5


def test_offline_manifest_verifies_files_once_then_detects_external_changes(cache, queue, batch, monkeypatch):
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    batch.frames = {(RUN, t): forecast(t) for t in (T, T + STEP, T + STEP * 2)}
    cache._save((RUN, T), profile())
    cache._save((RUN, T + STEP), profile())  # 文件名对应的时次与内容不一致
    reader = Mock(wraps=profiles._read)
    monkeypatch.setattr(profiles, "_read", reader)
    assert cache.prefetch()["refreshing"]
    reader.assert_not_called()
    queue.pop()()
    for _ in range(3):
        state = cache.prefetch()
        assert state["offline"] and not state["refreshing"] and state["ready"] == 1
        assert [f["status"] for f in state["frames"][:3]] == ["ready", "unavailable", "unavailable"]
    assert not queue and reader.call_count == 2
    cache._path((RUN, T)).unlink()
    cache._save((RUN, T + STEP), profile(T + STEP))
    assert cache.prefetch()["refreshing"]
    queue.pop()()
    state = cache.prefetch()
    assert state["ready"] == 1 and state["frames"][1]["status"] == "ready"
    assert reader.call_count == 3
    profiles.profile_frame.assert_not_called()


def test_prefetch_cooldown_is_per_frame_and_does_not_block_other_times(cache, queue, batch):
    batch.frames = {(RUN, t): forecast(t) for t in (T, T + STEP)}
    profiles.profile_frame.side_effect = [TimeoutError(), profile(T + STEP), profile()]
    cache.prefetch()
    queue.pop()()
    assert profiles.profile_frame.call_count == 2
    clouds._now.return_value += 89_999
    status = cache.prefetch()
    assert not status["refreshing"] and status["ready"] == 1
    assert status["frames"][0]["status"] == "unavailable" and not queue
    clouds._now.return_value += 1
    assert cache.prefetch()["refreshing"]
    queue.pop()()
    assert cache.prefetch()["ready"] == 2 and profiles.profile_frame.call_count == 3


def test_new_run_replaces_queued_old_batch_without_mixing_metadata(cache, queue, batch):
    old = RUN - 12 * HOUR
    batch.frames = {(old, t): forecast(t, old) for t in (T, T + STEP, T + 2 * STEP)}

    def fetch(item):
        if item["run"] == old:
            batch.frames[RUN, T] = forecast()
            batch.keys = {(RUN, T), (RUN, T + STEP)}
        return profile(**item)

    profiles.profile_frame.side_effect = fetch
    cache.prefetch()
    queue.pop()()
    assert [call.args[0] for call in profiles.profile_frame.call_args_list] == [
        {"run": old, "t": T}, {"run": RUN, "t": T}]
    state = cache.prefetch()
    assert state["ready"] == 1 and {row["run"] for row in state["frames"]} == {RUN}
    assert state["frames"][1]["status"] == "unavailable"


def test_failed_forecast_plan_does_not_hide_an_older_eligible_cached_batch(cache, queue, batch):
    old = RUN - 12 * HOUR
    batch.keys = {(RUN, T)}
    batch.issue = True
    batch.frames[old, T] = forecast(T, old)
    cache._save((old, T), profile(T, old))
    cache.prefetch()
    queue.pop()()
    state = cache.prefetch()
    assert state["ready"] == 1 and state["frames"][0] == {"run": old, "t": T, "status": "ready"}
    profiles.profile_frame.assert_not_called()


def test_manual_retry_after_cooldown_during_a_long_prefetch(cache, queue, batch):
    batch.frames = {(RUN, t): forecast(t) for t in (T, T + STEP, T + 2 * STEP)}
    observed = []

    def fetch(item):
        if profiles.profile_frame.call_count == 1:
            raise TimeoutError()
        if item["t"] == T + STEP:
            observed.append(cache.snapshot(RUN, T)["status"])
            clouds._now.return_value += 90_000
            observed.append(cache.snapshot(RUN, T)["status"])
        return profile(**item)

    profiles.profile_frame.side_effect = fetch
    cache.prefetch()
    queue.pop()()
    assert observed == ["unavailable", "loading"]
    assert [call.args[0]["t"] for call in profiles.profile_frame.call_args_list] == [T, T + STEP, T, T + 2 * STEP]
    assert cache.prefetch()["ready"] == 3 and not queue


def test_profiles_retry_repairs_only_missing_end_frame_and_preserves_cached_frames(cache, queue, batch):
    times = [T + i * STEP for i in range(18)]
    batch.frames = {(RUN, t): forecast(t) for t in times}
    for t in times[:-1]:
        cache._save((RUN, t), profile(t))
    profiles.profile_frame.side_effect = [TimeoutError(), profile(times[-1])]
    cache.prefetch()
    queue.pop()()
    path = "/api/clouds/profiles"
    with TestClient(app) as client:
        assert client.get(path, params={"retry": "invalid"}).status_code == 422
        for elapsed, remaining in ((0, 10), (9_999, 1)):
            clouds._now.return_value = NOW + elapsed
            result = client.get(path, params={"retry": "true"}).json()
            assert result["ready"] == 17 and result["expected"] == 18 and not result["refreshing"]
            assert result["retry_after"] == remaining and not queue
        clouds._now.return_value = NOW + 10_000
        assert client.get(path).json()["retry_after"] == 0 and not queue
        for _ in range(3):
            state = client.get(path, params={"retry": "true"}).json()
            assert state["refreshing"] and state["ready"] == 17 and state["retry_after"] == 0
        assert len(queue) == 1
        queue.pop()()
        ready = client.get(path, params={"retry": "true"}).json()
        assert ready["ready"] == 18 and not ready["refreshing"] and not queue
    assert [call.args[0]["t"] for call in profiles.profile_frame.call_args_list] == [times[-1]] * 2
    assert all("retry" not in call.kwargs for call in batch.snapshot.call_args_list)


def test_profile_retry_respects_cooldown_read_only_and_offline(cache, queue, monkeypatch):
    clouds._caches["forecast"].frames[RUN, T] = forecast()
    profiles.profile_frame.side_effect = [TimeoutError(), profile()]
    cache.snapshot(RUN, T)
    queue.pop()()
    path = "/api/clouds/profile"
    params = {"run": RUN, "t": T, "retry": "true"}
    with TestClient(app) as client:
        assert client.get(path, params={**params, "retry": "bad"}).status_code == 422
        assert client.get(path, params=params).json()["retry_after"] == 10 and not queue
        clouds._now.return_value = NOW + 10_000
        assert client.get(path, params={**params, "cached": 1}).json()["status"] == "unavailable"
        monkeypatch.setenv("WEATHER_OFFLINE", "1")
        assert client.get(path, params=params).json()["offline"]
        monkeypatch.delenv("WEATHER_OFFLINE")
        assert cache.snapshot(RUN, T)["status"] == "unavailable" and not queue
        for _ in range(2):
            assert client.get(path, params=params).json()["status"] == "loading"
        assert len(queue) == 1
        queue.pop()()
        assert client.get(path, params=params).json()["status"] == "ready" and not queue
    assert profiles.profile_frame.call_count == 2


def test_profiles_retry_while_worker_running_respects_each_failed_frame_cooldown(cache, queue, batch):
    times = [T + i * STEP for i in range(3)]
    batch.frames = {(RUN, t): forecast(t) for t in times}
    observed = []

    def fetch(item):
        if profiles.profile_frame.call_count <= 2:
            if item["t"] == times[1]:
                clouds._now.return_value += 7_000
            raise TimeoutError()
        if item["t"] == times[2]:
            clouds._now.return_value += 3_000
            observed.append(cache.prefetch()["retry_after"])
            state = cache.prefetch(retry=True)
            observed.append(state["retry_after"])
            observed.extend(f["status"] for f in state["frames"][:3])
        return profile(**item)

    profiles.profile_frame.side_effect = fetch
    cache.prefetch()
    queue.pop()()
    assert observed == [0, 7, "queued", "unavailable", "loading"]
    assert [call.args[0]["t"] for call in profiles.profile_frame.call_args_list] == [*times, T]
    assert cache.prefetch()["ready"] == 2 and not queue


def test_control_profiles_status_never_starts_base_or_changes_existing_work(cache, queue, batch, monkeypatch):
    batch.busy = True
    assert not cache.control()["refreshing"]
    assert not queue and not cache.times
    assert cache.control(refresh=True)["refreshing"]
    assert len(queue) == 1
    batch.busy = False
    batch.frames = {(RUN, t): forecast(t) for t in (T, T + STEP)}
    cache.target = T + STEP
    cache.pending = (RUN, T + STEP)
    before = cache.times, cache.active, cache.target, cache.pending, cache.wake.is_set()
    status = cache.control()
    assert status["refreshing"] and status["latest"] == 0
    assert before == (cache.times, cache.active, cache.target, cache.pending, cache.wake.is_set())
    assert cache.control(refresh=True)["refreshing"] and len(queue) == 1
    queue.pop()()
    after = cache.control()
    assert after["ready"] == 2 and after["latest"] == T + STEP
    assert after["expected"] == 18 and after["issue"] and not after["refreshing"]
    assert not cache.times and profiles.profile_frame.call_count == 2
    batch.frames[RUN, T + 2 * STEP] = forecast(T + 2 * STEP)
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert cache.control(refresh=True)["offline"] and not queue
    batch.snapshot.assert_not_called()


def test_control_profiles_retries_only_missing_frame_and_reports_completed_window(cache, queue, batch):
    times = [T + i * STEP for i in range(18)]
    batch.frames = {(RUN, t): forecast(t) for t in times}
    profiles.profile_frame.side_effect = [TimeoutError(), *[profile(t) for t in times[1:]], profile()]
    assert cache.control(refresh=True)["refreshing"]
    queue.pop()()
    failed = cache.control(refresh=True)
    assert failed["issue"] and failed["ready"] == 17 and failed["retry_after"] == 10
    assert not queue and failed["latest"] == times[-1]
    clouds._now.return_value += 10_000
    assert cache.control()["retry_after"] == 0 and not queue
    assert cache.control(refresh=True)["refreshing"]
    queue.pop()()
    assert cache.control() == {"ready": 18, "expected": 18, "offline": False,
                               "latest": times[-1], "refreshing": False, "retry_after": 0, "issue": False}
    assert profiles.profile_frame.call_count == 19
    batch.snapshot.assert_not_called()
