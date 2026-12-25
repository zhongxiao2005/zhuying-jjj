"""只读正式数据，故障测试只替换 pytest 临时目录中的副本。"""
import gzip
import hashlib
import json

import pytest

from app import nightlights as nl


def _read(suffix):
    return json.loads((nl.DATA / (nl.NAME + suffix)).read_text(encoding="utf-8"))


def test_period_and_spatial_coverage():
    info = nl.metadata()
    assert info["available"] and info["period"] == "2025-12"
    assert info["crs"] == "EPSG:4326" and info["pixels_per_degree"] == 240
    assert info["units"] == "nW cm⁻² sr⁻¹"
    image = info["overlay"]
    assert image["available"] and image["crs"] == "EPSG:3857"
    assert image["url"] == "/nightlights/viirs-202512.png"
    west, south, east, north = info["bounds_wsen"]
    assert image["coordinates"] == [[west, north], [east, north], [east, south], [west, south]]
    assert hashlib.sha256(nl.IMAGE.read_bytes()).hexdigest() == info["sha256"][nl.IMAGE.name]
    assert hashlib.sha256(nl.RASTER.read_bytes()).hexdigest() == info["sha256"][nl.RASTER.name]
    days = _read("-sources.json")["days"]
    assert [d["date"] for d in days] == [f"2025-12-{i:02d}" for i in range(1, 32)]
    assert [d["date"] for d in days if not d["files"]] == [f"2025-12-0{i}" for i in range(1, 5)]
    assert "1–4 日缺" in info["period_reason"]
    assert sum(day["valid_pixels"] > 0 for day in days) == 18
    checks = _read("-checks.json")
    size = info["width"] * info["height"]
    nights = gzip.decompress(nl.RASTER.read_bytes())[4 * size:]
    assert size - nights.count(255) == checks["pixels_inside"] == 1_311_269
    assert checks["pixels_inside"] - nights.count(0) == checks["pixels_valid"] == 1_278_565
    assert [nights.count(n) for n in range(32)] == checks["night_histogram"]
    assert info["valid_fraction"] == pytest.approx(checks["pixels_valid"] / checks["pixels_inside"])
    # API 返回的字典可以安全附加字段，不能改掉下一次取值依赖的内存缓存。
    image["coordinates"].clear()
    assert len(nl.metadata()["overlay"]["coordinates"]) == 4


def test_camera_points_agree_with_raw_cog_checks():
    path = nl.DATA / (nl.NAME + "-checks.json")
    text = path.read_text(encoding="utf-8")
    assert hashlib.sha256(text.encode()).hexdigest() == nl.metadata()["sha256"][path.name]
    checks = json.loads(text)["spot_checks"]
    points = json.loads((nl.ROOT / "data/spots.json").read_text(encoding="utf-8"))
    assert len(checks) == len(points)
    assert set(checks) == {point["name"] for point in points}
    for point in points:
        expected = checks[point["name"]]
        actual = nl.sample(point["lng"], point["lat"])
        assert actual["radiance"] == expected["radiance"]
        assert actual["nights"] == expected["nights"]
        assert actual["quality"] == ("low" if expected["nights"] < 3 else "valid")
    assert nl.sample(116.397888, 39.900977)["radiance"] == 148.66367
    assert nl.sample(115.50, 39.98)["radiance"] == 0.46729
    # 仅复算两处新增机位原始轨道中的目标像元，均有 10 个有效夜。
    assert checks["唐山南湖·丹凤朝阳广场"] == {"column": 1125, "row": 725, "nights": 10, "radiance": 20.443}
    assert checks["廊坊隆福寺广场"] == {"column": 761, "row": 741, "nights": 10, "radiance": 9.87077}


@pytest.mark.parametrize("lng,lat,quality,nights", [
    (117.72083333, 42.5875, "missing", 0),  # 研究区内 0 个有效夜
    (117.725, 42.58333333, "low", 1),
    (117.72916667, 42.58333333, "low", 2),
    (117.72916667, 42.59583333, "valid", 3),
    (113.4625, 42.62083333, "outside", None),  # 外接框内，行政轮廓外
    (121.47, 31.23, "outside", None),
    (float("nan"), 39.9, "outside", None),
])
def test_quality_flags(lng, lat, quality, nights):
    result = nl.sample(lng, lat)
    assert result["quality"] == quality and result["nights"] == nights
    if not nights:
        assert result["radiance"] is None


def test_grid_edges_do_not_average_adjacent_cells():
    boundary = 117.725 + 0.5 / 240
    assert nl.sample(boundary - 1e-8, 42.58333333)["nights"] == 1
    assert nl.sample(boundary + 1e-8, 42.58333333)["nights"] == 2


@pytest.mark.parametrize("attribute", ["MANIFEST", "RASTER", "IMAGE"])
def test_missing_damaged_and_restored_files(tmp_path, monkeypatch, attribute):
    original = getattr(nl, attribute)
    copy = tmp_path / original.name
    monkeypatch.setattr(nl, attribute, copy)
    for content in (None, b"partially written"):
        if content:
            copy.write_bytes(content)
        info = nl.metadata()
        point = nl.sample(115.50, 39.98)
        assert not info["overlay"]["available"]
        if attribute == "IMAGE":
            assert info["available"] and point["quality"] == "valid"
        else:
            assert not info["available"] and point["quality"] == "unavailable"
            assert point["radiance"] is None
    copy.write_bytes(original.read_bytes())
    assert nl.metadata()["overlay"]["available"]
    assert nl.sample(115.50, 39.98)["radiance"] == 0.46729
