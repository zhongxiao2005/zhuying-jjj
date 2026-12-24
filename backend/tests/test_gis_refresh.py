"""核验本地成品和来源绑定。运行不依赖联网或 GIS 预处理包。"""
from collections import Counter
from hashlib import sha256
import json

from app import gis_reference as gis, nightlights
from seed import target_rows


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def test_eox_archive():
    folder = gis.DATA.parent / "frontend/public/terrain"
    info = read(folder / "eox-2025.json")
    archive = (folder / "eox-2025.bin").read_bytes()
    assert info["year"] == 2025 and sha256(archive).hexdigest() == info["sha256"]
    start = 4 + int.from_bytes(archive[:4], "little")
    index = json.loads(archive[4:start])
    assert Counter(key.split("/")[0] for key in index) == {"8": 42, "12": 66}
    assert index.keys() == info["tiles"].keys()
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
    assert sha256((frontend / "src/preview/regions.json").read_bytes()).hexdigest() == info["mask_sha256"]
    assert info["crs"] == "EPSG:3857" and info["day"] in info["source"]
    assert 0 < info["pixels"] * .995 <= info["valid"] <= info["pixels"]
    (w, n), (e, top), (east, s), (west, bottom) = info["coordinates"]
    assert w == west < east == e and n == top > bottom == s
    assert all(w < p["lng"] < e and s < p["lat"] < n for p in read(gis.DATA / "spots.json"))


def test_public_surface_requires_exact_spot():
    spots = read(gis.DATA / "spots.json")
    assert len(spots) == 29
    for spot in spots:
        point = dict(spot)
        gis.add_references(point)
        assert -100 < point["surface_reference"]["meters"] < 3000
        for change in ({"is_custom": True}, {"temporary": True}, {"lng": spot["lng"] + .001}):
            moved = {**spot, **change}
            gis.add_references(moved)
            assert "surface_reference" not in moved


def test_target_references_hide_placeholders():
    targets = list(target_rows())
    assert len(targets) == 26
    pending = set()
    for target in targets:
        peak = dict(target, approximate=True)
        gis.add_references({"target_peak": peak})
        assert peak["approximate"]
        if "reference" in peak:
            assert peak["reference"]["url"].startswith(("https://www.wikidata.org/wiki/",
                                                        "https://www.openstreetmap.org/"))
            assert peak["elevation_basis"] == "GLO-30 DSM"
            assert peak["elevation"] is not None
        else:
            assert peak["status"] == "待核实"
            assert peak["lng"] is peak["lat"] is peak["elevation"] is None
            pending.add(peak["id"])
    assert pending == {4, 5, 10, 13, 20, 24, 29}


def test_zone_statistics_bound_to_raster_and_definition(monkeypatch):
    info = nightlights.metadata()
    for suffix in ("-sources.json", "-checks.json"):
        path = nightlights.DATA / (nightlights.NAME + suffix)
        assert sha256(path.read_bytes()).hexdigest() == info["sha256"][path.name]
    zones = gis.zone_stats()
    assert len(zones) == 7 and zones[1]["median"] == 21.12
    assert all(0 < z["usable"] <= z["cells"] and z["period"] == "2025-12" for z in zones.values())
    original = gis._read
    definitions = read(gis.DATA / "zones.json")
    definitions[0]["km"] += 1
    monkeypatch.setattr(gis, "_read", lambda p, d: definitions if p.name == "zones.json" else original(p, d))
    assert set(gis.zone_stats()) == set(zones) - {definitions[0]["id"]}
    info["sha256"][nightlights.RASTER.name] = "mismatch"
    monkeypatch.setattr(nightlights, "metadata", lambda: info)
    assert not gis.zone_stats()
