"""本地地形剖面测试。只读项目数据，不依赖数据库、联网或脚本端的 NumPy。"""

import hashlib
import json
import math
import socket

import pytest

from app import profiles as p, terrain_tiles as tiles


def point(x, y, col, row):
    u, v = (x+(col+0.5)/256)/1024, (y+(row+0.5)/256)/1024
    return 360*u-180, math.degrees(math.atan(math.sinh(math.pi*(1-2*v))))


def test_package_size_integrity_and_coverage():
    index = p.DATA / "terrain-z10.json"
    manifest = json.loads(index.read_text(encoding="utf-8"))
    packed = (p.DATA / "terrain-z10.bin").read_bytes()
    assert len(packed) == manifest["packed_bytes"]
    assert len(packed) + index.stat().st_size < 50_000_000
    assert hashlib.sha256(packed).hexdigest() == manifest["packed_sha256"]
    assert set(manifest["tiles"]) == {
        f"10/{x}/{y}.png" for x in range(833, 854) for y in range(376, 403)
    }
    offset = 0
    for start, size, digest in manifest["tiles"].values():
        assert start == offset
        assert hashlib.sha256(packed[start:start+size]).hexdigest() == digest
        offset += size
    assert offset == len(packed)


@pytest.mark.parametrize("zoom,radius,count", [(13, 6700, 413), (14, 1900, 247)])
def test_detail_package_integrity_and_public_scope(zoom, radius, count):
    index = json.loads((p.DATA / f"terrain-z{zoom}.json").read_text(encoding="utf-8"))
    spots = json.loads((p.DATA.parent / "spots.json").read_text(encoding="utf-8"))
    assert index["radius_m"] == radius and index["zoom"] == zoom
    assert sorted(index["centers"]) == sorted([s["lng"], s["lat"]] for s in spots)
    assert len(index["tiles"]) == count
    packed = (p.DATA / f"terrain-z{zoom}.bin").read_bytes()
    assert len(packed) == index["packed_bytes"]
    assert hashlib.sha256(packed).hexdigest() == index["packed_sha256"]
    offset = 0
    for start, length, expected in index["tiles"].values():
        assert start == offset
        assert hashlib.sha256(packed[start:start+length]).hexdigest() == expected
        offset += length
    assert offset == len(packed)


def test_original_terrarium_pixels_tile_edges_and_missing():
    # 直接读取原始 PNG 后记录的对照值，包含非零蓝通道和跨分块边界。
    height = p._sampler()
    assert height(*point(839, 387, 10, 41)) == pytest.approx(1364)
    assert height(*point(847, 390, 36, 11)) == pytest.approx(2 + 6/256)
    assert height(*point(843, 387, 255, 128)) == pytest.approx(27)
    assert height(*point(844, 387, 0, 128)) == pytest.approx(28)
    assert height(*point(843, 387, 255.5, 128)) == pytest.approx(27.5)
    assert height(*point(838, 392, 111, 37)) is None  # 无效高程 -791 米


def test_only_required_tiles_loaded_and_no_network(monkeypatch):
    monkeypatch.setattr(socket, "socket", lambda *args: pytest.fail("本地剖面不应联网"))
    tiles._block.cache_clear()
    coords = (*point(843, 387, 13, 15), *point(843, 387, 13, 75))
    result = p.profile(*coords)
    assert tiles._block.cache_info().misses == 1
    assert p.profile(*coords) == result
    assert tiles._block.cache_info().hits == 1
    assert result["azimuth_deg"] == 180
    assert result["step_m"] <= 50 and result["missing_count"] == 0
    start, end = result["samples"][0], result["samples"][-1]
    assert start["clearance_m"] == result["observer_height_m"] == 1.65
    assert end["clearance_m"] == result["target_height_m"] == 0
    assert end["distance_m"] == result["distance_m"]


