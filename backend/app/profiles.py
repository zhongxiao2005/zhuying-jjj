"""京津冀本地地形剖面。只读预打包的公共高程，运行时不联网、不读取机位库。"""

import math
from pathlib import Path

from . import terrain_tiles
from .terrain_tiles import BOUNDS, R


DATA = Path(__file__).resolve().parents[2] / "data/profiles"
ZOOM = 10
WORLD = 256 << ZOOM
A = 6_378_137.0
F = 1 / 298.257223563
B = A*(1-F)
EYE = 1.65
MARGIN = 5.0
MAX_POINTS = 513
SOURCE = "Mapzen Terrain Tiles · Terrarium · AWS Open Data"
NOTE = ("按 WGS84 测地线取样，地球曲率按路径平均曲率估算。未单独建模建筑、树木或大气折射。"
        "5 米判别余量是筛选阈值，不能代表高程精度或保证通视。")


def _sampler():
    """仅全域 z10。地平线计算和地面高度查询须共享同一个基础栅格。"""
    return terrain_tiles.sampler(DATA)


def in_coverage(lng, lat):
    """栅格覆盖矩形，已选机位是否在行政边界内由接口层另行判断。"""
    w, s, e, n = BOUNDS
    return type(lng) in (int, float) and type(lat) in (int, float) and w <= lng <= e and s <= lat <= n


def ground_at(lng, lat):
    """在本地 z10 栅格上双线性估算地面海拔（米）。越界、缺测时返回 None。"""
    return _sampler()(lng, lat) if in_coverage(lng, lat) else None


def _geodesic(x1, y1, x2, y2):
    """Vincenty 椭球反算及沿线正算。仅用于京津冀短弧，避开近对跖点不收敛的情形。"""
    p, q, dl = map(math.radians, (y1, y2, x2-x1))
    h = math.sin((q-p)/2)**2 + math.cos(p)*math.cos(q)*math.sin(dl/2)**2
    normal_arc = 2*math.asin(math.sqrt(h))
    if normal_arc == 0:
        return 0.0, None, 0.0, lambda _: (x1, y1)
    u1, u2 = (math.atan((1-F)*math.tan(phi)) for phi in (p, q))
    s1, c1, s2, c2 = math.sin(u1), math.cos(u1), math.sin(u2), math.cos(u2)
    omega = dl
    for _ in range(12):
        east = c2*math.sin(omega)
        north = c1*s2 - s1*c2*math.cos(omega)
        sin_s = math.hypot(east, north)
        cos_s = s1*s2 + c1*c2*math.cos(omega)
        sigma = math.atan2(sin_s, cos_s)
        sin_a = c1*east/sin_s
        cos_sq_a = 1 - sin_a**2
        mid = cos_s - 2*s1*s2/cos_sq_a
        c = F/16*cos_sq_a*(4+F*(4-3*cos_sq_a))
        correction = (1-c)*F*sin_a*(sigma + c*sin_s*(mid + c*cos_s*(2*mid**2-1)))
        if abs(dl + correction - omega) < 1e-14:
            break
        omega = dl + correction

    bearing = math.atan2(east, north)
    ca, sa = math.cos(bearing), math.sin(bearing)
    sigma1 = math.atan2(s1, c1*ca)
    u = cos_sq_a*((A/B)**2 - 1)
    aa = 1 + u/16384*(4096 + u*(-768 + u*(320-175*u)))
    bb = u/1024*(256 + u*(-128 + u*(74-47*u)))

    def delta(arc):
        m = math.cos(2*sigma1 + arc)
        sn, cs = math.sin(arc), math.cos(arc)
        return bb*sn*(m + bb/4*(cs*(2*m*m-1) - bb/6*m*(4*sn*sn-3)*(4*m*m-3)))

    length = B*aa*(sigma-delta(sigma))

    def position(fraction):
        base = length*fraction/(B*aa)
        arc = base
        for _ in range(3):
            arc = base + delta(arc)
        sn, cs = math.sin(arc), math.cos(arc)
        m = math.cos(2*sigma1 + arc)
        lat = math.atan2(s1*cs+c1*sn*ca, (1-F)*math.hypot(sin_a, s1*sn-c1*cs*ca))
        lon = math.atan2(sn*sa, c1*cs-s1*sn*ca)
        lon -= (1-c)*F*sin_a*(arc + c*sn*(m+c*cs*(2*m*m-1)))
        return x1 + math.degrees(lon), math.degrees(lat)

    return length, math.degrees(bearing) % 360, normal_arc, position


def _chord(start_m, end_m, arc, fraction, radius):
    """直线与中间点地心半径的交点高度。两端输入均为含视高的海拔。"""
    if start_m is None or end_m is None or arc == 0:
        return None
    if fraction == 0:
        return start_m
    if fraction == 1:
        return end_m
    a, b = radius+start_m, radius+end_m
    return a * math.sin(arc) / ((a/b)*math.sin(arc*fraction) + math.sin(arc*(1-fraction))) - radius


