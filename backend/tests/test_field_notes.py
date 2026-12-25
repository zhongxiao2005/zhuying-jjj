"""校验发布素材。模拟资料只在临时目录中使用。"""

import hashlib
import json
import os

import pytest
from PIL import Image

from app import field_notes as notes, spatial
from test_api import client, read


SPOT = {"id": 9, "lng": 114.83, "lat": 39.98, "is_custom": False}
REF = "https://example.org/reference"
PEAK = {"id": 109, "name": "测试目标", "lng": 114.85, "lat": 39.99}
TARGET = dict(PEAK, source=REF, station_source="https://example.org/station", checked="2025-01-01")
PAIRED = dict(SPOT, elevation=100, target_peak_id=PEAK["id"], target_peak=dict(PEAK, approximate=True))
GUIDE = {
    "themes": "日出、云海", "seasons": "未知", "light": "测试光线", "composition": "测试构图",
    "lens": "试用广角", "exposure": "未知", "difficulty": "未知", "access": "未知",
    "precautions": "待核实", "source": REF, "checked": "2025-01-01",
}
ATTRIBUTION = {"author": "测试署名", "license": "测试许可", "licenseUrl": "https://example.org/license"}
PHOTO = {
    **ATTRIBUTION, "id": "09_P01", "src": "/photos/09_P01.jpg", "url": REF,
    "relation": "同景区", "scope": "测试参考", "title": "照片一",
}
PANO = {
    **ATTRIBUTION, "id": "09_V01", "url": "/panoramas/09_V01.jpg", "source": REF,
    "relation": "同站位", "width": 8192, "height": 4096, "u": 0.5, "pitch": -3, "heading": None,
}
ONLINE = {
    "title": "景区入口", "url": "https://www.720yun.com/t/test123?scene_id=125",
    "relation": "周边参考", "author": "测试作者", "checked": "2025-01-01", "note": "未确认与站位一致",
}
WARNING = dict(candidate_name="参考峰", distance_m=900, azimuth_deg=120,
               min_clearance_m=-16, obstruction_distance_m=650)
REVIEW = dict(status="待核实", station_note="位置未核实", target_note="目标未核实",
              access_note="需核对开放范围", checked="2025-01-01", terrain=WARNING,
              sources=[{"label": "参考", "url": REF}])


def entry(**fields):
    return {"spot_id": 9, "lng": SPOT["lng"], "lat": SPOT["lat"], "reviewed_on": "2025-01-02", **fields}


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    monkeypatch.setattr(notes, "DATA", tmp_path / "field-notes.json")
    monkeypatch.setattr(notes, "PUBLIC", tmp_path / "public")
    for path in ("photos/09_P01.jpg", "photos/09_P02.webp", "panoramas/09_V01.jpg"):
        f = notes.PUBLIC / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"fixture")  # 正式图像解码由 V21 验证，API 不读取图片内容。

    def write(*records):
        notes.DATA.write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")

    return write


def test_repository_catalog_only_includes_existing_sites_and_files():
    public = json.loads((notes.DATA.parent / "spots.json").read_text(encoding="utf-8"))
    targets = json.loads((notes.DATA.parent / "peaks.json").read_text(encoding="utf-8"))
    peaks = {p["id"]: p for p in targets}
    stations = {s["id"]: s for s in public}
    records = notes.index_notes(json.loads(notes.DATA.read_text(encoding="utf-8")))
    for sid, row in records.items():
        spot = stations[sid]
        paired = dict(spot, target_peak=peaks.get(spot.get("target_peak_id")))
        expected = row.model_dump(exclude={"target"} if row.target is None else set())
        # 无指定目标时没有剖面，不能序列化为表示候选目标冲突的显式 null。
        if sid in (30, 31):
            assert "terrain" not in row.site_review.model_fields_set
            expected["site_review"].pop("terrain")
        assert notes.for_spot(paired) == expected


