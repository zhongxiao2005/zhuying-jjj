"""按回填表列字母构造纯内存样本，不读取组员文件，也不访问数据库或网络。"""

import json
from pathlib import Path

import pytest

from app.review_returns import _inside, review


DATA = Path(__file__).resolve().parents[2] / "data"
FIRST = {9, 1, 2, 16, 18}
SECOND = {3, 5, 8, 10, 12}
DATE = "2026-01-01"
SOURCE = "https://example.org"


def template(*filled):
    spots = json.loads((DATA / "spots.json").read_text(encoding="utf-8"))
    peaks = {p["id"]: p for p in json.loads((DATA / "peaks.json").read_text(encoding="utf-8"))}
    heights = json.loads((DATA / "horizons.json").read_text(encoding="utf-8"))["spots"]
    sheets = {key: [] for key in ("A1站位", "A2目标", "B1素材", "B2攻略")}

    def add(sheet, **values):
        fields = dict(B=str(sid), C=spot["name"], D=batch, **values)
        sheets[sheet].append((len(sheets[sheet]) + 6, fields))
        return fields

    # 使用机位编号顺序，防止审核逻辑依赖默认的批次行序。
    for spot in spots:
        sid = spot["id"]
        batch = "首批" if sid in FIRST else "第二批" if sid in SECOND else "第三批"
        peak = peaks.get(spot["target_peak_id"], {})
        a1 = add("A1站位", E=spot["region"], F=spot["lng"], G=spot["lat"], H=spot["elevation"],
                 I=heights[str(sid)]["dem_elevation"], J="未开始")
        a2 = add("A2目标", E=peak.get("name", "未设置"), F=peak.get("lng"), G=peak.get("lat"), H="未开始")
        b2 = add("B2攻略", E="、".join(spot["themes"]), F="未开始")
        for code in ("P01", "P02", "P03", "V01"):
            media = add("B1素材", E=f"{sid:02}_{code}", F="照片" if code.startswith("P") else "全景")
            if batch in filled and code in ("P01", "V01"):
                media.update(H="未找到", I=f"{spot['name']} {media['F']} 检索记录",
                             U=DATE, V="检索公开图库，未找到可核验的原拍摄点")
        if batch in filled:
            a1.update(J="待核实", Q=SOURCE, R=DATE, T="尚缺真实站位证据")
            a2.update(H="待核实", N=SOURCE, O=DATE, P="目标待核，不能直接使用示意坐标")
            b2.update(F="待核实", P=SOURCE, Q=DATE, R="路线及开放时间尚未核实")
    return sheets


def row(sheets, sheet, sid=9):
    return next(fields for _, fields in sheets[sheet] if fields["B"] == str(sid))


def test_unfilled_template_is_not_a_review(tmp_path):
    assert review(tmp_path, template())["errors"]


def test_explicit_gaps_are_reported_without_inventing_coordinates(tmp_path):
    report = review(tmp_path, template("首批"))
    assert not report["errors"]
    assert report["warnings"]
    assert {s["spot_id"] for s in report["spots"]} == FIRST
    for spot in report["spots"]:
        assert spot["station"]["proposed"] == spot["target"]["proposed"] == {}
        assert spot["guide"]["status"] == "待核实"
        assert [m["id"] for m in spot["media"]] == [f"{spot['spot_id']:02}_{code}" for code in ("P01", "V01")]


def test_cumulative_workbook_reports_only_requested_batch(tmp_path):
    sheets = template("首批", "第二批")
    for batch, expected in (("首批", FIRST), ("第二批", SECOND)):
        report = review(tmp_path, sheets, batch=batch)
        assert not report["errors"]
        assert {s["spot_id"] for s in report["spots"]} == expected


@pytest.mark.parametrize("sheet", ["A1站位", "A2目标", "B1素材", "B2攻略"])
@pytest.mark.parametrize("problem", ["missing", "duplicate", "name", "batch"])
def test_table_integrity(tmp_path, sheet, problem):
    sheets = template("首批")
    record = row(sheets, sheet)
    if problem == "missing":
        sheets[sheet] = [(i, r) for i, r in sheets[sheet] if r is not record]
    elif problem == "duplicate":
        sheets[sheet].append((len(sheets[sheet]) + 6, record.copy()))
    elif problem == "name":
        record["C"] = "错配的机位名称"
    else:
        record["D"] = "第三批"
    assert review(tmp_path, sheets)["errors"]


@pytest.mark.parametrize("sheet,source", [("A1站位", "Q"), ("A2目标", "N")])
def test_missing_evidence(tmp_path, sheet, source):
    sheets = template("首批")
    row(sheets, sheet)[source] = None
    assert review(tmp_path, sheets)["errors"]


@pytest.mark.parametrize("sheet,col", [("A1站位", "F"), ("A2目标", "G"), ("B2攻略", "E")])
def test_stale_snapshot_cannot_overwrite_current_catalog(tmp_path, sheet, col):
    sheets = template("首批")
    row(sheets, sheet)[col] = "已过期的快照"
    assert review(tmp_path, sheets)["errors"]


@pytest.mark.parametrize("sheet,col", [("A1站位", "R"), ("A2目标", "O"), ("B1素材", "U"), ("B2攻略", "Q")])
def test_future_review_date(tmp_path, sheet, col):
    sheets = template("首批")
    row(sheets, sheet)[col] = "2099-01-01"
    assert review(tmp_path, sheets)["errors"]


