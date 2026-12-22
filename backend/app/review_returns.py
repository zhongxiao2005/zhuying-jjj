"""对照公开机位和回传表。只读，不导入 API、数据库配置或组员代码。"""
import json
import math
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from .review_media import evidence_error, review_media

ROOT = Path(__file__).resolve().parents[2]
FIRST = (9, 1, 2, 16, 18)
SECOND = (3, 5, 8, 10, 12)
SHEETS = ("A1站位", "A2目标", "B1素材", "B2攻略")
BATCHES = ("首批", "第二批", "第三批", "全部")


def _load(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def _inside(lng, lat, polygons):
    # 同地图 regionAt 和 PostGIS ST_Covers，内外环的边界均计入。
    def ring_location(ring):
        inside = False
        for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
            if not min(y1, y2) <= lat <= max(y1, y2):
                continue
            cross = (x2 - x1) * (lat - y1) - (y2 - y1) * (lng - x1)
            if cross == 0 and min(x1, x2) <= lng <= max(x1, x2):
                return 0
            if (y1 > lat) != (y2 > lat) and (cross > 0) == (y2 > y1):
                inside = not inside
        return 1 if inside else -1

    return any(ring_location(outer) >= 0 and not any(ring_location(hole) > 0 for hole in holes)
               for outer, *holes in polygons)


def _number(value):
    if isinstance(value, bool):
        return None
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _review_date(value):
    if not isinstance(value, str):
        return None
    try:
        when = date.fromisoformat(value)
    except ValueError:
        return None
    # fromisoformat 还接受紧凑日期和周历，回传资料统一为 YYYY-MM-DD。
    if value != when.isoformat() or when > datetime.now(timezone(timedelta(hours=8))).date():
        return None
    return when


def _demo_offset(origin, goal):
    return (abs(goal["lng"] - origin["lng"] - .04) < 1e-7
            and abs(goal["lat"] - origin["lat"] - .025) < 1e-7)


def _location(root, row, original, polygons, station, errors, warnings):
    status, name, system, raw, x, y, source, checked, note = (
        row.get(c) for c in ("JKLMNOQRT" if station else "HIJKLMNOP"))
    height = row.get("P") if station else None
    result = {"status": status, "description": name, "system": system, "raw": raw,
              "source": source, "checked": checked, "note": note, "proposed": {}, "original": original}
    if station:
        result["confidence"] = row.get("S")
    if status not in ("待核实", "有冲突", "保留原值", "建议修订") and not (not station and status == "无固定目标"):
        errors.append("未填写有效核查结论")
        return result
    if status in ("待核实", "有冲突", "无固定目标"):
        if not note:
            errors.append("请说明检索经过、疑点或无固定目标的原因")
        warnings.append(f"{status}，保留原档等待复核")
    if status != "无固定目标" or source or checked:
        issue = evidence_error(root, source)
        if issue:
            errors.append(issue)
        if not _review_date(checked):
            errors.append("查证日期应为不晚于今天的 YYYY-MM-DD")
    if status in ("建议修订", "保留原值"):
        if station and (not name or row.get("S") not in ("高", "中", "低", "未知")):
            errors.append("需要具体站位描述和置信度")
        if not note:
            errors.append("需要说明证据与站位或目标的关系")
        if station and row.get("S") in ("低", "未知"):
            warnings.append("站位置信度不足，不宜用于精确定位")
    if system not in (None, "WGS84", "GCJ-02", "BD-09", "未知"):
        errors.append("未知的来源坐标类型")
    if x is not None or y is not None:
        lng, lat = _number(x), _number(y)
        if system != "WGS84" or not raw:
            errors.append("建议坐标需要原始 WGS84 证据，其他坐标系请保留原始记录并留空建议坐标")
        if lng is None or lat is None or not _inside(lng, lat, polygons):
            errors.append("建议经纬度须成对填写且在京津冀示意边界内，边界附近请单独复核")
        else:
            result["proposed"].update(lng=lng, lat=lat)
    if height is not None:
        h = _number(height)
        if h is None or not -500 <= h <= 9000:
            errors.append("建议海拔须为合理的米数")
        else:
            result["proposed"]["elevation"] = h
    if not station and name:
        result["proposed"]["name"] = name
    changes = {k: v for k, v in result["proposed"].items() if v != original.get(k)}
    if status == "建议修订" and not changes:
        errors.append("建议修订缺少与原档不同的有效建议值")
    if status != "建议修订" and changes:
        errors.append("修改建议值须选择建议修订，待核实内容请放在备注")
    if not station and status == "建议修订" and not original and not all(k in changes for k in ("name", "lng", "lat")):
        errors.append("新增目标需要目标名称与完整坐标")
    if not station and status == "保留原值" and not original:
        errors.append("档案未设置目标，请标明无固定目标或提供目标证据")
    if not station and "name" in changes and not ({"lng", "lat"} & changes.keys()):
        warnings.append("仅修改目标名称，不能沿用原坐标认定目标方向")
    if station and ("lng" in changes or "lat" in changes):
        warnings.append("站位调整后须重算地平线、素材距离并检查新位置的地形覆盖")
    return result


def _guide(root, row, errors, warnings):
    status = row.get("F")
    if status == "待核实":
        if not row.get("R"):
            errors.append("待核实的攻略需要说明待查事项")
        warnings.append("攻略待核实")
    elif status == "待复核":
        if any(row.get(c) is None for c in "GHIJKLMNO"):
            errors.append("待复核攻略需要补齐题材、拍法、抵达与注意事项，缺项请标明未知")
    else:
        errors.append("攻略尚未整理")
    if status == "待复核" or row.get("P") or row.get("Q"):
        issue = evidence_error(root, row.get("P"))
        if issue:
            errors.append(issue)
        if not _review_date(row.get("Q")):
            errors.append("攻略查证日期应为不晚于今天的 YYYY-MM-DD")
    if row.get("M") not in (None, "轻松", "中等", "硬核", "未知"):
        errors.append("无法识别抵达难度")
    fields = ("status", "themes", "seasons", "light", "composition", "lens", "exposure",
              "difficulty", "access", "precautions", "source", "checked", "note")
    return {key: row.get(col) for key, col in zip(fields, "FGHIJKLMNOPQR")}


def review(root: Path, sheets, batch="首批"):
    spots = {s["id"]: s for s in _load("data/spots.json")}
    targets = {p["id"]: p for p in _load("data/peaks.json")}
    dem = _load("data/horizons.json")["spots"]
    boundaries = {}
    for feature in _load("frontend/src/preview/regions.json")["features"]:
        geometry = feature["geometry"]
        coords = geometry["coordinates"]
        boundaries[feature["properties"]["name"]] = [coords] if geometry["type"] == "Polygon" else coords
    groups = dict(zip(BATCHES, (FIRST, SECOND, tuple(i for i in spots if i not in FIRST+SECOND), tuple(spots))))
    if batch not in groups:
        raise ValueError("未知批次")
    selected = groups[batch]
    errors, warnings = [], []
    results = {i: {"spot_id": i, "name": spots[i]["name"], "station": None, "target": None,
                   "media": [], "guide": None} for i in selected}
    for sheet in SHEETS:
        seen = set()
        for line, row in sheets[sheet]:
            prefix = f"{sheet} 第{line}行"
            text = str(row.get("B"))
            if not re.fullmatch(r"[0-9]{1,6}", text) or int(text) not in spots:
                errors.append(f"{prefix} 机位 ID 不在内置目录")
                continue
            sid = int(text)
            prefix += f" #{sid} "
            spot = spots[sid]
            peak = targets.get(spot["target_peak_id"], {})
            key = row.get("E") if sheet == "B1素材" else sid
            if key in seen:
                errors.append(prefix + "重复的机位或素材编号")
                continue
            seen.add(key)
            if row.get("C") != spot["name"] or row.get("D") != next(b for b, ids in groups.items() if sid in ids):
                errors.append(prefix + "机位名称或批次与 ID 不符")
            if sid not in results:
                continue  # 累计工作簿只附本批材料
            item = results[sid]
            issues, notes = [], []
            if sheet in ("A1站位", "A2目标"):
                station = sheet == "A1站位"
                original = ({"lng": spot["lng"], "lat": spot["lat"], "elevation": spot["elevation"]}
                            if station else {k: peak[k] for k in ("name", "lng", "lat") if peak})
                baseline = ([spot["region"], spot["lng"], spot["lat"], spot["elevation"], dem[str(sid)]["dem_elevation"]]
                            if station else [peak.get("name", "未设置"), peak.get("lng"), peak.get("lat")])
                for col, value in zip("EFGHI", baseline):
                    actual = row.get(col)
                    if actual != value and not (isinstance(value, (int, float)) and _number(actual) == value):
                        issues.append(f"{col}列原始值与当前档案不一致，请确认快照版本")
                location = _location(root, row, original, boundaries["京津冀"], station, issues, notes)
                item["station" if station else "target"] = location
                point = location["proposed"]
                region = spot["region"] if station else peak.get("region", spot["region"])
                if "lng" in point and not _inside(point["lng"], point["lat"], boundaries[region]):
                    notes.append(f"建议坐标在档案地区{region}的示意边界外，请复核跨省市位置和地区归属")
            elif sheet == "B1素材":
                issues, notes = review_media(root, sid, row)
                if any(row.get(c) is not None for c in "GHIJKLMNOPQRSTUV"):
                    checked = _review_date(row.get("U"))
                    if not checked:
                        issues.append("素材查证日期应为不晚于今天的 YYYY-MM-DD")
                    if row.get("N") is not None:
                        captured = _review_date(row["N"])
                        if not captured or (checked and captured > checked):
                            issues.append("拍摄日期应为不晚于查证日期的 YYYY-MM-DD")
                    fields = ("id", "type", "relation", "status", "source", "author", "license", "permission",
                              "file", "date", "time", "scene", "location", "distance_km", "group", "settings", "checked", "note")
                    item["media"].append({k: row.get(c) for k, c in zip(fields, "EFGHIJKLMNOPQRSTUV")})
            else:
                if row.get("E") != "、".join(spot["themes"]):
                    issues.append("原题材与当前档案不一致")
                item["guide"] = _guide(root, row, issues, notes)
            errors.extend(prefix + issue for issue in issues)
            warnings.extend(prefix + note for note in notes)
        if sheet != "B1素材":
            for sid in spots.keys() - seen:
                errors.append(f"{sheet} 缺少机位 #{sid}，请保留完整工作簿")
    for sid, item in results.items():
        for kind in ("照片", "全景"):
            if not any(m["type"] == kind and m["status"] for m in item["media"]):
                errors.append(f"B1素材 #{sid} 缺少{kind}核查或检索记录")
        a, b = item["station"], item["target"]
        if a and b and b["status"] in ("建议修订", "保留原值"):
            origin = a["original"] | a["proposed"]
            goal = b["original"] | b["proposed"]
            if "lng" in goal:
                dx, dy = goal["lng"] - origin["lng"], goal["lat"] - origin["lat"]
                if math.hypot(dx, dy) < 1e-6:
                    errors.append(f"A2目标 #{sid} 站位与目标重合")
                # 站位移动不会使原有的演示目标变成已核实坐标。
                if _demo_offset(origin, goal) or _demo_offset(a["original"], goal):
                    warnings.append(f"A2目标 #{sid} 仍是旧演示偏移，不能据此开放目标方向")
    return {"batch": batch, "spots": list(results.values()), "errors": errors, "warnings": warnings}
