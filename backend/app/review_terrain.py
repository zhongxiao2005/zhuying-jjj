"""回填核查的可选比对。只复算原档到候选目标的静态剖面，不保存候选坐标。"""

import json
import re

from . import field_notes, profiles
from .review_returns import _demo_offset


METRICS = ("distance_m", "azimuth_deg", "min_clearance_m", "obstruction_distance_m")


def _check(item, published, issues):
    station, target = item["station"], item["target"]
    if not station or not target:
        return {"status": "missing_record", "reason": "缺少站位或目标记录"}
    if issues:
        # 原值由 review() 从当前项目取得，表内快照不一致只能从 A 表核查结果识别。
        if any("原始值与当前档案不一致" in issue for issue in issues):
            return {"status": "stale_snapshot", "reason": "回填原值与当前档案不一致"}
        return {"status": "invalid_record", "reason": "站位或目标资料需补正"}

    origin = station["original"]
    if any(k in station["proposed"] and station["proposed"][k] != origin[k] for k in ("lng", "lat")):
        return {"status": "station_moved", "reason": "建议移动站位，不能沿用原剖面"}
    if target["status"] == "有冲突":
        return {"status": "target_conflict", "reason": "目标有冲突"}
    if target["status"] != "建议修订":
        return {"status": "no_candidate", "reason": "未提供候选目标"}
    point = target["proposed"]
    if (target["system"] != "WGS84" or not profiles.in_coverage(point.get("lng"), point.get("lat"))
            or _demo_offset(origin, point)
            or all(point[k] == target["original"].get(k) for k in ("lng", "lat"))):
        return {"status": "invalid_candidate", "reason": "缺少区别于演示目标的完整 WGS84 建议坐标"}

    if published is None:
        return {"status": "catalog_unavailable", "reason": "无法读取已发布的资料目录"}
    entry = published.get(item["spot_id"])
    if not entry or not entry.site_review or not entry.site_review.terrain:
        return {"status": "unpublished", "reason": "无可用的已发布地形提示"}
    if (origin["lng"], origin["lat"]) != (entry.lng, entry.lat):
        return {"status": "station_mismatch", "reason": "原站位坐标与发布记录不一致"}
    terrain = entry.site_review.terrain
    if point.get("name", target["original"].get("name")) != terrain.candidate_name:
        return {"status": "target_mismatch", "reason": "候选目标名称与发布记录不一致"}

    try:
        result = profiles.profile(origin["lng"], origin["lat"], point["lng"], point["lat"])
    except (OSError, ValueError):
        return {"status": "terrain_unavailable", "reason": "无法读取这段路径的本地高程"}
    if result["missing_count"] or result["fallback_count"]:
        return {"status": "terrain_unavailable", "reason": "高程缺测或已降级，不作一致性判断"}
    if result["transition_conflict"] or result["status"] == "unknown":
        return {"status": "inconclusive", "reason": "本次剖面无法判定遮挡"}

    # 已发布的四个数值沿用 profile 的输出精度，逐项原值比对，不以界面约数判定。
    saved = {key: getattr(terrain, key) for key in METRICS}
    computed = {key: result[key] for key in METRICS}
    match = result["status"] == "blocked" and computed == saved
    return {
        "status": "matched" if match else "changed",
        "reason": "与已发布遮挡估算一致" if match else "遮挡结论或剖面数值变化，需复核",
        "profile_status": result["status"], "published": saved, "computed": computed,
    }


def check_terrain(report):
    """为 review() 的每个机位附加只读核查结果。保留原有错误、待复核项与退出码。"""
    try:
        rows = json.loads(field_notes.DATA.read_text(encoding="utf-8"))
        published = field_notes.index_notes(rows, strict=False)
    except (OSError, ValueError, RecursionError):
        published = None

    # 只拦截相关 A 表错误。素材、攻略的问题不妨碍有效站位进行比对。
    problems = {}
    for issue in report["errors"]:
        if issue.startswith(("A1站位", "A2目标")):
            match = re.search(r"#([0-9]+)\b", issue)
            problems.setdefault(int(match[1]) if match else None, []).append(issue)
    for item in report["spots"]:
        issues = problems.get(item["spot_id"], []) + problems.get(None, [])
        result = _check(item, published, issues)
        entry = (published or {}).get(item["spot_id"])
        if ((item["station"] or {}).get("status") == "有冲突"
                or (entry and entry.site_review and entry.site_review.status == "有冲突")):
            result["station_conflict"] = True
        item["terrain_check"] = result
