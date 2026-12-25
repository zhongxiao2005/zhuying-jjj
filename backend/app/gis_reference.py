"""只给 API 响应附加可选参考资料。建库、日照和通视计算不读取这些文件。"""
from functools import lru_cache
from hashlib import sha256
import json
from pathlib import Path

from . import nightlights

DATA = Path(__file__).resolve().parents[2] / "data"
# 参考文件按 LF 校验，更新发布数据时一起复核来源、坐标和摘要。
SURFACE_SHA256 = "9767de4abad563b69b49d683eb4d398c897754c7a6e2a1b96f485d832ec67386"
TARGETS_SHA256 = "5c512ddde9353603c31e40bb1186b3372aa9239b802ff810662c15fa847aa3ac"
ZONES_SHA256 = "995dad5c9099dc3c90b161f379887775d0b2a4eb7ace3beb70658c55dc664d86"


@lru_cache(maxsize=8)
def _parse(text, expected):
    if expected and sha256(text.encode()).hexdigest() != expected:
        return None
    return json.loads(text)


def _read(path, expected=None):
    try:
        return _parse(path.read_text(encoding="utf-8"), expected)
    except (OSError, ValueError, RecursionError):
        return None


def _by_id(rows, key):
    if not isinstance(rows, list) or type(key) is not int:
        return None
    matches = [r for r in rows if isinstance(r, dict) and type(r.get("id")) is int and r["id"] == key]
    return matches[0] if len(matches) == 1 else None


def _sample(rows, point):
    row = _by_id(rows, point["id"])
    if (row and row["surface_m"] is not None
            and (row["lng"], row["lat"]) == (point.get("lng"), point.get("lat"))):
        return row["surface_m"]
    return None


def add_references(properties):
    peak = properties.get("target_peak")
    if peak and peak.get("approximate"):
        # 即使参考文件丢失，也不能把旧的固定偏移坐标当成目标发布。
        # 只修改响应副本，保留核实过程使用的原始行。
        peak = properties["target_peak"] = dict(peak, lng=None, lat=None, elevation=None, status="待核实")
    if properties.get("is_custom") or properties.get("temporary"):
        return
    spot = _by_id(_read(DATA / "spots.json"), properties.get("id"))
    if not spot or any(spot.get(k) != properties.get(k) for k in ("name", "lng", "lat")):
        return
    surface = _read(DATA / "surface.json", SURFACE_SHA256) or {}
    meters = _sample(surface.get("samples"), spot)
    if meters is not None:
        properties["surface_reference"] = {
            "meters": meters, "product": surface["product"], "vertical": surface["vertical"],
            "source": surface["source"], "attribution": surface["attribution"],
        }
    if not peak or not peak.get("approximate"):
        return
    if peak.get("id") != spot.get("target_peak_id") or properties.get("target_peak_id") != peak.get("id"):
        return
    target = _by_id(_read(DATA / "target-references.json", TARGETS_SHA256), peak["id"])
    if not target or target["name"] != peak.get("name"):
        return
    ref = dict(target["reference"], lng=target["lng"], lat=target["lat"])
    height = _sample(surface.get("targets"), target)
    if height is not None:
        ref.update(surface_m=height, vertical=surface["vertical"], product=surface["product"])
    peak["reference"] = ref


def zone_stats():
    info = nightlights.metadata()
    if not info["available"]:
        return {}
    summary = _read(nightlights.DATA / (nightlights.NAME + "-zones.json"), ZONES_SHA256)
    if (not summary or summary["period"] != info["period"] or summary["units"] != info["units"]
            or summary["raster_sha256"] != info["sha256"][nightlights.RASTER.name]):
        return {}
    definitions = _read(DATA / "zones.json")
    result = {}
    for zone in summary["zones"]:
        definition = {k: zone[k] for k in ("id", "name", "type", "bortle", "lng", "lat", "km", "color")}
        if definition == _by_id(definitions, zone["id"]):
            result[zone["id"]] = dict(period=info["period"], units=info["units"], median=zone["median"],
                                      cells=zone["cells"], usable=zone["usable"])
    return result