def _slope(eye, elevation, arc, radius):
    """与 _chord 使用同一曲率，在机位的水平、竖直坐标系中求仰角正切。"""
    # 竖直分量为 (R+h)cos(arc) - (R+eye)，半角写法减少近距离时相减损失。
    r = radius + elevation
    vertical = elevation - eye - 2*r*math.sin(arc/2)**2
    return vertical / (r*math.sin(arc))


def _minimum_height(points, eye, end, arc, radius):
    """目标顶端刚好越过所有内部采样点所需的离地总高，不含 5 米判别余量。"""
    # 最大仰角可能在机位近处，未必是当前净空最小点。须在压缩剖面前遍历全部样本。
    slope = max(_slope(eye, points[i][1], arc*points[i][0], radius)
                for i in range(1, len(points)-1))
    # 令 _slope(eye, end + h, arc, radius) = slope，反解 h。
    # 分母不为正时，视线与目标当地的竖直射线没有有限交点。
    denominator = math.cos(arc) - slope*math.sin(arc)
    if denominator <= 0:
        return None
    height = (radius + eye) / denominator - (radius + end)
    return max(0.0, height)


def _compact(rows):
    """长路线每个区间保留缺测或最小净空点，横坐标取该采样点实际距离。"""
    if len(rows) <= MAX_POINTS:
        return rows

    def priority(row):
        # 端点高程缺失时没有净空值，仍可保留区间最高地形。
        if row[1] is None:
            return -math.inf
        return row[3] if row[3] is not None else -row[1]

    kept = [rows[0]]
    buckets = MAX_POINTS-2
    for i in range(buckets):
        begin = 1 + (len(rows)-2)*i//buckets
        stop = 1 + (len(rows)-2)*(i+1)//buckets
        kept.append(min(rows[begin:stop], key=priority))
    kept.append(rows[-1])
    return kept


def _number(value):
    return round(value, 3) if value is not None else None


# 每个基础区间不超过 50 米。两端中有精细数据时，加密至当地半像元以内。
_MAX_SPACING = {10: 50, 13: 7, 14: 3.5}


def _path_samples(distance, position, sample, origin, target):
    """按两端较细的层级划分小段，保留全部分段接点。精细栅格只在覆盖范围内读取。"""
    def point(fraction, coords):
        ground, zoom, limits, fallback = sample(*coords)
        resolution = math.tau * R * math.cos(math.radians(coords[1])) / (256 << zoom)
        return fraction, ground, zoom, limits, fallback, resolution

    left = point(0.0, origin)
    yield left
    segments = math.ceil(distance / _MAX_SPACING[10])
    for i in range(1, segments + 1):
        right = point(i / segments, target if i == segments else position(i / segments))
        count = math.ceil(distance / segments / _MAX_SPACING[max(left[2], right[2])])
        for j in range(1, count):
            fraction = (i - 1 + j / count) / segments
            yield point(fraction, position(fraction))
        yield right
        left = right


def _verdict(clearance):
    if clearance < -MARGIN:
        return "blocked"
    if clearance > MARGIN:
        return "likely_clear"
    return "unknown"


def _transition_conflict(points, rows, target_height, arc, radius):
    """过渡带高程范围也影响视线两端。若净空判定跨越阈值，保留不确定性。"""
    lo, hi = math.inf, math.inf
    start, end = points[0], points[-1]
    start_min, start_max = start[3] or (start[1], start[1])
    end_min, end_max = end[3] or (end[1], end[1])
    for i in range(1, len(points) - 1):
        fraction, ground, _, limits, _, _ = points[i]
        if start[3] or end[3]:
            lower = _chord(start_min + EYE, end_min + target_height, arc, fraction, radius)
            upper = _chord(start_max + EYE, end_max + target_height, arc, fraction, radius)
        elif rows is None:
            # 反算的临界高度与用户填写的高度不同，不能沿用原剖面上的视线。
            lower = upper = _chord(start_min + EYE, end_min + target_height, arc, fraction, radius)
        else:
            lower = upper = rows[i][2]
        terrain_min, terrain_max = limits or (ground, ground)
        lo = min(lo, lower - terrain_max)
        hi = min(hi, upper - terrain_min)
    return _verdict(lo) != _verdict(hi)


