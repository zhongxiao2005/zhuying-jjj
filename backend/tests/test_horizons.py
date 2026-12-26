"""地形数据、逐时遮挡与首末时刻的离线检查，不连接数据库。"""

import json
from datetime import UTC, date, datetime, timedelta

import pytest

from app import horizons as h


SPOTS = json.loads(h.DATA.with_name("spots.json").read_text(encoding="utf-8"))
WINTER = date(2026, 12, 22)


def test_seed_coverage_and_profile_metadata():
    data = json.loads(h.DATA.read_text(encoding="utf-8"))
    assert data["missing_tiles"] == []
    assert data["radius_m"] == 50_000 and data["step_deg"] == 0.5
    assert data["rings"][0]["zoom"] == 14
    ids = {s["id"] for s in SPOTS}
    assert ids == {1, 3, 4, 5, 6, 7, 27, 28, 29, *range(32, 53)} and len(ids) == len(SPOTS)
    assert set(data["spots"]) == {str(sid) for sid in ids}
    for spot in SPOTS:
        profile = h.get_horizon(spot)
        assert profile["nominal_elevation"] == spot["elevation"]
        assert profile["delta_m"] == pytest.approx(profile["dem_elevation"] - spot["elevation"])
        assert len(profile["angles"]) == 720
        expected = {49: 509, 50: 715, 52: 702}.get(spot["id"], 720)
        assert profile["complete_directions"] == expected
        assert sum(a is not None for a in profile["angles"]) == expected
        assert all(-90 < a < 90 for a in profile["angles"] if a is not None)
        distances = data["spots"][str(spot["id"])]["distances_m"]
        assert len(distances) == 720 and all(0 < d <= 50_000 for d in distances if d is not None)
        assert all((a is None) == (d is None) for a, d in zip(profile["angles"], distances))
        for i, angle in enumerate(profile["angles"]):
            if angle is None:
                status = h.visibility_at(profile, i * profile["step_deg"], 30)
                assert status["status"] == "unknown" and status["visible"] is status["blocked"] is None
        assert "建筑" in profile["note"] and "树木" in profile["note"]
    # 东灵山的示意坐标不在标称海拔的山顶，不能用峰顶高度代替现场栅格。
    assert h.get_horizon(SPOTS[0])["delta_m"] < -1000


def test_identity_guard_and_no_custom_lookup(monkeypatch):
    spot = SPOTS[0]
    assert h.get_horizon({**spot, "lng": spot["lng"] + 0.0001}) is None
    assert h.get_horizon({**spot, "id": 1000}) is None
    assert h.get_horizon({**spot, "id": 2}) is None
    monkeypatch.setattr(h, "_read", lambda *_: pytest.fail("不应读取自建或临时机位"))
    for changed in ({"is_custom": True}, {"temporary": True}, {"id": -1},
                    {"id": True}, {"lat": float("nan")}, {"lng": None}):
        candidate = {**spot, **changed}
        assert h.terrain_window(candidate, WINTER) is None
        assert h.terrain_visibility(candidate, datetime.now(UTC)) is None


def test_missing_or_invalid_file_does_not_break_astronomy(monkeypatch):
    for name in ("absent-horizons-file.json", "spots.json"):
        monkeypatch.setattr(h, "DATA", h.DATA.with_name(name))
        assert h.terrain_window(SPOTS[0], WINTER) is None


def test_circular_interpolation_and_unknown():
    profile = {"angles": (10, 20, None, 40), "open_horizon_deg": -0.5}
    assert h.horizon_at(profile, -45) == h.horizon_at(profile, 315) == 25
    assert h.horizon_at(profile, 360) == 10
    assert h.horizon_at(profile, 90) == 20
    assert h.horizon_at(profile, 90.1) is None
    assert h.horizon_at(profile, 179) is None
    assert h.horizon_at(profile, 270) == 40
    assert h.horizon_at(None, 0) is None
    result = h.visibility_at(profile, 180, 20)
    assert result["visible"] is None and result["blocked"] is None and result["status"] == "unknown"
    assert h.visibility_at(profile, 0, 9.8)["visible"]  # 太阳上缘已露出
    assert h.visibility_at(profile, 0, 9.7)["blocked"]
    assert h.visibility_at(profile, 0, -4)["status"] == "below_horizon"