def test_flat_surface_curvature_and_opposite_bearings(monkeypatch):
    monkeypatch.setattr(p, "_sampler", lambda: lambda lng, lat: 100)
    arc = math.radians(1)
    length = 111025.04554650816
    radius = length / arc
    expected_mid = (radius+100+p.EYE)*math.cos(arc/2) - radius
    assert p._chord(100+p.EYE, 100+p.EYE, arc, 0.5, radius) == pytest.approx(expected_mid, abs=1e-6)
    route = p.profile(116, 39, 116, 40, p.EYE)
    reverse = p.profile(116, 40, 116, 39, p.EYE)
    assert route["azimuth_deg"] == 0 and reverse["azimuth_deg"] == 180
    assert route["distance_m"] == pytest.approx(length, abs=0.001)
    assert route["status"] == "blocked" and route["blocked"] is True
    assert route["min_clearance_m"] == pytest.approx(expected_mid - 100, abs=0.001)
    assert route["min_clearance_m"] == reverse["min_clearance_m"]
    assert route["obstruction_distance_m"] == pytest.approx(route["distance_m"]/2, abs=26)
    # 两端等高，视线向下倾斜半个圆心角。连续等高球面上的恰好可见高度由切线独立计算。
    assert route["target_elevation_deg"] == reverse["target_elevation_deg"] == -0.5
    horizon = math.acos((radius + 100) / (radius + 100 + p.EYE))
    tangent_height = (radius + 100) * (1 / math.cos(arc - horizon) - 1)
    assert route["minimum_target_height_m"] == pytest.approx(tangent_height, abs=0.003)


def test_target_height_above_local_ground_and_uncertainty(monkeypatch):
    monkeypatch.setattr(p, "_sampler", lambda: lambda x, y: 300)
    coords = (116, 39, 116, 39.01)
    ground = p.profile(*coords)
    assert ground["status"] == "unknown" and ground["blocked"] is None
    tower = p.profile(*coords, target_height_m=150)
    assert tower["status"] == "likely_clear" and tower["blocked"] is False
    assert tower["min_clearance_m"] > tower["margin_m"]
    assert tower["samples"][-1]["sight_m"] == 450
    assert tower["samples"][-1]["clearance_m"] == 150
    assert tower["samples"][0] == ground["samples"][0]
    # 对照 WGS84 子午圈积分的 1110.155765 米弧长和两端的地心坐标差。
    assert ground["target_elevation_deg"] == pytest.approx(-0.09015336, abs=0.00005)
    assert tower["target_elevation_deg"] == pytest.approx(7.60589330, abs=0.00005)
    assert tower["minimum_target_height_m"] == ground["minimum_target_height_m"] == 0


def test_near_north_wrap_does_not_change_elevation(monkeypatch):
    monkeypatch.setattr(tiles, "detail_sampler", lambda *_: lambda *xy: (100, 10, None, False))
    west = p.profile(116, 39, 115.999999, 39.01, 150)
    east = p.profile(116, 39, 116.000001, 39.01, 150)
    assert 359.99 < west["azimuth_deg"] < 360 and 0 < east["azimuth_deg"] < 0.01
    assert west["target_elevation_deg"] == east["target_elevation_deg"] == 7.6061
    assert west["minimum_target_height_m"] == east["minimum_target_height_m"] == 0


def test_minimum_height_uses_nearest_steep_ridge_even_when_chart_omits_it(monkeypatch):
    # 四分之一处较低却仰角更大，三分之四处较高却只要求目标高约 72.81 米。
    # 只给图表留一个内部点，确认几何下限不受抽稀或已填高度影响。
    samples = [(f, z, 10, None, False, 120) for f, z in [(0, 100), (0.25, 130), (0.75, 155), (1, 100)]]
    monkeypatch.setattr(p, "_path_samples", lambda *_: samples)
    monkeypatch.setattr(p, "MAX_POINTS", 3)
    coords = (116, 39, 116, 39.01)
    base = p.profile(*coords)
    assert base["blocked"] is True and base["samples"][1]["elevation_m"] == 155
    height = base["minimum_target_height_m"]
    assert height == pytest.approx(115.124179, abs=0.001)
    # 将解代回弦线模型，刚擦过地形时仍在原有 ±5 米判别带内。
    tangent = p.profile(*coords, height)
    assert tangent["status"] == "unknown" and tangent["min_clearance_m"] == 0
    above = p.profile(*coords, height + 25)
    assert above["status"] == "likely_clear"
    assert above["minimum_target_height_m"] == tangent["minimum_target_height_m"] == height
    assert base["target_elevation_deg"] < tangent["target_elevation_deg"] < above["target_elevation_deg"]


