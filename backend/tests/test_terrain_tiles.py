"""单层与多层 Terrarium 高程。只读项目数据，损坏测试在临时目录合成图块。"""

import hashlib
import json
import math
from pathlib import Path
import socket
import zlib

import pytest

from app import terrain_tiles as tiles


DATA = Path(__file__).resolve().parents[2] / "data/profiles"
SPOTS = json.loads((DATA.parent / "spots.json").read_text(encoding="utf-8"))
CENTERS = [(p["lng"], p["lat"]) for p in SPOTS]
ORIGIN = CENTERS[0]


def north(meters):
    return ORIGIN[0], ORIGIN[1] + math.degrees(meters / tiles.R)


def seam(radius, lower, fraction):
    # 从覆盖外沿向内量，以采样点所在纬度的四个较粗像元为一个单位。
    distance = radius
    for _ in range(5):
        lat = north(distance)[1]
        width = 4 * math.tau * tiles.R * math.cos(math.radians(lat)) / (256 << lower)
        distance = radius - fraction * width
    return north(distance)


def test_all_public_centers_agree_with_calibrated_dem_and_do_not_touch_coarse(monkeypatch):
    monkeypatch.setattr(socket, "socket", lambda *args: pytest.fail("地形采样不能联网"))
    horizons = json.loads((DATA.parent / "horizons.json").read_text(encoding="utf-8"))["spots"]
    tiles._block.cache_clear()
    sample = tiles.detail_sampler(DATA, lambda *args: pytest.fail("中心点无需读取粗层"))
    assert tiles._block.cache_info().misses == 0
    assert len(SPOTS) == 30
    for point in SPOTS:
        height, zoom, limits, fallback = sample(point["lng"], point["lat"])
        assert (zoom, limits, fallback) == (14, None, False)
        assert round(height, 1) == horizons[str(point["id"])]["dem_elevation"]
    assert tiles._block.cache_info().misses <= 4 * len(SPOTS)


@pytest.mark.parametrize("radius,upper,lower", [(1900, 14, 13), (6700, 13, 10)])
def test_smoothstep_uses_raw_min_max_and_stays_inside_coverage(radius, upper, lower):
    coarse = tiles.sampler(DATA)
    sample = tiles.detail_sampler(DATA, coarse)
    high, low = tiles.sampler(DATA, upper), tiles.sampler(DATA, lower)
    for fraction in (0.02, 0.25, 0.5, 0.75, 0.98):
        point = seam(radius, lower, fraction)
        h, z, limits, fallback = sample(*point)
        a, b = low(*point), high(*point)
        assert z == upper and not fallback
        assert limits == (min(a, b), max(a, b))
        assert h == pytest.approx(a + (b - a) * fraction**2 * (3 - 2*fraction), abs=1e-6)
    interior = seam(radius, lower, 1.05)
    assert sample(*interior) == (high(*interior), upper, None, False)
    for point in [north(radius), north(radius + 0.01), north(radius + 200)]:
        assert high(*point) is None
        assert sample(*point) == (low(*point), lower, None, False)


def test_nearest_center_wins_at_overlapping_coverage_and_cell_boundary():
    # 景山与正阳门相距约 2.69 km，后一中心应使前一中心的边缘仍使用完整近景。
    by_id = {s["id"]: (s["lng"], s["lat"]) for s in SPOTS}
    (x, y), (u, v) = by_id[6], by_id[28]
    point = (x + 0.7*(u-x), y + 0.7*(v-y))
    detail = tiles.detail_sampler(DATA, tiles.sampler(DATA))
    raw = tiles.sampler(DATA, 14)
    assert raw(*point) is not None
    assert detail(*point) == (raw(*point), 14, None, False)
    # 东灵山北侧跨过整数纬线后仍在 6700 米圈内，不能使用存在异常行的 z14。
    above = north(2300)
    assert above[1] > 40
    assert raw(*above) is None
    assert detail(*above) == (tiles.sampler(DATA, 13)(*above), 13, None, False)


def package(directory, zoom, height):
    """用一个恒定高程的压缩块模拟中心及两圈过渡带，零海拔和缺测分开编码。"""
    value = 0 if height is None else round((height + 32768) * 256)
    encoded = zlib.compress(b"".join(bytes([v])*tiles.PIXELS for v in value.to_bytes(3, "big")))
    entry = [0, len(encoded), hashlib.sha256(encoded).hexdigest()]
    keys = {}
    for lng, lat in (ORIGIN, seam(1900, 13, .5), seam(6700, 10, .5)):
        n = 1 << zoom
        x = int(n*(0.5 + lng/360))
        y = int(n*(0.5 - math.asinh(math.tan(math.radians(lat)))/math.tau))
        for i in range(x-1, x+2):
            for j in range(y-1, y+2):
                keys[f"{zoom}/{i}/{j}.png"] = entry
    data = dict(version=1, bounds_wsen=tiles.BOUNDS, zoom=zoom, tiles=keys,
                radius_m=tiles.RADII[zoom], centers=CENTERS)
    path = directory / f"terrain-z{zoom}.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    path.with_suffix(".bin").write_bytes(encoded)
    return path


