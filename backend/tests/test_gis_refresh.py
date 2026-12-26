"""核验本地成品和来源绑定。运行不依赖联网或 GIS 预处理包。"""
from collections import Counter
from hashlib import sha256
import json
import math

import pytest

from app import gis_reference as gis, nightlights, spatial


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def test_eox_archive():
    folder = gis.DATA.parent / "frontend/public/terrain"
    info = read(folder / "eox-2025.json")
    archive = (folder / "eox-2025.bin").read_bytes()
    assert info["year"] == 2025 and sha256(archive).hexdigest() == info["sha256"]
    start = 4 + int.from_bytes(archive[:4], "little")
    index = json.loads(archive[4:start])
    assert Counter(key.split("/")[0] for key in index) == {"8": 42, "12": 69}
    assert index.keys() == info["tiles"].keys()
    # 仅核对瓦片总数会漏掉旧包里恰有同样多瓦片、却没覆盖新增机位的情况。
    detailed = set()
    for spot in read(gis.DATA / "spots.json"):
        x = math.floor((spot["lng"] + 180) / 360 * 4096)
        y = math.floor((0.5 - math.asinh(math.tan(math.radians(spot["lat"]))) / math.tau) * 4096)
        # 原始本地包覆盖全部 z8 母块。没有单独 z12 的区域按母块对应位置裁剪。
        assert f"8/{x // 16}/{y // 16}" in index, spot["name"]
        if f"12/{x}/{y}" in index:
            detailed.add(spot["id"])
    assert detailed == {1, 3, 4, 5, 6, 7, 27, 28, 29, 32, 33, 35}
    pos = 0
    for key, (offset, size) in index.items():
        assert offset == pos
        tile = archive[start + offset:start + offset + size]
        assert tile.startswith(b"\xff\xd8") and tile.endswith(b"\xff\xd9")
        assert sha256(tile).hexdigest() == info["tiles"][key]
        pos += size
    assert start + pos == len(archive)


def test_daily_image_matches_regional_mask():
    frontend = gis.DATA.parent / "frontend"
    info = read(frontend / "src/preview/daily.json")
    image = (frontend / "public" / info["url"].lstrip("/")).read_bytes()
    assert sha256(image).hexdigest() == info["sha256"]
    # 原始遥感影像沿用归档时的掩膜；现用北京轮廓独立裁剪，分别核对二者。
    assert info["mask_sha256"] == "66aa356a94919e07a0960179cce20c8ba8c9216a7085c635d0feceff32ebf196"
    mask = frontend / "src/preview/regions.json"
    assert sha256(mask.read_text(encoding="utf8").encode()).hexdigest() == (
        "871f1e34244340049637b223abdd13d64a4f97721b548bd9f7555fc585b6a252"
    )
    assert [f["properties"]["name"] for f in read(mask)["features"]] == ["北京"]
    assert info["crs"] == "EPSG:3857" and info["day"] in info["source"]
    assert 0 < info["pixels"] * .995 <= info["valid"] <= info["pixels"]
    (w, n), (e, top), (east, s), (west, bottom) = info["coordinates"]
    assert w == west < east == e and n == top > bottom == s
    assert all(w < p["lng"] < e and s < p["lat"] < n for p in read(gis.DATA / "spots.json"))


def builtin(sid):
    row = next(s for s in read(gis.DATA / "spots.json") if s["id"] == sid)
    peak = next((p for p in read(gis.DATA / "peaks.json") if p["id"] == row["target_peak_id"]), None)
    return dict(row, is_custom=False, target_peak=peak)


def test_surface_and_target_references_are_independent_of_the_archive():
    source = read(gis.DATA / "surface.json")
    samples = {s["id"]: s["surface_m"] for s in source["samples"]}
    heights = {s["id"]: s["surface_m"] for s in source["targets"]}
    refs = {t["id"]: t for t in read(gis.DATA / "target-references.json")}
    assert samples.keys() == {s["id"] for s in read(gis.DATA / "spots.json")}
    assert len(samples) == len(source["samples"]) and len(refs) == len(heights) == 5
    pending, missing = set(), set()
    for sid, meters in samples.items():
        row = builtin(sid)
        original = dict(row["target_peak"] or {})
        feature = spatial.feature(row)
        assert feature["geometry"]["coordinates"] == [row["lng"], row["lat"], row["elevation"]]
        properties = feature["properties"]
        assert properties["surface_reference"]["meters"] == meters
        assert properties["surface_reference"]["vertical"] == "EGM2008"
        peak = properties["target_peak"]
        if not original:
            assert peak is None
            missing.add(sid)
            continue
        assert row["target_peak"] == original
        assert peak["id"] == row["target_peak_id"] and peak["name"] == original["name"]
        assert peak["approximate"] and peak["status"] == "待核实"
        assert peak["lng"] is peak["lat"] is peak["elevation"] is None
        if peak["id"] not in refs:
            assert "reference" not in peak
            pending.add(peak["id"])
            continue
        ref = peak["reference"]
        target = refs[peak["id"]]
        assert all(ref[k] == v for k, v in target["reference"].items())
        assert (ref["lng"], ref["lat"]) == (target["lng"], target["lat"])
        assert ref["surface_m"] == heights[peak["id"]] and ref["vertical"] == source["vertical"]
        assert ref["url"].startswith(("https://www.wikidata.org/wiki/", "https://www.openstreetmap.org/"))
    assert missing == set(range(32, 53))
    assert pending == {1, 4, 5, 29}


