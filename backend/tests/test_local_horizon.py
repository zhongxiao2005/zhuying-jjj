"""临时点和自建点粗地平线，使用本地栅格及合成平面验证曲率和缺测行为。"""

from datetime import date
import json
import math
from pathlib import Path
import socket

import pytest

from app import horizons as h, profiles as p


SPOT = {"id": -1, "temporary": True, "lng": 116.39, "lat": 39.91}
DAY = date(2026, 12, 22)


@pytest.fixture(autouse=True)
def reset_cache():
    h._local.cache_clear()
    yield
    h._local.cache_clear()


def test_ground_at_bilinear_and_out_of_coverage():
    # 原图 843/387 与 844/387 边缘相邻高程为 27 米和 28 米。
    assert p.ground_at(116.71875, 40.04391192408111) == pytest.approx(27.5)
    for lng, lat in ((0, 0), (112.9999, 40), (116, 43.01), (None, 40), (116, math.nan),
                     (math.inf, 36), ("116", 40), (True, 40)):
        assert p.ground_at(lng, lat) is None
        assert h.local_horizon({"lng": lng, "lat": lat}) is None
    assert h._local.cache_info().currsize == 0


def test_private_uses_ground_only_without_network_or_writes(monkeypatch):
    monkeypatch.setattr(socket, "socket", lambda *args: pytest.fail("禁止联网"))
    original_open = Path.open

    def read_only(path, mode="r", *args, **kwargs):
        assert mode in ("r", "rb")
        return original_open(path, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", read_only)
    before = h._public_events.cache_info()
    custom = {**SPOT, "temporary": False, "id": 1001, "is_custom": True, "elevation": 2900}
    result = h.local_horizon({**SPOT, "elevation": -120, "target_height_m": 500})
    assert h.get_horizon(custom) is None
    assert h.terrain_window(custom, DAY) is None
    assert h.local_horizon(custom) == result
    assert result["quality"] == "coarse" and result["radius_m"] == 24_000
    assert result["step_deg"] == 1 and len(result["angles"]) == result["complete_directions"] == 360
    assert 110 <= result["resolution_m"] <= 125 and "粗估" in result["note"]
    assert result["dem_elevation"] == round(p.ground_at(SPOT["lng"], SPOT["lat"]), 1)
    assert result["eye_height_m"] == 1.65
    assert result["nominal_elevation"] is None and result["delta_m"] is None
    for day in (DAY, date(2027, 6, 21)):
        window = h.terrain_window(custom, day, profile=result)
        assert "angles" not in window and len(result["angles"]) == 360
        assert window["first_visible"] < window["last_visible"]
        assert window["quality"] == "coarse"
        json.dumps(window, allow_nan=False)
    assert h.terrain_window({**custom, "lng": 116.4}, DAY, profile=result) is None
    assert h._public_events.cache_info() == before
    info = h._local.cache_info()
    assert info.maxsize == 8 and info.currsize == info.hits == 1
    result.pop("angles")
    assert len(h.local_horizon(SPOT)["angles"]) == 360


def test_explicit_profile_cannot_reuse_public_elevation_for_private():
    public = {"id": 1, "lng": 115.5, "lat": 39.98}
    detailed = h.get_horizon(public)
    assert detailed["quality"] == "detailed"
    assert h.terrain_window(public, DAY, detailed) == h.terrain_window(public, DAY)
    assert "angles" in detailed
    assert h.terrain_window({**public, "is_custom": True}, DAY, detailed) is None


def test_curvature_over_a_smooth_ground_surface(monkeypatch):
    monkeypatch.setattr(p, "_sampler", lambda: lambda lng, lat: 0)
    result = h.local_horizon(SPOT)
    expected = -math.degrees(math.acos(p.R/(p.R+p.EYE)))
    assert result["open_horizon_deg"] == pytest.approx(expected)
    assert max(result["angles"]) == min(result["angles"]) == pytest.approx(expected, abs=0.001)


def test_partial_east_gap_only_suppresses_morning(monkeypatch):
    monkeypatch.setattr(p, "_sampler", lambda: lambda lng, lat: None if lng > SPOT["lng"]+0.001 else 100)
    result = h.local_horizon(SPOT)
    assert 0 < result["complete_directions"] < 360
    assert h.horizon_at(result, 90) is None and h.horizon_at(result, 270) is not None
    assert h.visibility_at(result, 90, 8)["status"] == "unknown"
    assert "缺测" in result["note"]
    window = h.terrain_window(SPOT, DAY, result)
    assert window["first_visible"] is None and window["delay_minutes"] is None
    assert window["last_visible"] is not None


def test_missing_raster_and_missing_center(monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(p, "DATA", p.DATA / "missing")
        assert p.ground_at(SPOT["lng"], SPOT["lat"]) is None
        assert h.local_horizon(SPOT) is None
    monkeypatch.setattr(p, "_sampler", lambda: lambda lng, lat: None)
    assert h.local_horizon(SPOT) is None