def test_online_catalog_and_scenery_guides_do_not_claim_verified_camera_positions():
    records = notes.index_notes(json.loads(notes.DATA.read_text(encoding="utf-8")))
    online = {sid: row.online_panorama for sid, row in records.items() if row.online_panorama}
    assert online.keys() == set(range(1, 27)) | {30, 31}
    assert len({item.url for item in online.values()}) == 28
    assert online[19].url.endswith("/vr/101/199/?startscene=scene1012")
    assert "鸟瞰" in online[19].note
    scenery = {6, 10, 13, 17, 22, 25}
    mapped = {30, 31}
    assert {sid for sid, row in records.items() if row.guide} == scenery | mapped | {1, 2, 9, 16, 18}
    for sid in scenery | mapped:
        row = records[sid]
        assert row.guide.access is None and row.guide.difficulty == "未知"
        assert row.guide.source_label and row.guide.source.startswith("https://")
        assert row.target is None and row.panorama is None
        if sid in mapped:
            assert row.site_review.status == "待核实"
            assert not row.photos and row.online_panorama
            assert any(s.url.startswith("https://www.openstreetmap.org/node/") for s in row.site_review.sources)
        else:
            assert row.site_review is None


def test_first_batch_reference_photos_and_attribution():
    folder = notes.PUBLIC / "photos"
    records = notes.index_notes(json.loads(notes.DATA.read_text(encoding="utf-8")))
    manifest = dict(line.split("  ")[::-1] for line in
                    (folder / "field-photos.sha256").read_text(encoding="utf-8").splitlines())
    credits = (folder / "CREDITS.md").read_text(encoding="utf-8")
    digests = set()
    for sid in (9, 1, 2, 16, 18):
        record = records[sid]
        photos = {p.id: p for p in record.photos}
        for n in ("02", "03"):
            p = photos[f"{sid:02d}_P{n}"]
            assert p.relation in ("同景区", "周边参考")
            path = notes.PUBLIC / p.src.lstrip("/")
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            assert digest == manifest[path.name] and digest not in digests
            digests.add(digest)
            credit = next(line for line in credits.splitlines() if path.name in line)
            assert all(value in credit for value in (p.author, p.license, p.licenseUrl))
            assert p.url.startswith("https://commons.wikimedia.org/wiki/File:")
            with Image.open(path) as image:
                assert image.width * image.height <= 72_000_000
                if sid == 9:
                    assert image.width == 3840
                image.load()


def test_verified_target_only_enables_exact_station_and_peak(catalog):
    catalog(entry(target=TARGET))
    data = spatial.feature(PAIRED)["properties"]
    assert data["target_peak"]["approximate"] is False
    assert data["field_notes"]["target"] == TARGET
    assert PAIRED["target_peak"]["approximate"] is True
    for changed in ({"lng": 114.830001}, {"lat": 39.980001}, {"id": 8},
                    {"temporary": True}, {"is_custom": True}, {"target_peak_id": 7}):
        props = spatial.feature(PAIRED | changed)["properties"]
        assert "field_notes" not in props and props["target_peak"]["approximate"] is True
    assert notes.for_spot(SPOT) is None


def test_approved_target_has_priority_over_gis_reference(catalog):
    # 9 号机位已有候选参考点。模拟后来核准了同一目标的另一组精确坐标。
    peak = dict(PEAK, id=9, name="小五台东台")
    target = dict(TARGET, **peak)
    catalog(entry(target=target))
    spot = dict(PAIRED, name="小五台山", target_peak_id=9, target_peak=dict(peak, elevation=2882))
    fields = spatial.feature(spot)["properties"]
    assert fields["field_notes"]["target"] == target
    assert fields["target_peak"] == dict(peak, elevation=2882, approximate=False)
    assert fields["surface_reference"]["meters"] != 2882