@pytest.mark.parametrize("change", [
    {"is_custom": True}, {"temporary": True}, {"id": 2}, {"name": "其他站位"}, {"lng": 115.501},
])
def test_reference_requires_matching_public_station(change):
    row = builtin(3) | change
    properties = spatial.feature(row)["properties"]
    assert "surface_reference" not in properties
    assert "reference" not in properties["target_peak"]
    assert properties["target_peak"]["lng"] is None


def test_reference_requires_matching_target():
    row = builtin(3)
    for change in ({"target_peak_id": 2}, {"target_peak": row["target_peak"] | {"name": "同名景区"}},
                   {"target_peak": builtin(6)["target_peak"], "target_peak_id": 2}):
        properties = spatial.feature(row | change)["properties"]
        assert "surface_reference" in properties and "reference" not in properties["target_peak"]


@pytest.mark.parametrize("name", ["surface.json", "target-references.json"])
def test_optional_reference_missing_damaged_restored(monkeypatch, tmp_path, name):
    root = gis.DATA
    row = builtin(3)
    for filename in ("spots.json", "surface.json", "target-references.json"):
        if filename != name:
            (tmp_path / filename).write_bytes((root / filename).read_bytes())
    monkeypatch.setattr(gis, "DATA", tmp_path)
    for content in (None, b"invalid", b'{"samples":[{}]}', (root / name).read_bytes().replace(b"115.", b"119.")):
        if content:
            (tmp_path / name).write_bytes(content)
        fields = spatial.feature(row)["properties"]
        peak = fields["target_peak"]
        assert peak["lng"] is peak["lat"] is peak["elevation"] is None
        if name == "surface.json":
            assert "surface_reference" not in fields and "surface_m" not in peak["reference"]
        else:
            assert "surface_reference" in fields and "reference" not in peak
    (tmp_path / name).write_bytes((root / name).read_bytes())
    assert spatial.feature(row)["properties"]["target_peak"]["reference"]["surface_m"] == 1982.1


def test_zone_statistics_match_raster_and_definition(monkeypatch, tmp_path):
    info = nightlights.metadata()
    for suffix in ("-sources.json", "-checks.json"):
        path = nightlights.DATA / (nightlights.NAME + suffix)
        assert sha256(path.read_bytes()).hexdigest() == info["sha256"][path.name]
    zones = gis.zone_stats()
    assert len(zones) == 3 and zones[1]["median"] == 33.662
    assert all(0 < z["usable"] <= z["cells"] and z["period"] == "2025-12" for z in zones.values())
    definitions = read(gis.DATA / "zones.json")
    definitions[0]["km"] += 1
    (tmp_path / "zones.json").write_text(json.dumps(definitions), encoding="utf-8")
    monkeypatch.setattr(gis, "DATA", tmp_path)
    assert set(gis.zone_stats()) == set(zones) - {definitions[0]["id"]}
    info["sha256"][nightlights.RASTER.name] = "mismatch"
    monkeypatch.setattr(nightlights, "metadata", lambda: info)
    assert not gis.zone_stats()
    monkeypatch.setattr(nightlights, "metadata", lambda: {"available": False})
    assert not gis.zone_stats()


def test_zone_statistics_missing_damaged_restored(monkeypatch, tmp_path):
    path = nightlights.DATA / (nightlights.NAME + "-zones.json")
    copy = tmp_path / path.name
    monkeypatch.setattr(nightlights, "DATA", tmp_path)
    assert not gis.zone_stats()
    copy.write_bytes(path.read_bytes().replace(b"33.662", b"99.99"))
    assert not gis.zone_stats()
    copy.write_bytes(path.read_bytes())
    assert gis.zone_stats()[1]["median"] == 33.662