def test_withhold_critical_height_when_layers_disagree_only_at_suggested_height():
    # 东灵山向西北，原高度被遮挡。原先反算出 649.92 米，但代入 650 米后层间结论不同。
    coords = (115.5, 39.98, 115.426257, 39.995141)
    base = p.profile(*coords)
    assert base["blocked"] is True and not base["transition_conflict"]
    assert base["minimum_target_height_m"] is None
    assert base["target_elevation_deg"] is not None
    raised = p.profile(*coords, 650)
    assert raised["transition_conflict"] and raised["blocked"] is None
    assert raised["minimum_target_height_m"] is None


def test_low_near_camera_clearance_keeps_conservative_status_without_detail(monkeypatch):
    # 在同一组端点上固定检查 z10 的降级计算，精细地形另有独立的近处取样验收。
    read_layer = tiles._layer
    monkeypatch.setattr(tiles, "_layer", lambda path, zoom:
                        read_layer(path, zoom) if zoom == 10 else (tiles._unavailable, ()))
    # 公开机位 6 到 28，假设目标离地高度，仅用于验证几何与分类。
    spots = {s["id"]: s for s in json.loads((p.DATA.parent / "spots.json").read_text(encoding="utf-8"))}
    a, b = spots[6], spots[28]
    coords = (a["lng"], a["lat"], b["lng"], b["lat"])
    ground = p.profile(*coords)
    assert ground["fallback_count"] == ground["sample_count"]
    assert ground["zoom_levels"] == [10]
    assert ground["status"] == "unknown" and "机位附近" not in ground["reason"]
    tower = p.profile(*coords, 100)
    assert tower["status"] == "unknown" and tower["blocked"] is None
    assert "机位附近" in tower["reason"]
    assert tower["min_clearance_m"] == pytest.approx(3.45, abs=0.02)
    assert all(s["clearance_m"] > p.MARGIN for s in tower["samples"] if s["distance_m"] >= tower["resolution_m"])
    high = p.profile(*coords, 300)
    assert high["status"] == "likely_clear" and high["min_clearance_m"] > p.MARGIN


def test_synthetic_ridge_and_approach_to_target(monkeypatch):
    coords = 116, 39, 116, 39.01
    # 路径两侧低洼，目标与机位海拔均为 200 米，目标附近仍有一个低净空点。
    def valley(x, y):
        u = (y-39)/0.01
        return 200 - min(150, 200*u, 100*(1-u))

    monkeypatch.setattr(p, "_sampler", lambda: valley)
    result = p.profile(*coords)
    assert result["blocked"] is None and "目标附近" in result["reason"]
    # 真实的中段山脊不能因为端点也有低净空而降级为未知。
    monkeypatch.setattr(p, "_sampler", lambda: lambda x, y: 220 if abs(y-39.005) < 0.001 else valley(x, y))
    result = p.profile(*coords)
    assert result["blocked"] is True and result["min_clearance_m"] < -p.MARGIN
    assert result["obstruction_distance_m"] == pytest.approx(result["distance_m"]/2, abs=120)


def test_detailed_camera_area_retains_low_clearance_samples():
    spots = {s["id"]: s for s in json.loads((p.DATA.parent / "spots.json").read_text(encoding="utf-8"))}
    a, b = spots[6], spots[28]
    tower = p.profile(a["lng"], a["lat"], b["lng"], b["lat"], 300)
    assert tower["zoom_levels"] == [14] and tower["step_m"] <= 3.5
    # 粗网格时这个目标获判可能通视。加密后，机位附近的低净空必须保留。
    assert tower["blocked"] is None and tower["status"] == "unknown"
    assert "机位附近" in tower["reason"]
    assert tower["min_clearance_m"] == pytest.approx(1.838, abs=0.01)
    assert tower["sample_count"] > len(tower["samples"])


