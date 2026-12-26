"""PostGIS 查询。列表、详情和新增都使用同一组机位字段。"""
from fastapi import HTTPException

from .db import cursor
from . import field_notes, gis_reference, horizons, nightlights

FIELDS = """
    s.id, s.xmin::text AS revision, s.name, s.region, s.elevation, s.bortle_level, s.themes, s.is_custom,
    s.difficulty, s.description, s.best_seasons, s.recommended_lens, p.id AS target_peak_id,
    ST_X(s.geom) AS lng, ST_Y(s.geom) AS lat, p.name AS target,
    CASE WHEN p.id IS NOT NULL THEN json_build_object(
        'id', p.id, 'name', p.name, 'elevation', p.elevation, 'category', p.category,
        'lng', ST_X(p.geom), 'lat', ST_Y(p.geom), 'approximate', true
    ) END AS target_peak
"""
# 旧库可能有市外自建机位，甚至有地区标为北京的越界记录。所有入口按同一轮廓核对。
BEIJING_SPOTS = "camera_spots s JOIN regions r ON r.name='北京' AND s.region='北京' AND ST_Covers(r.geom, s.geom)"
BEIJING_TARGET = "p.region='北京' AND ST_Covers(r.geom, p.geom)"
TABLES = f"{BEIJING_SPOTS} LEFT JOIN target_peaks p ON p.id = s.target_peak_id AND {BEIJING_TARGET}"


def check_target(cur, target_id):
    if target_id is None:
        return
    cur.execute(f"""
        SELECT 1 FROM target_peaks p JOIN regions r ON r.name='北京' AND {BEIJING_TARGET}
        WHERE p.id = %s FOR KEY SHARE OF p
    """, (target_id,))
    if not cur.fetchone():
        raise HTTPException(422, "关联的目标点不存在或不在北京范围内")


def feature(spot):
    point = [spot["lng"], spot["lat"], spot["elevation"]]
    properties = {**spot, "station": horizons.station(spot),
                  "nightlight": nightlights.sample(spot["lng"], spot["lat"])}
    if notes := field_notes.for_spot(spot):
        properties["field_notes"] = notes
    if peak := spot.get("target_peak"):
        # 只有两端坐标、目标身份和两条来源均通过核验时才允许按真实方位分析。
        properties["target_peak"] = {**peak, "approximate": not (notes and notes.get("target"))}
    gis_reference.add_references(properties)
    return {"type": "Feature", "id": spot["id"], "properties": properties,
            "geometry": {"type": "Point", "coordinates": point}}


def collection(features):
    return {"type": "FeatureCollection", "features": features}


def list_spots(region, theme, max_bortle, bbox):
    filters = ["s.bortle_level <= %s"]
    params = [max_bortle]
    if region and region != "全部":
        filters.append("s.region = %s")
        params.append(region)
    if theme and theme != "全部":
        filters.append("%s = ANY(s.themes)")
        params.append(theme)
    if bbox:
        filters.append("ST_Intersects(s.geom, ST_MakeEnvelope(%s, %s, %s, %s, 4326))")
        params.extend(bbox)
    with cursor() as cur:
        # 拼接的仅是本地固定 SQL 片段，外部筛选值始终使用占位符传递。
        cur.execute(f"SELECT {FIELDS} FROM {TABLES} WHERE {' AND '.join(filters)} ORDER BY s.id", params)
        return collection([feature(row) for row in cur.fetchall()])


def _find(cur, sid):
    cur.execute(f"SELECT {FIELDS} FROM {TABLES} WHERE s.id = %s", (sid,))
    spot = cur.fetchone()
    if not spot:
        raise HTTPException(404, "未找到该机位")
    return spot


def get_spot(sid, with_zones=False):
    with cursor() as cur:
        spot = _find(cur, sid)
        if with_zones:
            cur.execute("""
                SELECT z.id, z.name, z.zone_type, z.bortle_level, z.description
                FROM dark_sky_zones z JOIN camera_spots s ON ST_Intersects(z.geom, s.geom)
                WHERE s.id = %s ORDER BY z.id
            """, (sid,))
            spot["zones"] = cur.fetchall()
        return spot


def region_at(values):
    """与地图共用轮廓，点击预览只做空间读取，不保存位置。"""
    with cursor() as cur:
        # 按与前端相同的示意轮廓判区，飞地也由坐标判断。
        cur.execute("""
            SELECT name FROM regions
            WHERE name = '北京' AND ST_Covers(geom, ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s), 4326))
        """, values)
        if not cur.fetchone():
            raise HTTPException(422, "坐标超出北京地图范围")
        return "北京"


def insert_spot(values):
    values["region"] = region_at(values)
    with cursor() as cur:
        check_target(cur, values["target_peak_id"])
        cur.execute("""
            INSERT INTO camera_spots (name, region, elevation, bortle_level, themes, difficulty,
                                      description, target_peak_id, is_custom, geom)
            VALUES (%(name)s, %(region)s, %(elevation)s, %(bortle_level)s, %(themes)s, %(difficulty)s,
                    %(description)s, %(target_peak_id)s, true,
                    ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326))
            RETURNING id
        """, values)
        return feature(_find(cur, cur.fetchone()["id"]))


def nearby(sid, radius_km):
    with cursor() as cur:
        _find(cur, sid)
        # geography 按地表距离计算，单位为米。先按半径过滤，再按精确距离排序。
        cur.execute(f"""
            SELECT {FIELDS}, ST_Distance(s.geom::geography, origin.geom::geography) / 1000 AS distance_km
            FROM {TABLES} CROSS JOIN camera_spots origin
            WHERE origin.id = %s AND s.id <> origin.id
                AND ST_DWithin(s.geom::geography, origin.geom::geography, %s)
            ORDER BY distance_km, s.id
        """, (sid, radius_km * 1000))
        return collection([feature(row) for row in cur.fetchall()])


def zones():
    with cursor() as cur:
        cur.execute("""
            SELECT id, name, zone_type, bortle_level, description, color,
                   ST_AsGeoJSON(geom, 7)::json AS geometry
            FROM dark_sky_zones ORDER BY id
        """)
        rows = cur.fetchall()
    stats = gis_reference.zone_stats()
    for row in rows:
        if row["id"] in stats:
            row["observation"] = stats[row["id"]]
    return collection([{"type": "Feature", "id": row["id"],
                        "geometry": row.pop("geometry"), "properties": row}
                       for row in rows])
