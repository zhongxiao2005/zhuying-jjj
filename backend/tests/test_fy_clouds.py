"""只在临时目录中推进风云缓存时钟，不启动下载线程或访问账号。"""

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock

from fastapi.testclient import TestClient
import pytest

from app.main import app
from app.routers import clouds, fy_clouds as fy


T = 1_798_009_200_000  # 2026-12-23 07:00 UTC
MIN = 60_000
STEP = 15 * MIN
NOW = T + 25 * MIN


def frame(t=T):
    return {"t": t, "start": t + 2348, "end": t + 774303, "produced": t + 23 * MIN,
            "row0": 336, "col0": 1530, "height": 160, "width": 168,
            "mask": [0, 1, 2, 3, 4] * 5376, "top": [1250, 0, 0, 0, 0] * 5376}


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    now = Mock(return_value=NOW)
    monkeypatch.setattr(fy, "now_ms", now)
    return now


@pytest.fixture
def cache(tmp_path, monkeypatch, clock):
    c = fy.FyCache(tmp_path, tmp_path / "test-profile")
    monkeypatch.setattr(fy, "_cache", c)
    c.fetch = AsyncMock(return_value=T)
    monkeypatch.setattr(fy, "parse_pair", Mock(return_value=frame()))
    return c


def tick(cache, now):
    asyncio.run(cache.tick(now, cache.fetch))


def save(root, t=T, **updates):
    path = root / f"{t}.json"
    path.write_text(json.dumps(frame(t) | updates), encoding="utf-8")
    return path