@pytest.mark.parametrize("day", [date(2026, 3, 21), date(2026, 6, 21), date(2026, 9, 23), WINTER])
def test_visibility_edges_for_each_public_spot(day):
    second = timedelta(seconds=1)
    for spot in SPOTS:
        window = h.terrain_window(spot, day)
        if window["first_visible"] is None or window["last_visible"] is None:
            assert h.get_horizon(spot)["complete_directions"] < 720
            assert (window["first_visible"] is None) == (window["delay_minutes"] is None)
            assert (window["last_visible"] is None) == (window["advance_minutes"] is None)
            continue
        dawn, first, last, dusk = (
            datetime.fromisoformat(window[key])
            for key in ("open_sunrise", "first_visible", "last_visible", "open_sunset")
        )
        assert dawn <= first < last <= dusk
        assert first.date() == last.date() == day and first.utcoffset() == timedelta(hours=8)
        assert h.terrain_visibility(spot, first)["visible"]
        assert not h.terrain_visibility(spot, first-second)["visible"]
        assert h.terrain_visibility(spot, last)["visible"]
        assert not h.terrain_visibility(spot, last+second)["visible"]
        assert window["advance_minutes"] >= 0 and window["delay_minutes"] >= 0
        assert "angles" not in window


def test_blocked_vs_below_horizon_and_timezones():
    spot = SPOTS[3]
    window = h.terrain_window(spot, WINTER)
    dawn = datetime.fromisoformat(window["open_sunrise"])
    status = h.terrain_visibility(spot, dawn + timedelta(minutes=5))
    assert status["blocked"] and not status["visible"]
    assert status == h.terrain_visibility(spot, dawn.astimezone(UTC) + timedelta(minutes=5))
    assert h.terrain_visibility(spot, dawn-timedelta(hours=1))["status"] == "below_horizon"
    with pytest.raises(ValueError):
        h.terrain_visibility(spot, dawn.replace(tzinfo=None))


def test_incomplete_morning_does_not_invent_first_visibility(monkeypatch):
    spot = SPOTS[0]
    profile = h.get_horizon(spot)
    profile["angles"] = (None,) * 360 + (0,) * 360
    monkeypatch.setattr(h, "get_horizon", lambda _: profile.copy())
    result = h.terrain_window(spot, WINTER)
    assert result["first_visible"] is None and result["delay_minutes"] is None
    assert result["last_visible"] is not None


def test_missing_sector_across_north_does_not_poison_exact_neighbors():
    profile = h.get_horizon(SPOTS[0])
    profile["angles"] = (None,) + (15,) * 719
    for bearing in (359.5, 0.5, -0.5, 360.5):
        assert h.horizon_at(profile, bearing) == 15
    for bearing in (-0.01, 0, 0.01, 359.99, 360, 720):
        assert h.horizon_at(profile, bearing) is None
        assert h.visibility_at(profile, bearing, 30)["status"] == "unknown"
    assert h.visibility_at(profile, 0, -12)["status"] == "below_horizon"


def test_mountain_dip_and_calendar_boundaries():
    spot = next(s for s in SPOTS if s["id"] == 3)
    profile = h.get_horizon(spot)
    assert profile["dem_elevation"] > 1400 and profile["open_horizon_deg"] < -1
    # 山下地形即使低于地球切线，也不能推算出更早的首露或更迟的末见。
    unobstructed = {**profile, "angles": (-10,) * 720}
    for day in (date(1901, 1, 1), date(1986, 5, 4), date(2024, 2, 29),
                date(2026, 12, 31), date(2027, 1, 1), date(2099, 12, 31)):
        window = h.terrain_window(spot, day, unobstructed)
        assert window["first_visible"] == window["open_sunrise"]
        assert window["last_visible"] == window["open_sunset"]
        first = datetime.fromisoformat(window["first_visible"])
        last = datetime.fromisoformat(window["last_visible"])
        assert first.date() == day == last.date() and first < last
        assert first.astimezone(UTC).date() == day - timedelta(days=1)
        assert h.terrain_visibility(spot, first) == h.terrain_visibility(spot, first.astimezone(UTC))
