"""回传材料只读核查。测试数据均在独立临时目录内。"""

import pytest
from PIL import Image

from app.review_media import evidence_error, review_media


def test_evidence_accepts_multiple_sources_without_network(tmp_path, monkeypatch):
    def offline(*args, **kwargs):
        pytest.fail("不应联网查证")

    monkeypatch.setattr("socket.getaddrinfo", offline)
    folder = tmp_path / "证据"
    folder.mkdir()
    (folder / "09 授权.pdf").write_bytes(b"local")
    value = "https://example.org/a?b=1\r\n证据\\09 授权.pdf\nhttp://example.org/c"
    assert evidence_error(tmp_path, value) is None
    assert evidence_error(tmp_path, value + "\n证据/缺失.pdf")


@pytest.mark.parametrize("source", [
    None, 0, "  ", "file:///a", "//example.org/", "javascript:alert(1)", "https://",
    "https://user:password@example.org/", "http://[", "https://example.org:a/",
    "https://example.org/ https://example.org/", "证据/../a", "证据/..\\a", "证据/",
    "证据/C:/tmp/a", "证据/空.pdf", "证据/文件.txt:隐含流", "证据/CON", "素材/图片.jpg",
])
def test_evidence_rejects_malformed_or_outside_files(tmp_path, source):
    (tmp_path / "a").write_bytes(b"outside")
    (tmp_path / "证据").mkdir()
    (tmp_path / "证据" / "空.pdf").touch()
    assert evidence_error(tmp_path, source)


def test_reject_symlink(tmp_path):
    target = tmp_path / "outside"
    target.mkdir()
    (target / "s.txt").write_bytes(b"secret")
    try:
        (tmp_path / "证据").symlink_to(target, target_is_directory=True)
    except OSError:
        pytest.skip("系统未允许创建符号链接")
    assert evidence_error(tmp_path, "证据/s.txt")


def material(**override):
    return {
        "E": "09_P01", "F": "照片", "G": "同景区", "H": "可附文件",
        "I": "https://example.org/9", "J": "作者", "K": "CC0",
        "L": "https://example.org/license", "M": "素材/09/09_P01.jpg", **override,
    }


def test_preallocated_rows_are_optional_but_must_match_station_and_kind(tmp_path):
    assert review_media(tmp_path, 9, {"E": "09_P03", "F": "照片"}) == ([], [])
    assert review_media(tmp_path, 9, {"E": "09_V01", "F": "全景"}) == ([], [])
    for code in ["9_P01", "09_P00", "10_P01", "09_V01", "09_P01.jpg", None]:
        assert review_media(tmp_path, 9, {"E": code, "F": "照片"})[0]
    assert review_media(tmp_path, 9, {"E": "09_P03", "F": "照片", "V": "新增"})[0]


def test_verified_form_is_not_proof_of_same_position_or_panorama(tmp_path):
    folder = tmp_path / "素材" / "09"
    folder.mkdir(parents=True)
    row = material(E="09_V01", F="全景", G="同站位", M="素材\\09\\09_V01.jpg", R=0)
    path = folder / "09_V01.jpg"
    Image.new("RGB", (1024, 512)).save(path)
    original = path.read_bytes()
    errors, warnings = review_media(tmp_path, 9, row)
    assert not errors
    assert any("同站位" in w for w in warnings)
    assert any("2:1" in w for w in warnings)
    assert path.read_bytes() == original
    Image.new("RGB", (1024, 720)).save(path)
    assert any("2:1" in e for e in review_media(tmp_path, 9, row)[0])


def test_attachment_requires_correct_format_location_and_provenance(tmp_path):
    folder = tmp_path / "素材" / "09"
    folder.mkdir(parents=True)
    path = folder / "09_P01.jpg"
    assert review_media(tmp_path, 9, material())[0]
    path.write_bytes(b"not an image")
    assert review_media(tmp_path, 9, material())[0]
    image = Image.new("RGB", (32, 24))
    image.save(path, format="PNG")
    assert review_media(tmp_path, 9, material())[0]
    image.save(path)
    image.save(folder / "09_P02.jpg")
    assert review_media(tmp_path, 9, material()) == ([], [])
    for column in "GIJKLM":
        assert review_media(tmp_path, 9, material(**{column: None}))[0]
    for bad in ["素材/09/09_P02.jpg", "素材/09/../09/09_P01.jpg", str(path),
                "https://example.org/a.jpg"]:
        assert review_media(tmp_path, 9, material(M=bad))[0]
    for distance in [-1, float("nan"), float("inf"), "1 km", True]:
        assert review_media(tmp_path, 9, material(R=distance))[0]


def test_missing_existing_and_link_only_are_not_attachments(tmp_path):
    row = {"E": "09_V01", "F": "全景", "H": "未找到"}
    assert review_media(tmp_path, 9, row)[0]
    row["I"] = "检索示例平台的西台山全景"
    for entry in [row, material(M=None, V="已有，原素材"),
                  material(H="仅链接", K=None, L=None, M=None),
                  material(H="待授权", K=None, L=None, M=None)]:
        errors, warnings = review_media(tmp_path, 9, entry)
        assert not errors and warnings
    for status in ["待授权", "仅链接", "未找到", "未知"]:
        assert review_media(tmp_path, 9, material(H=status))[0]


@pytest.mark.parametrize("relation,distance,conflict", [
    ("同站位", 135, True), ("同站位", 0, False), ("同站位", None, False), ("周边参考", 135, False),
])
def test_same_station_conflicting_distance_requires_review(tmp_path, relation, distance, conflict):
    row = material(E="09_V01", F="全景", G=relation, M=None, R=distance, V="已有")
    errors, warnings = review_media(tmp_path, 9, row)
    assert not errors
    assert any("距站位" in note and "不一致" in note for note in warnings) == conflict