@pytest.mark.parametrize("lng,levels,max_step", [
    (115.51, [14], 3.5), (115.53, [13, 14], 7), (115.60, [10, 13, 14], 50),
])
def test_detail_spacing_and_summary_bounds(lng, levels, max_step):
    section = p.profile(115.5, 39.98, lng, 39.98, 30)
    assert section["zoom_levels"] == levels
    assert section["min_step_m"] <= 3.5 and section["step_m"] <= max_step
    assert 7 < section["finest_resolution_m"] < 8
    assert section["start_elevation_m"] == pytest.approx(1161.4, abs=0.05)
    assert section["fallback_count"] == section["missing_count"] == 0
    assert section["blocked"] is True and not section["transition_conflict"]
    assert {row["zoom"] for row in section["samples"]} == set(levels)
    assert all(section["finest_resolution_m"] <= row["resolution_m"] <= section["resolution_m"]
               for row in section["samples"])
    lowest = min(section["samples"], key=lambda row: row["clearance_m"])
    assert lowest["distance_m"] == section["obstruction_distance_m"]
    assert lowest["clearance_m"] == section["min_clearance_m"]


@pytest.mark.parametrize("args,zoom,obstacle,clearance", [
    ((116.53, 40.47, 116.53827, 40.45910), 14, 299.77, -45.97),
    ((116.0158611, 40.3608343, 116.0238611, 40.3698343), 14, 1098.006, -17.598),
    ((115.55120, 39.84390, 115.52470, 39.84750), 13, 1889.98, -28.75),
    ((115.51884, 39.96278, 115.53617, 39.94693), 13, 943.78, -25.78),
])
def test_short_ridges_match_independent_source_tile_samples(args, zoom, obstacle, clearance):
    # 对照原始 Terrarium PNG 解码值和独立的 WGS84 路线积分。仅核验网格，不能替代实地测量。
    section = p.profile(*args)
    assert section["zoom_levels"] == [zoom]
    assert not section["transition_conflict"] and not section["fallback_count"]
    assert section["blocked"] is True
    assert section["min_clearance_m"] == pytest.approx(clearance, abs=0.05)
    assert section["obstruction_distance_m"] == pytest.approx(obstacle, abs=0.10)


def test_uncertain_transition_does_not_hide_an_independent_ridge(monkeypatch):
    # 高目标，过渡带一层高于视线、一层低于视线。
    def sample(lng, lat):
        if 39.004 < lat < 39.006:
            return 130, 13, (100, 160), False
        return 220 if ridge and lat > 39.008 and lat < 39.009 else 100, 13, None, False

    monkeypatch.setattr(tiles, "detail_sampler", lambda *_: sample)
    ridge = False
    result = p.profile(116, 39, 116, 39.01, 100)
    assert result["transition_conflict"] and result["blocked"] is None
    assert result["obstruction_distance_m"] is None
    assert result["minimum_target_height_m"] is None
    ridge = True
    result = p.profile(116, 39, 116, 39.01, 100)
    assert not result["transition_conflict"] and result["blocked"] is True


def test_transition_at_station_can_change_line_height(monkeypatch):
    def sample(lng, lat):
        if lat == 39:
            return 100, 14, (80, 120), False
        return 100, 14, None, False
    monkeypatch.setattr(tiles, "detail_sampler", lambda *_: sample)
    result = p.profile(116, 39, 116, 39.01, 120)
    assert result["transition_conflict"] and result["blocked"] is None


def test_every_regional_outline_vertex_has_a_height():
    path = p.DATA.parents[1] / "frontend/src/preview/regions.json"
    regions = json.loads(path.read_text(encoding="utf-8"))["features"]
    ground = p._sampler()
    for region in regions:
        geom = region["geometry"]
        polygons = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
        for polygon in polygons:
            for ring in polygon:
                for lng, lat in ring:
                    assert p.in_coverage(lng, lat) and ground(lng, lat) is not None


