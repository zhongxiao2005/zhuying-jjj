"""抵达难度仅取自匹配站位的资料。使用隔离库和测试目录。"""

import pytest

from app import field_notes as notes
from app.routers.spots import _access
from test_api import client, read
from test_field_notes import GUIDE, REVIEW, SPOT, catalog, entry


UNKNOWN = {"difficulty": "未知", "basis": "unknown", "score": None}


def test_unconfirmed_sites_have_no_access_score(client):
    for ids in ("1,32,33", "51,52"):
        items = read(client, "spots/compare", ids=ids)["items"]
        assert [item["id"] for item in items] == list(map(int, ids.split(",")))
        for item in items:
            assert item["access"] == UNKNOWN
            assert item["metrics"][4] is None
            assert all(0 <= value <= 100 for value in item["metrics"][:4])


@pytest.mark.parametrize(("level", "score"), [("轻松", 90), ("中等", 60), ("硬核", 30), ("未知", None)])
def test_matched_guide_overrides_archive_only_at_its_own_coordinates(catalog, level, score):
    catalog(entry(guide=dict(GUIDE, difficulty=level)))
    spot = dict(SPOT, difficulty="中等")
    assert _access(spot) == {"difficulty": level, "basis": "guide", "score": score}
    assert _access(dict(spot, lng=114.831)) == {"difficulty": "中等", "basis": "archive", "score": 60}
    assert _access(dict(spot, is_custom=True, difficulty="轻松")) == {
        "difficulty": "轻松", "basis": "custom", "score": 90,
    }


def test_scenery_only_guide_does_not_override_archived_access(catalog):
    catalog(entry(guide=dict(GUIDE, access=None)))
    assert _access(dict(SPOT, difficulty="中等")) == {"difficulty": "中等", "basis": "archive", "score": 60}
    with pytest.raises(ValueError) as error:
        notes.index_notes([entry(guide=dict(GUIDE, access=None, difficulty="轻松"))])
    assert "没有通行资料" in str(error.value.__cause__)


@pytest.mark.parametrize("status", ["待核实", "有冲突"])
def test_site_warning_takes_priority_over_known_guide(catalog, status):
    catalog(entry(site_review=dict(REVIEW, status=status), guide=dict(GUIDE, difficulty="轻松")))
    assert _access(dict(SPOT, difficulty="中等")) == UNKNOWN


def test_missing_difficulty_is_not_scored_as_moderate(catalog):
    assert _access(SPOT) == UNKNOWN
    for level in (None, "", "未知", "无效"):
        assert _access(dict(SPOT, difficulty=level)) == UNKNOWN


def test_custom_spot_uses_its_own_difficulty_and_guide_only_affects_last_axis(client, catalog):
    spot = client.post("/api/spots", json={
        "name": "同坐标自建点", "lng": 115.5, "lat": SPOT["lat"], "difficulty": "硬核",
    }).json()
    query = {"ids": f"1,{spot['id']}", "at": "2026-12-22T12:00:00+08:00"}
    before = read(client, "spots/compare", **query)["items"][0]
    catalog(entry(spot_id=1, lng=115.5, lat=39.98, guide=dict(GUIDE, difficulty="轻松")))
    public, custom = read(client, "spots/compare", **query)["items"]
    assert before["metrics"][4] == 60
    assert public["metrics"] == [*before["metrics"][:4], 90]
    assert public["access"] == {"difficulty": "轻松", "basis": "guide", "score": 90}
    assert custom["metrics"][4] == 30
    assert custom["access"] == {"difficulty": "硬核", "basis": "custom", "score": 30}