@pytest.mark.parametrize("change", [
    {"id": 29}, {"name": "另一个目标"}, {"lng": 114.850001}, {"lat": 39.990001},
])
def test_mismatched_database_target_keeps_guide_and_photos(catalog, change):
    catalog(entry(guide=GUIDE, photos=[PHOTO], target=TARGET))
    spot = dict(PAIRED, target_peak=PEAK | change)
    data = spatial.feature(spot)["properties"]
    assert data["target_peak"]["approximate"] is True
    assert "target" not in data["field_notes"]
    assert data["field_notes"]["guide"]["source"] == REF
    assert data["field_notes"]["photos"][0]["id"] == PHOTO["id"]


@pytest.mark.parametrize("change", [
    {"lng": 114.87, "lat": 40.005}, {"lng": SPOT["lng"], "lat": SPOT["lat"]},
    {"station_source": "证据/站位.jpg"}, {"source": "http://localhost/target"},
    {"checked": "2025-01-03"}, {"checked": "2025-02-30"},
])
def test_demo_or_invalid_sources_cannot_enable_even_matching_target(catalog, change):
    target = TARGET | change
    record = entry(guide=GUIDE, target=target)
    with pytest.raises(ValueError):
        notes.index_notes([record])
    catalog(record)
    peak = {key: target[key] for key in PEAK}
    props = spatial.feature(dict(PAIRED, target_peak=peak))["properties"]
    assert props["target_peak"]["approximate"] is True
    assert "target" not in props["field_notes"] and props["field_notes"]["guide"]["source"] == REF


def test_moving_station_does_not_verify_old_generated_coordinates(catalog):
    old = dict(TARGET, id=9, lng=114.87, lat=40.005)
    revised = entry(lng=114.82, target=old)
    catalog(revised)
    peak = {key: old[key] for key in PEAK}
    spot = dict(PAIRED, lng=114.82, target_peak_id=9, target_peak=peak)
    props = spatial.feature(spot)["properties"]
    assert props["target_peak"]["approximate"] is True and "field_notes" not in props
    with pytest.raises(ValueError):
        notes.index_notes([revised])
    with pytest.raises(ValueError):
        notes.index_notes([entry(lng=114.82, target=dict(TARGET, lng=114.86, lat=40.005))])


def test_list_detail_nearby_share_only_reviewed_data(client, catalog):
    second = dict(PHOTO, id="09_P02", src="/photos/09_P02.webp", title="照片二",
                  distance_km=0.3, date="2024-02-29", settings="1/200 s", group="A")
    catalog(entry(guide=GUIDE, photos=[PHOTO, second], panorama=PANO))
    expected = notes.for_spot(SPOT)
    assert expected["guide"]["source"] == REF and expected["panorama"]["heading"] is None
    assert [p["distance_km"] for p in expected["photos"]] == [None, 0.3]
    assert [p["date"] for p in expected["photos"]] == [None, "2024-02-29"]
    assert read(client, "spots/9")["properties"]["field_notes"] == expected
    for collection in (read(client, "spots"), read(client, "spots/1/nearby", radius_km=200)):
        with_notes = {f["id"]: f["properties"]["field_notes"]
                      for f in collection["features"] if "field_notes" in f["properties"]}
        assert with_notes == {9: expected}


def test_guide_sources_roundtrip_and_validation(catalog):
    second = {"url": "https://example.org/notice", "label": "开放公告"}
    guide = dict(GUIDE, source_label="景区资料", additional_sources=[second])
    catalog(entry(guide=guide))
    saved = notes.for_spot(SPOT)["guide"]
    assert saved["source"] == REF
    assert saved["source_label"] == "景区资料"
    assert saved["additional_sources"] == [second]
    for invalid in ([dict(second, url=REF)], [second, second], [dict(second, label=" ")],
                    [dict(second, url="http://127.0.0.1:5173/")], [dict(second, url="file:///a")]):
        with pytest.raises(ValueError):
            notes.index_notes([entry(guide=dict(guide, additional_sources=invalid))])