def profile(start_lng, start_lat, end_lng, end_lat, target_height_m=0):
    """沿测地线从观察者到目标取样。height 指相对目标处地面的高度，单位米。

    samples 中 elevation_m 是 DEM 海拔，sight_m 是含曲率的视线海拔，
    clearance_m 是后者减前者。blocked 为三态，未知时返回 None。
    """
    args = (start_lng, start_lat, end_lng, end_lat, target_height_m)
    if not all(type(v) in (int, float) and math.isfinite(v) for v in args) or target_height_m < 0:
        raise ValueError("坐标应为有限数值，目标离地高度应为非负数")
    if not in_coverage(start_lng, start_lat) or not in_coverage(end_lng, end_lat):
        raise ValueError("起点和目标须位于京津冀高程数据范围内")

    distance, bearing, arc, position = _geodesic(start_lng, start_lat, end_lng, end_lat)
    # 以沿线弧长除两端地表法向夹角，取路径平均曲率半径。
    radius = distance/arc if arc else R
    sample = terrain_tiles.detail_sampler(DATA, _sampler())
    points = list(_path_samples(distance, position, sample, (start_lng, start_lat), (end_lng, end_lat)))
    resolution = max(p[5] for p in points)
    steps = [distance * (points[i][0] - points[i - 1][0]) for i in range(1, len(points))]
    start, end = points[0][1], points[-1][1]
    eye = None if start is None else start + EYE
    target = None if end is None else end + target_height_m
    # 只要两端有高程且不重合，就能给出目标方向。中段缺测时仍禁止推断通视。
    target_angle = None
    if arc > 0 and eye is not None and target is not None:
        target_angle = round(math.degrees(math.atan(_slope(eye, target, arc, radius))), 4)
    rows = []
    for fraction, ground, zoom, _, _, spacing in points:
        sight = _chord(eye, target, arc, fraction, radius)
        clearance = sight-ground if ground is not None and sight is not None else None
        rows.append((distance*fraction, ground, sight, clearance, zoom, spacing))

    missing = sum(row[1] is None for row in rows)
    status, blocked = "unknown", None
    minimum = obstruction = required_height = None
    conflict = False
    if missing:
        reason = "路径存在高程缺测，无法判断遮挡。"
    elif distance < 3*resolution or len(rows) < 3:
        reason = "路径不足三个高程像元，仅供查看方向和地形参考。"
    else:
        # 不把起终点的设定离地高度计作障碍。保留所有内部采样，近处余量不足也提示不确定。
        lowest = min(rows[1:-1], key=lambda row: row[3])
        minimum = lowest[3]
        transitions = any(p[3] for p in points)
        if transitions:
            conflict = _transition_conflict(points, rows, target_height_m, arc, radius)
        if not conflict:
            required_height = _minimum_height(points, eye, end, arc, radius)
            if transitions and required_height is not None and required_height > 0:
                # 当前高度的遮挡判断可能一致，但建议值恰好落在粗细地形的分歧区。
                # 同时检查模型值和界面按 0.1 米进位的值，不改变原高度的判定。
                shown = math.ceil(_number(required_height) * 10) / 10
                if any(_transition_conflict(points, None, h, arc, radius) for h in (required_height, shown)):
                    required_height = None
        if conflict:
            reason = "不同层级的地形在过渡带得出不同遮挡判断，需现场核对。"
        elif minimum < -MARGIN:
            status, blocked, obstruction = "blocked", True, lowest[0]
            reason = "地形可能遮挡目标，标注处为估算净空最小点。"
        elif minimum > MARGIN:
            status, blocked = "likely_clear", False
            reason = "采样范围内未发现明显地形遮挡，仍需现场核对。"
        else:
            uncertain = [row[0] for row in rows[1:-1] if row[3] <= MARGIN]
            if uncertain[-1] < points[0][5] or distance-uncertain[0] < points[-1][5]:
                side = "机位" if uncertain[-1] < points[0][5] else "目标"
                reason = (f"仅在{side}附近约一个地形像元内，净空未超过 {MARGIN:g} 米。"
                          "近处起伏难以分辨，请现场核对。")
            elif uncertain[-1] < distance * 0.1 or distance-uncertain[0] < distance * 0.1:
                side, extent = (("机位", uncertain[-1]) if uncertain[-1] < distance * 0.1
                                else ("目标", distance-uncertain[0]))
                reason = (f"净空不超过 {MARGIN:g} 米的采样点集中在{side}附近约 {math.ceil(extent)} 米内。"
                          "请现场核对这一段的遮挡。")
            else:
                reason = "最小净空接近判别边界，当前高程分辨率不足以判断遮挡。"

    return {
        "distance_m": _number(distance),
        "azimuth_deg": round(bearing, 4) % 360 if bearing is not None else None,
        "status": status, "blocked": blocked, "reason": reason, "note": NOTE,
        "min_clearance_m": _number(minimum), "obstruction_distance_m": _number(obstruction),
        "observer_height_m": EYE, "target_height_m": target_height_m,
        "target_elevation_deg": target_angle, "minimum_target_height_m": _number(required_height),
        "start_elevation_m": _number(start), "end_elevation_m": _number(end),
        "resolution_m": _number(resolution), "finest_resolution_m": _number(min(p[5] for p in points)),
        "zoom_levels": sorted({p[2] for p in points}),
        "step_m": _number(max(steps, default=0)), "min_step_m": _number(min(steps, default=0)),
        "fallback_count": sum(1 for p in points if p[4]), "transition_conflict": conflict,
        "sample_count": len(rows), "missing_count": missing, "margin_m": MARGIN,
        "samples": [
            {"distance_m": _number(d), "elevation_m": _number(g),
             "sight_m": _number(line), "clearance_m": _number(c),
             "zoom": zoom, "resolution_m": _number(spacing)}
            for d, g, line, c, zoom, spacing in _compact(rows)
        ],
        "source": SOURCE, "attribution": "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
    }