def incoming(root, t=T):
    folder = root / "inbox" / str(t)
    folder.mkdir(parents=True)
    start, end = (datetime.fromtimestamp(ms // 1000, UTC).strftime("%Y%m%d%H%M%S")
                  for ms in (t, t + STEP - 1000))
    files = [folder / f"FY4B-_AGRI--_N_DISK_1050E_L2-_{kind}-_MULT_NOM_{start}_{end}_4000M_V0001.NC"
             for kind in ("CLM", "CTH")]
    for path in files:
        path.touch()
    return files


def test_publish_restart_expiration_and_unrelated_files(cache, tmp_path, clock):
    assert fy.publish(tmp_path, *incoming(tmp_path), NOW) == T
    fresh = tmp_path / f"{T}.json"
    assert json.loads(fresh.read_bytes()) == frame()
    assert not list(tmp_path.glob("*.tmp"))
    old = save(tmp_path, T - fy.DAY)
    foreign = tmp_path / "other.json"
    foreign.write_bytes(b"{}")
    cache.restore(NOW)
    assert cache.get(T) == frame()
    assert not old.exists() and foreign.exists()
    clock.return_value = T + fy.DAY
    assert cache.snapshot()["frames"] == [] and cache.get(T) is None
    cache.restore(clock())
    assert not fresh.exists() and foreign.exists()


def test_failed_replace_preserves_previous_frame(cache, tmp_path, monkeypatch):
    original = save(tmp_path)
    pair = incoming(tmp_path)
    fy.parse_pair.return_value["top"][0] = 123
    monkeypatch.setattr(Path, "replace", Mock(side_effect=OSError("disk full")))
    with pytest.raises(OSError):
        fy.publish(tmp_path, *pair, NOW)
    assert json.loads(original.read_bytes()) == frame()
    assert not list(tmp_path.glob("*.tmp"))


@pytest.mark.parametrize("bad", [
    {"start": T - 1}, {"end": T}, {"produced": NOW + 1}, {"height": 1}, {"col0": 0},
    {"mask": [0]}, {"top": []}, {"mask": [4] * (168 * 160), "top": [0] * (168 * 160)},
], ids=["early", "reversed", "future", "size", "grid", "mask", "top", "all-invalid"])
def test_bad_pair_cannot_overwrite_or_reappear_after_restart(cache, tmp_path, bad):
    fy.parse_pair.return_value.update(bad)
    with pytest.raises(ValueError):
        fy.publish(tmp_path, *incoming(tmp_path), NOW)
    assert not list(tmp_path.glob("*.json"))
    save(tmp_path, **bad)
    cache.restore(NOW)
    assert cache.snapshot()["frames"] == []


@pytest.mark.parametrize("key,index,value", [
    ("mask", 0, 5), ("mask", 0, False), ("top", 0, -1), ("top", 0, 20001),
    ("top", 0, 0.5), ("top", 1, 700), ("top", 4, 300),
])
def test_invalid_pixels_do_not_leak_via_api(cache, tmp_path, key, index, value):
    path = save(tmp_path)
    cache.restore(NOW)
    broken = frame()
    broken[key][index] = value
    path.write_text(json.dumps(broken), encoding="utf-8")
    assert cache.get(T) is None


def test_restore_ignores_partial_corrupt_oversize_or_misnamed_files(cache, tmp_path):
    save(tmp_path)
    save(tmp_path, T - 2 * STEP)
    (tmp_path / f"{T - STEP}.json").write_bytes(b"{")
    (tmp_path / f"{T - 3 * STEP}.json").write_bytes(b" " * 512_001)
    (tmp_path / f"{T - 4 * STEP}.json").write_text(json.dumps(frame()), encoding="utf-8")
    save(tmp_path, T - 5 * STEP + 1)
    save(tmp_path, T + 2 * STEP)
    (tmp_path / f"{T - 6 * STEP}.tmp").write_bytes(b"{{")
    cache.restore(NOW)
    assert [f["t"] for f in cache.snapshot()["frames"]] == [T, T - 2 * STEP]
    assert cache.get(T - STEP) is None


def test_restore_never_normalizes_foreign_names_for_deletion(cache, tmp_path):
    unrelated = [tmp_path / name for name in ("0000000900000.json", "900000.json", "1000000000001.json")]
    for path in unrelated:
        path.write_bytes(b"{}")
    cache.restore(NOW)
    assert all(path.exists() for path in unrelated)


@pytest.mark.parametrize("changes", [
    {"extra": "private-detail"}, {"produced": NOW + 1}, {"width": 168.0}, {"t": float(T)},
])
def test_replaced_json_must_still_match_exact_frame_contract(cache, tmp_path, changes):
    path = save(tmp_path)
    cache.restore(NOW)
    path.write_text(json.dumps(frame() | changes), encoding="utf-8")
    assert cache.get(T) is None


@pytest.mark.parametrize("offline", [False, True])
def test_offline_and_manual_reuse_cache_without_fetch(cache, tmp_path, monkeypatch, offline):
    if offline:
        monkeypatch.setenv("WEATHER_OFFLINE", "1")
        (tmp_path / fy.fy_session.ENABLED).touch()
    save(tmp_path)
    tick(cache, NOW)
    assert cache.status == ("offline" if offline else "manual")
    assert cache.get(T) == frame() and cache.next_check == 0
    cache.fetch.assert_not_called()


def test_inbox_consumes_only_complete_matching_files(cache, tmp_path):
    pair = incoming(tmp_path)
    unrelated = pair[0].parent / "keep.NC"
    unrelated.touch()
    partial, missing = incoming(tmp_path, T - STEP)
    missing.unlink()
    cache.consume(NOW)
    fy.parse_pair.assert_called_once_with(*pair)
    assert all(not p.exists() for p in pair)
    assert unrelated.exists() and partial.exists()
    cache.restore(NOW)
    assert cache.get(T) == frame()


def test_damaged_pair_does_not_block_other_scans(cache, tmp_path):
    bad = incoming(tmp_path, T - STEP)
    good = incoming(tmp_path)

    def decode(clm, cth):
        if clm == bad[0]:
            raise ValueError("bad source")
        assert [clm, cth] == good
        return frame()

    fy.parse_pair.side_effect = decode
    cache.consume(NOW)
    cache.restore(NOW)
    assert cache.get(T - STEP) is None and cache.get(T) == frame()
    assert all(p.exists() for p in bad) and not good[0].parent.exists()


def test_tick_takes_one_pair_and_manual_check_reuses_newest(cache, clock, tmp_path):
    (tmp_path / fy.fy_session.ENABLED).touch()
    save(tmp_path, T - STEP)

    def latest(inbox, newest, now):
        assert inbox == tmp_path / "inbox"
        if newest < T:
            incoming(tmp_path)
        return T

    cache.fetch.side_effect = latest
    tick(cache, NOW)
    assert cache.status == "ok" and cache.checked == NOW
    assert cache.next_check == 0
    assert [f["t"] for f in cache.snapshot()["frames"]] == [T, T - STEP]
    cache.fetch.assert_called_once_with(tmp_path / "inbox", T - STEP, NOW)
    clock.return_value += 1
    tick(cache, clock())
    assert cache.fetch.call_count == 2
    assert cache.fetch.call_args.args[1] == T
    assert cache.next_check == 0
    assert len(cache.snapshot()["frames"]) == 2
    fy.parse_pair.assert_called_once()


def test_expired_login_keeps_data_until_new_session(cache, clock, tmp_path):
    (tmp_path / fy.fy_session.ENABLED).touch()
    save(tmp_path)
    cache.fetch.side_effect = [fy.LoginRequired("expired"), T]
    tick(cache, NOW)
    assert cache.status == "login" and cache.get(T) == frame()
    assert cache.next_check == 0 and cache.fetch.call_count == 1
    # 原会话在 login 后结束，重新登录的采集器可直接复用近期缓存。
    renewed = fy.FyCache(tmp_path, cache.profile)
    asyncio.run(renewed.tick(clock(), cache.fetch))
    assert renewed.status == "ok" and cache.fetch.call_count == 2


def test_failures_have_no_timer_and_manual_retry_keeps_private_details_local(cache, clock, tmp_path, caplog):
    (tmp_path / fy.fy_session.ENABLED).touch()
    save(tmp_path)
    cache.fetch.side_effect = [TimeoutError("private-detail")] * 4 + [T + STEP, T]
    for _ in range(5):
        tick(cache, clock())
        assert cache.status == "error" and cache.get(T) == frame()
        assert cache.next_check == 0
        clock.return_value += MIN
    tick(cache, clock())
    assert cache.status == "ok"
    assert "private-detail" not in caplog.text + json.dumps(cache.snapshot())


def test_app_routes_keep_fy4b_separate_from_dynamic_source(cache, clock, tmp_path, monkeypatch):
    save(tmp_path)
    tick(cache, NOW)
    satellite = Mock()
    satellite.snapshot.return_value = {"source": "satellite"}
    monkeypatch.setattr(clouds, "_caches", {"satellite": satellite})
    # 不进入 lifespan，防止启动真实工作线程。
    client = TestClient(app)
    url = "/api/clouds/fy4b"
    catalog = client.get(url)
    assert catalog.status_code == 200
    assert catalog.json()["source"] == "fy4b"
    assert catalog.json()["frames"] == [{k: frame()[k] for k in ("t", "start", "end", "produced")}]
    detail = client.get(f"{url}/{T}")
    assert detail.status_code == 200 and detail.json() == frame()
    assert detail.headers["cache-control"] == catalog.headers["cache-control"] == "no-store"
    assert client.get(f"{url}/{T - STEP}").status_code == 404
    assert client.get(f"{url}/nonsense").status_code == 422
    clock.return_value = T + fy.DAY
    assert client.get(f"{url}/{T}").status_code == 404
    assert client.get(url).json()["frames"] == []
    satellite.snapshot.assert_not_called()
    assert client.get("/api/clouds/satellite").json() == {"source": "satellite"}
    satellite.snapshot.assert_called_once()
    cache.fetch.assert_not_called()