def test_pending_review_never_enables_a_verified_target(catalog):
    both = entry(site_review=REVIEW, target=TARGET, photos=[PHOTO])
    with pytest.raises(ValueError):
        notes.index_notes([both])
    catalog(both)
    props = spatial.feature(PAIRED)["properties"]
    assert props["target_peak"]["approximate"] is True
    assert "target" not in props["field_notes"]
    assert props["field_notes"]["site_review"] == REVIEW
    assert props["field_notes"]["photos"][0]["id"] == PHOTO["id"]
    assert notes.for_spot(PAIRED | {"lat": 39.979999}) is None
    catalog(entry(site_review=REVIEW | {"terrain": None}))
    assert notes.for_spot(SPOT)["site_review"]["terrain"] is None
    catalog(entry(site_review={k: v for k, v in REVIEW.items() if k != "terrain"}))
    assert "terrain" not in notes.for_spot(SPOT)["site_review"]


@pytest.mark.parametrize("change", [
    {"status": "已核实"}, {"checked": "2025-01-03"}, {"sources": []},
    {"terrain": WARNING | {"lng": 114, "lat": 40}},
    {"terrain": WARNING | {"azimuth_deg": 360}},
    {"terrain": WARNING | {"min_clearance_m": 1}},
    {"terrain": WARNING | {"min_clearance_m": -1}},
    {"terrain": WARNING | {"min_clearance_m": -5}},
    {"terrain": WARNING | {"obstruction_distance_m": 900}},
])
def test_bad_terrain_note_does_not_remove_photos_or_enable_target(catalog, change):
    row = entry(site_review=REVIEW | change, photos=[PHOTO])
    with pytest.raises(ValueError):
        notes.index_notes([row])
    catalog(row)
    data = notes.for_spot(SPOT)
    assert data["photos"][0]["id"] == PHOTO["id"]
    assert "target" not in data
    if "terrain" in change:
        assert data["site_review"] == {k: v for k, v in REVIEW.items() if k != "terrain"}
    else:
        assert data["site_review"] is None


@pytest.mark.parametrize("broken", [
    None, {"id": []}, dict(PHOTO, src=""), dict(PHOTO, license="待授权"), dict(PHOTO, id=" 08_P01 "),
])
def test_one_broken_file_does_not_disable_site_warnings(catalog, broken):
    other = dict(PHOTO, id="09_P02", src="/photos/09_P02.webp")
    row = entry(photos=[broken, other], panorama=dict(PANO, height=1), site_review=REVIEW,
                guide=GUIDE, online_panorama=ONLINE)
    with pytest.raises(ValueError):
        notes.index_notes([row])
    catalog(row)
    data = notes.for_spot(SPOT)
    assert data["panorama"] is None and data["online_panorama"] == ONLINE
    assert [p["id"] for p in data["photos"]] == ["09_P02"]
    assert data["site_review"] == REVIEW and data["guide"]["access"] == GUIDE["access"]


def test_duplicate_attachment_and_invalid_identity_do_not_fall_back_to_first(catalog):
    other = dict(PHOTO, id="09_P02", src="/photos/09_P02.webp")
    row = entry(photos=[PHOTO, dict(PHOTO, id=" 09_P01 ", author="另一署名"), other], site_review=REVIEW)
    catalog(row)
    assert [p["id"] for p in notes.for_spot(SPOT)["photos"]] == ["09_P02"]
    for changes in ({"spot_id": "9"}, {"lng": None}, {"reviewed_on": "invalid"}, {"extra": True}):
        assert not notes.index_notes([row | changes], strict=False)
    catalog(entry(photos="bad", guide=GUIDE))
    assert notes.for_spot(SPOT)["photos"] == []