@pytest.mark.parametrize("sheet,col,value", [
    ("A1站位", "R", "2025-W01-1"), ("A2目标", "O", "20251231"),
    ("B1素材", "U", 20250102), ("B1素材", "N", "20250102"), ("B2攻略", "Q", "20251231"),
])
def test_dates_require_iso_calendar_form(tmp_path, sheet, col, value):
    sheets = template("首批")
    row(sheets, sheet)[col] = value
    assert any("YYYY-MM-DD" in issue for issue in review(tmp_path, sheets)["errors"])


def test_photo_must_not_postdate_review(tmp_path):
    sheets = template("首批")
    media = row(sheets, "B1素材")
    media.update(N="2025-12-29", U="2025-01-02")
    assert any("拍摄日期" in issue for issue in review(tmp_path, sheets)["errors"])
    media["U"] = "2025-12-29"
    assert not review(tmp_path, sheets)["errors"]


def test_station_and_target_boundary_includes_hole_edges():
    outer = [(0, 0), (4, 0), (4, 4), (0, 4), (0, 0)]
    hole = [(1, 1), (1, 2), (2, 2), (2, 1), (1, 1)]
    for polygon in ([outer, hole], [outer[::-1], hole[::-1]]):
        for point in [(4, 4), (4, 2), (3, 0), (1, 2), (1.5, 1), (2, 1.5), (0.5, 1.5)]:
            assert _inside(*point, [polygon])
        for point in [(4.000001, 2), (3, -0.000001), (1.5, 1.000001), (1.5, 1.5)]:
            assert not _inside(*point, [polygon])


@pytest.mark.parametrize("sid,lng,lat,crosses", [
    (9, 116.4, 39.9, True), (9, 114.9, 39.98, False),
    (18, 116.4, 39.9, True), (18, 117.2, 39.1, False),
    (1, 117.223901, 40.375538, False), (1, 116.677922, 40.9734, True),
    (18, 117.805291, 39.373299, False), (18, 117.062, 38.635708, False),
    (18, 117.692204, 39.357959, False), (18, 117.692205, 39.357959, True),
    (9, 118.050864, 39.200112, False), (9, 118.640005, 39.042306, False),
])
def test_station_across_region_warns_without_rejecting(tmp_path, sid, lng, lat, crosses):
    sheets = template("首批")
    row(sheets, "A1站位", sid).update(J="建议修订", K="测试站位", L="WGS84",
                                      M="测试原始坐标", N=lng, O=lat, S="中")
    report = review(tmp_path, sheets)
    assert not report["errors"]
    assert any("跨省市" in w for w in report["warnings"]) == crosses


def test_target_just_outside_boundary_is_rejected(tmp_path):
    sheets = template("首批")
    target = row(sheets, "A2目标")
    target.update(H="建议修订", J="WGS84", K="原始坐标", L=118.050864, M=39.200112)
    assert not review(tmp_path, sheets)["errors"]
    target["M"] = 39.200111
    assert any("示意边界内" in error for error in review(tmp_path, sheets)["errors"])


@pytest.mark.parametrize("goal,expected", [(None, True), ((115.37, 40.005), True), ((115.38, 40.005), False)])
def test_check_both_original_and_shifted_station_for_demo_target(tmp_path, goal, expected):
    sheets = template("首批")
    row(sheets, "A1站位").update(J="建议修订", K="测试站位", L="WGS84",
                                 M="测试原始坐标", N=115.33, O=39.98, S="高")
    target = row(sheets, "A2目标")
    target["H"] = "保留原值"
    if goal:
        target.update(H="建议修订", J="WGS84", K="测试原始坐标", L=goal[0], M=goal[1])
    report = review(tmp_path, sheets)
    assert not report["errors"]
    assert any("演示偏移" in w for w in report["warnings"]) == expected


def test_photo_search_does_not_count_as_panorama_search(tmp_path):
    sheets = template("首批")
    pano = next(r for _, r in sheets["B1素材"] if r["E"] == "09_V01")
    for key in ("H", "I", "U", "V"):
        pano[key] = None
    assert review(tmp_path, sheets)["errors"]


def test_reject_target_identical_to_station(tmp_path):
    sheets = template("首批")
    station = row(sheets, "A1站位")
    target = row(sheets, "A2目标")
    target.update(H="建议修订", I=target["E"], J="WGS84", K="原始坐标", L=station["F"], M=station["G"])
    assert review(tmp_path, sheets)["errors"]


@pytest.mark.parametrize("sheet", ["A1站位", "A2目标"])
@pytest.mark.parametrize("problem", ["incomplete", "outside", "non_wgs84", "keep_changed"])
def test_coordinate_evidence(tmp_path, sheet, problem):
    sheets = template("首批")
    item = row(sheets, sheet)
    if sheet == "A1站位":
        status, system, lng, lat = "J", "L", "N", "O"
        item.update(K="仅用于审核测试的站位", M="原始 WGS84 坐标", S="中")
    else:
        status, system, lng, lat = "H", "J", "L", "M"
        item.update(I=item["E"], K="原始 WGS84 坐标")
    item.update({status: "建议修订", system: "WGS84", lng: item["F"] + 0.001, lat: item["G"] + 0.001})
    # 正常建议先通过，确保坏样本失败不是因为其他无关列漏填。
    assert not review(tmp_path, sheets)["errors"]
    if problem == "incomplete":
        item[lat] = None
    elif problem == "outside":
        item[lng] = 110.0
    elif problem == "non_wgs84":
        item[system] = "GCJ-02"
    else:
        item[status] = "保留原值"
    assert review(tmp_path, sheets)["errors"]
