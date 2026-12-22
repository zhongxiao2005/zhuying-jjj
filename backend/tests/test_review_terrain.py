"""只使用合成站位、候选坐标与剖面。测试不读组员文件，不改机位库。"""

from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

from app import field_notes, profiles
from app.review_terrain import check_terrain


VALUES = dict(distance_m=1500.005, azimuth_deg=88.1234, min_clearance_m=-12.3,
              obstruction_distance_m=321.456)
ORIGIN = dict(lng=116.0, lat=40.0)
GOAL = dict(lng=116.012345, lat=40.001234, name="试验山峰")
SOURCE = "https://example.org/evidence"


@pytest.fixture
def data(monkeypatch):
    item = dict(spot_id=51, name="试验站位", media=[], guide=None,
                station=dict(status="待核实", original=ORIGIN.copy(), proposed={}, source=SOURCE),
                target=dict(status="建议修订", original=dict(lng=116.04, lat=40.025), source=SOURCE,
                            system="WGS84", proposed=GOAL.copy()))
    report = dict(batch="首批", spots=[item], errors=[], warnings=["需核实站位"])
    review = dict(status="待核实", station_note="测试", target_note="测试", access_note="待查",
                  sources=[dict(label="测试", url=SOURCE)], checked="2024-01-01",
                  terrain=dict(**VALUES, candidate_name=GOAL["name"]))
    rows = [dict(spot_id=51, **ORIGIN, reviewed_on="2024-01-02", site_review=review)]
    path = Mock()
    path.read_text.side_effect = lambda **kw: json.dumps(rows)
    monkeypatch.setattr(field_notes, "DATA", path)
    profile = Mock(return_value=dict(**VALUES, status="blocked", missing_count=0, fallback_count=0,
                                     transition_conflict=False))
    monkeypatch.setattr(profiles, "profile", profile)
    return report, item, rows, profile


def test_exact_match_uses_original_station_without_copying_proposals(data):
    report, item, rows, profile = data
    rows[0]["site_review"]["status"] = "有冲突"
    before = deepcopy(report)
    check_terrain(report)
    result = item.pop("terrain_check")
    profile.assert_called_once_with(116.0, 40.0, GOAL["lng"], GOAL["lat"])
    assert result["status"] == "matched" and result["station_conflict"]
    assert result["published"] == result["computed"] == VALUES
    assert str(GOAL["lng"]) not in json.dumps(result)
    assert report == before


@pytest.mark.parametrize("change, status", [
    (dict(distance_m=1500.006), "changed"), (dict(azimuth_deg=88.12), "changed"),
    (dict(min_clearance_m=-33), "changed"), (dict(obstruction_distance_m=330), "changed"),
    (dict(status="likely_clear", min_clearance_m=12, obstruction_distance_m=None), "changed"),
    (dict(status="unknown"), "inconclusive"), (dict(transition_conflict=True), "inconclusive"),
    (dict(missing_count=1), "terrain_unavailable"), (dict(fallback_count=1), "terrain_unavailable"),
])
def test_recompute_requires_usable_terrain_and_exact_values(data, change, status):
    report, item, _, profile = data
    profile.return_value.update(change)
    check_terrain(report)
    assert item["terrain_check"]["status"] == status


@pytest.mark.parametrize("change, status", [
    (dict(status="有冲突"), "target_conflict"),
    (dict(status="无固定目标"), "no_candidate"),
    (dict(proposed={}), "invalid_candidate"),
    (dict(proposed=dict(name="仅改名")), "invalid_candidate"),
    (dict(system="GCJ-02"), "invalid_candidate"),
    (dict(proposed=dict(GOAL, lat=100)), "invalid_candidate"),
    (dict(proposed=dict(GOAL, lng=116.04, lat=40.025)), "invalid_candidate"),
    (dict(proposed=dict(GOAL, name="另一峰")), "target_mismatch"),
])
def test_bad_or_unrelated_target_does_not_compute(data, change, status):
    report, item, _, profile = data
    item["target"].update(change)
    check_terrain(report)
    assert item["terrain_check"]["status"] == status
    profile.assert_not_called()


def test_moved_station_missing_publication_and_broken_catalog(data):
    report, item, rows, profile = data
    for status, update in [
        ("station_moved", lambda: item["station"]["proposed"].update(lat=40.000001)),
        ("station_mismatch", lambda: (item["station"]["proposed"].clear(), rows[0].update(lng=116.1))),
        ("unpublished", rows.clear),
        ("catalog_unavailable", lambda: setattr(field_notes.DATA.read_text, "side_effect", OSError())),
        ("missing_record", lambda: item.update(station=None)),
    ]:
        update()
        check_terrain(report)
        assert item["terrain_check"]["status"] == status
    profile.assert_not_called()


def test_only_relevant_location_errors_prevent_comparison(data):
    report, item, _, profile = data
    for issue, status in [
        ("A1站位 第6行 #51 F列原始值与当前档案不一致，请确认快照版本", "stale_snapshot"),
        ("A2目标 #51 站位与目标重合", "invalid_record"),
        ("A2目标 第6行 机位 ID 不在内置目录", "invalid_record"),
        ("A1站位 第6行 #510 其他机位有问题", "matched"),
        ("B1素材 第9行 #51 仅链接", "matched"),
    ]:
        report["errors"] = [issue]
        check_terrain(report)
        assert item["terrain_check"]["status"] == status
    assert profile.call_count == 2


def test_cli_opt_in_output_and_exit_codes(data, monkeypatch, capsys):
    report, item, _, profile = data
    item["station"]["status"] = "有冲突"
    script = Path(__file__).resolve().parents[2] / "scripts/review_returns.py"
    spec = spec_from_file_location("test_review_cli", script)
    cli = module_from_spec(spec)
    monkeypatch.setattr(sys, "path", sys.path.copy())
    spec.loader.exec_module(cli)
    monkeypatch.setattr(cli, "read_workbook", lambda path: {})
    monkeypatch.setattr(cli, "review", lambda *args: deepcopy(report))

    def run(*flags, code=0):
        monkeypatch.setattr(sys, "argv", [str(script), __file__, *flags])
        assert cli.main() == code
        return capsys.readouterr().out

    assert json.loads(run("--json")) == report
    assert str(GOAL["lng"]) in run()
    profile.assert_not_called()
    text = run("--check-terrain")
    assert "站位有冲突" in text and "估算一致" in text
    assert all(str(GOAL[k]) not in text for k in ("lng", "lat"))
    checked = json.loads(run("--check-terrain", "--json"))
    assert checked["spots"][0].pop("terrain_check")["status"] == "matched"
    assert checked == report
    profile.side_effect = ValueError("无法采样")
    assert "跳过" in run("--check-terrain")
    report["errors"].append("A2目标 #51 资料有误")
    assert "跳过" in run("--check-terrain", code=1)
    monkeypatch.setattr(cli, "read_workbook", Mock(side_effect=ValueError("工作簿不可读")))
    assert "工作簿不可读" in run("--check-terrain", code=2)