def test_batch_review_preserves_database_geometry_and_hides_placeholders(client):
    from app.db import cursor

    originals = {s["id"]: s for s in json.loads((notes.DATA.parent / "spots.json").read_text(encoding="utf-8"))}
    peaks = {p["id"]: p for p in json.loads((notes.DATA.parent / "peaks.json").read_text(encoding="utf-8"))}
    with cursor() as cur:
        cur.execute("SELECT id, name, ST_X(geom) AS lng, ST_Y(geom) AS lat, ST_Z(geom) AS z, elevation FROM target_peaks")
        rows = cur.fetchall()
    assert len(rows) == len(peaks)
    for row in rows:
        original = peaks[row["id"]]
        assert row["z"] == original["elevation"]
        assert all(row[k] == original[k] for k in ("name", "lng", "lat", "elevation"))
    features = {f["id"]: f for f in read(client, "spots")["features"]}
    for sid in (9, 1, 2, 16, 18):
        spot = originals[sid]
        props = features[sid]["properties"]
        assert features[sid]["geometry"]["coordinates"] == [spot["lng"], spot["lat"], spot["elevation"]]
        peak = peaks[spot["target_peak_id"]]
        assert props["target_peak"]["approximate"] is True
        for key in ("id", "name"):
            assert props["target_peak"][key] == peak[key]
        for key in ("lng", "lat", "elevation"):
            assert props["target_peak"][key] is None
        assert props["target_peak"]["reference"]["url"].startswith("https://")
        data = props["field_notes"]
        assert "target" not in data and data["panorama"] is None
        assert data["site_review"]["status"] == ("有冲突" if sid == 2 else "待核实")
        assert (data["site_review"]["terrain"] is None) == (sid == 16)


def test_online_reference_does_not_enable_station_panorama(catalog):
    catalog(entry(online_panorama=ONLINE))
    data = notes.for_spot(SPOT)
    assert data["online_panorama"] == ONLINE
    assert data["panorama"] is None and "target" not in data
    assert notes.for_spot(SPOT | {"lng": 114.83001}) is None
    assert notes.for_spot(SPOT | {"is_custom": True}) is None


@pytest.mark.parametrize("change", [
    {"url": "https://www.720yun.com.example.org/vr/x"},
    {"url": "https://www.720yun.com/vr/x?next=https://example.org"},
    {"url": "http://www.720yun.com/vr/x"}, {"url": "https://www.720yun.com/t/../a"},
    {"url": "https://www.720yun.com/vr/x#part"}, {"url": "http://localhost/"},
    {"url": ONLINE["url"] + "\n"}, {"url": " " + ONLINE["url"]},
    {"url": "https://www.skypixel.com.example.org/photo360s/abc"},
    {"url": "https://www.skypixel.com/photo360s/abc?url=https://example.org"},
    {"url": "https://www.skypixel.com/photo360s/../other"},
    {"url": "https://www.skypixel.com/videos/abc"},
    {"url": "https://foo.wasee.com/wt/f683ew1y5"},
    {"url": "https://9kvr.cn/tour/index?id=6781df12e00fd38&next=other"},
    {"url": "https://www.qkk.cn/vr/101/199/?startscene=scene1012&extra=1"},
    {"url": "https://www.qkk.cn/vr/101/199/?startscene=other"},
    {"relation": "同站位"}, {"checked": "2025-01-03"},
])
def test_bad_external_reference_isolated(catalog, change):
    row = entry(online_panorama=ONLINE | change, photos=[PHOTO], guide=GUIDE)
    with pytest.raises(ValueError):
        notes.index_notes([row])
    catalog(row)
    data = notes.for_spot(SPOT)
    assert data["online_panorama"] is None and data["guide"]["source"] == REF
    assert data["photos"][0]["id"] == PHOTO["id"]


def test_replaced_panorama_with_same_timestamp_and_size(catalog):
    catalog(entry(online_panorama=ONLINE))
    before = notes.DATA.stat()
    assert notes.for_spot(SPOT)["online_panorama"]["url"] == ONLINE["url"]

    replacement = ONLINE["url"].replace("test123", "test456")
    catalog(entry(online_panorama={**ONLINE, "url": replacement}))
    os.utime(notes.DATA, ns=(before.st_atime_ns, before.st_mtime_ns))
    after = notes.DATA.stat()
    assert (after.st_mtime_ns, after.st_size) == (before.st_mtime_ns, before.st_size)
    assert notes.for_spot(SPOT)["online_panorama"]["url"] == replacement