@pytest.mark.parametrize("bad", ["missing_json", "missing_bin", "damaged", "keys", "radius", "centers",
                                  "zoom", "version", "bounds", "hash", "zlib", "nodata"])
def test_missing_or_invalid_fine_layer_falls_back_only_within_coverage(tmp_path, bad):
    package(tmp_path, 13, 15)
    path = package(tmp_path, 14, None if bad == "nodata" else 0)
    index = json.loads(path.read_text(encoding="utf-8"))
    if bad == "missing_json":
        path.unlink()
    elif bad == "missing_bin":
        path.with_suffix(".bin").unlink()
    elif bad == "damaged":
        path.write_bytes(b"{")
    elif bad == "zlib":
        path.with_suffix(".bin").write_bytes(b"abc")
        index["tiles"] = {k: [0, 3, hashlib.sha256(b"abc").hexdigest()] for k in index["tiles"]}
        path.write_text(json.dumps(index), encoding="utf-8")
    elif bad != "nodata":
        index.update({
            "keys": {"tiles": {"invalid": []}}, "radius": {"radius_m": 20000},
            "centers": {"centers": [[0, 0]]*len(SPOTS)}, "zoom": {"zoom": 10}, "version": {"version": 2},
            "bounds": {"bounds_wsen": [110, 30, 120, 40]},
            "hash": {"tiles": {k: [0, 10, "0"*64] for k in index["tiles"]}},
        }[bad])
        path.write_text(json.dumps(index), encoding="utf-8")
    sample = tiles.detail_sampler(tmp_path, lambda x, y: -3)
    assert sample(*ORIGIN) == (pytest.approx(15), 13, None, True)
    assert sample(*north(7200)) == (-3, 10, None, False)


def test_no_zero_substitution_or_extrapolation_at_a_missing_coarse_edge(tmp_path):
    package(tmp_path, 13, -6)
    package(tmp_path, 14, 0)
    sample = tiles.detail_sampler(tmp_path, lambda x, y: None)
    assert sample(*ORIGIN) == (0, 14, None, False)
    h, z, limits, fallback = sample(*seam(1900, 13, .5))
    assert h == pytest.approx(-3) and limits == pytest.approx((-6, 0)) and z == 14 and not fallback
    assert sample(*seam(6700, 10, .5)) == (pytest.approx(-6), 13, None, True)
    assert sample(*north(6701)) == (None, 10, None, False)
    for invalid in [(113, 43.001), (math.nan, 39), (116, None), (True, 37)]:
        assert sample(*invalid) == (None, 10, None, False)


def test_partial_archive_keeps_matching_positions_but_does_not_extend_to_removed_centers(tmp_path):
    (tmp_path / "spots.json").write_text(json.dumps(SPOTS), encoding="utf-8")
    directory = tmp_path / "profiles"
    directory.mkdir()
    for z, height in ((13, 120), (14, 150)):
        path = package(directory, z, height)
        index = json.loads(path.read_text(encoding="utf-8"))
        index["centers"] = [ORIGIN, (117.2, 39.1)]
        path.write_text(json.dumps(index), encoding="utf-8")
    sample = tiles.detail_sampler(directory, lambda *_: 10)
    assert sample(*ORIGIN) == (150, 14, None, False)
    assert sample(117.2, 39.1) == (10, 10, None, False)
    assert sample(*CENTERS[1]) == (10, 10, None, False)
    assert tiles.sampler(directory, 14)(*ORIGIN) == 150


def test_missing_both_indexes_use_builtin_centers_to_mark_fallback(tmp_path):
    (tmp_path / "spots.json").write_text(json.dumps(SPOTS), encoding="utf-8")
    directory = tmp_path / "profiles"
    sample = tiles.detail_sampler(directory, lambda x, y: 0)
    assert sample(*ORIGIN) == (0, 10, None, True)
    assert sample(*north(7200)) == (0, 10, None, False)
    assert tiles.detail_sampler(directory, lambda x, y: None)(*ORIGIN) == (None, 10, None, True)


@pytest.mark.parametrize("bad", ["missing", "nodata", "corrupt"])
def test_z14_joins_actual_coarser_level_when_z13_unavailable(tmp_path, bad):
    package(tmp_path, 14, 300)
    if bad != "missing":
        index = package(tmp_path, 13, None if bad == "nodata" else 100)
        if bad == "corrupt":
            index.with_suffix(".bin").write_bytes(b"invalid")
    sample = tiles.detail_sampler(tmp_path, lambda x, y: 200)
    assert sample(*ORIGIN) == (pytest.approx(300), 14, None, False)
    h, z, limits, degraded = sample(*seam(1900, 10, .5))
    assert h == pytest.approx(250) and z == 14 and degraded
    assert limits == pytest.approx((200, 300))
    assert sample(*north(1900)) == (200, 10, None, True)
    assert sample(*north(6700)) == (200, 10, None, False)