def test_long_route_keeps_worst_obstacle_after_compaction():
    result = p.profile(113.465369, 36.048205, 119.872363, 42.618591)
    # 独立使用 PROJ 的方位等距投影，起点作投影中心，读出距离、方位和中点。
    assert result["distance_m"] == pytest.approx(914394.6673323555, abs=0.001)
    assert result["azimuth_deg"] == pytest.approx(35.144176154347335, abs=0.00005)
    position = p._geodesic(113.465369, 36.048205, 119.872363, 42.618591)[3]
    assert position(0.5) == pytest.approx((116.51862589294173, 39.37834162887908), abs=1e-8)
    samples = result["samples"]
    assert len(samples) == p.MAX_POINTS < result["sample_count"]
    assert all(a["distance_m"] < b["distance_m"] for a, b in zip(samples, samples[1:]))
    worst = min(samples, key=lambda row: row["clearance_m"])
    assert worst["distance_m"] == result["obstruction_distance_m"]
    assert worst["clearance_m"] == result["min_clearance_m"]
    assert result["status"] == "blocked" and result["blocked"] is True


def test_missing_data_stays_unknown_even_if_other_points_block(monkeypatch):
    monkeypatch.setattr(p, "_sampler", lambda: lambda x, y: None if 39.48 < y < 39.49 else 100)
    result = p.profile(116, 39, 116, 40)
    assert result["missing_count"] > 0
    assert result["blocked"] is None and result["status"] == "unknown"
    assert result["min_clearance_m"] is None and result["obstruction_distance_m"] is None
    assert result["minimum_target_height_m"] is None
    assert result["target_elevation_deg"] is not None
    gap = next(s for s in result["samples"] if s["elevation_m"] is None)
    assert gap["sight_m"] is not None and gap["clearance_m"] is None
    assert any(s["clearance_m"] is not None and s["clearance_m"] < -50 for s in result["samples"])
    # 缺少任一端的地面高度就无法确定整条视线，不可借用海平面高度。
    clipped = p.profile(116, 39.485, 116, 40)
    assert clipped["start_elevation_m"] is None
    assert all(s["sight_m"] is None for s in clipped["samples"])
    assert clipped["target_elevation_deg"] is None and clipped["minimum_target_height_m"] is None
    missing_target = p.profile(116, 39, 116, 39.485)
    assert missing_target["target_elevation_deg"] is None and missing_target["minimum_target_height_m"] is None


def test_missing_archive_or_corrupt_block(monkeypatch):
    packed = p.DATA / "terrain-z10.bin"
    assert tiles._block(packed, 0, 0, 50, "0"*64) is None
    monkeypatch.setattr(p, "DATA", p.DATA / "not-present")
    result = p.profile(116.4, 39.9, 116.41, 39.9)
    assert result["missing_count"] == result["sample_count"]
    assert result["status"] == "unknown" and result["blocked"] is None
    assert all(s["elevation_m"] is None for s in result["samples"])


def test_short_or_coincident_paths_do_not_claim_visibility():
    for delta in (0, 0.0001, 0.002):
        result = p.profile(116, 39, 116, 39+delta, 500)
        assert result["status"] == "unknown" and result["blocked"] is None
        assert result["min_clearance_m"] is None
        assert result["minimum_target_height_m"] is None
        assert (result["target_elevation_deg"] is not None) == bool(delta)
        assert result["azimuth_deg"] == (0 if delta else None)
        json.dumps(result, allow_nan=False)


@pytest.mark.parametrize("args", [
    (112, 39, 116, 39), (116, 39, 116, 44), (116, 39, 116, 40, -10),
    (116, 39, 116, 40, True), (math.nan, 39, 116, 40), (116, 39, 116, 40, math.inf),
])
def test_invalid_input(args):
    with pytest.raises(ValueError):
        p.profile(*args)