def test_requires_precise_site_in_current_catalog(catalog):
    catalog(entry(guide=GUIDE))
    for changed in ({"id": 8}, {"id": -9}, {"id": 1000}, {"id": True}, {"is_custom": True},
                    {"temporary": True}, {"lng": 114.830001}, {"lat": None}):
        assert notes.for_spot(SPOT | changed) is None
    one = notes.for_spot(SPOT)
    one["guide"]["exposure"] = "改写返回值"
    assert notes.for_spot(SPOT)["guide"]["exposure"] == GUIDE["exposure"]


def test_missing_attachments_removed_independently_of_cached_metadata(catalog):
    catalog(entry(photos=[PHOTO], panorama=PANO))
    assert notes.for_spot(SPOT)["panorama"]["url"] == PANO["url"]
    (notes.PUBLIC / "panoramas/09_V01.jpg").unlink()
    remaining = notes.for_spot(SPOT)
    assert remaining["panorama"] is None and remaining["photos"][0]["id"] == "09_P01"
    (notes.PUBLIC / "photos/09_P01.jpg").write_bytes(b"")
    assert notes.for_spot(SPOT) is None


@pytest.mark.parametrize("value", [
    "file:///C:/证据", "//example.org/path", "javascript:alert(0)", "http://127.0.0.1",
    "http://[::1]", "http://localhost/a", "http://192.168.1.1", "http://2130706433",
    "https://user@example.org/a", "https://example.org/1\nhttps://example.org/2",
    "https://example.org\\bad", "证据/本地记录.md",
])
def test_only_public_source_links(value):
    for bad in (entry(guide=dict(GUIDE, source=value)), entry(photos=[dict(PHOTO, url=value)]),
                entry(panorama=dict(PANO, source=value)), entry(panorama=dict(PANO, licenseUrl=value))):
        with pytest.raises(ValueError):
            notes.index_notes([bad])


@pytest.mark.parametrize("bad", [
    entry(), entry(guide=GUIDE, reviewed_on="9999-01-01"), entry(guide=dict(GUIDE, status="待复核")),
    entry(guide=dict(GUIDE, checked="2025-01-03")), entry(guide=GUIDE, spot_id=1000),
    entry(photos=[PHOTO, PHOTO]), entry(photos=[dict(PHOTO, id="01_P01")]),
    entry(photos=[dict(PHOTO, relation="同站位", distance_km=0.001)]),
    entry(photos=[dict(PHOTO, distance_km=-1)]), entry(photos=[dict(PHOTO, author="未知")]),
    entry(photos=[dict(PHOTO, src="/photos/../09_P01.jpg")]),
    entry(photos=[dict(PHOTO, src="/photos/09_P01.jpg?x")]),
    entry(photos=[dict(PHOTO, src="https://example.org/photos/09_P01.jpg")]),
    entry(panorama=dict(PANO, relation="同景区")), entry(panorama=dict(PANO, width=4096)),
    entry(panorama=dict(PANO, heading=0)), entry(panorama=dict(PANO, u=float("nan"))),
    entry(panorama=dict(PANO, url="/panoramas/08_V01.jpg")),
    entry(panorama=dict(PANO, id="27_V01", url="/panoramas/27_V01.jpg"), spot_id=27),
])
def test_invalid_records_rejected(bad):
    with pytest.raises(ValueError):
        notes.index_notes([bad])


def test_duplicates_and_bad_entries_do_not_disable_other_spots(catalog):
    bad = entry(guide=GUIDE, spot_id=1)
    catalog(None, bad, bad, entry(guide=GUIDE), entry(spot_id=3, panorama=PANO))
    assert notes.for_spot(SPOT | {"id": 1}) is None
    assert notes.for_spot(SPOT | {"id": 3}) is None
    assert notes.for_spot(SPOT)["guide"]["composition"] == GUIDE["composition"]
    with pytest.raises(ValueError):
        notes.index_notes([bad, bad])
    notes.DATA.write_text("{", encoding="utf-8")
    assert notes.for_spot(SPOT) is None
    notes.DATA.unlink()
    assert notes.for_spot(SPOT) is None
