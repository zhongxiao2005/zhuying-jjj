"""在一个事务里建表、同步内置数据。只更新预置记录，不清空自建机位。"""
import json

from app.db import BACKEND, cursor

ROOT = BACKEND.parent


def load(filename):
    return json.loads((ROOT / filename).read_text(encoding="utf-8"))


def seed():
    # 与地图共用轮廓，避免前后端对边界附近的取点判断不一致。
    regions = load("frontend/src/preview/regions.json")["features"]
    spots = load("data/spots.json")
    peaks = load("data/peaks.json")
    zones = load("data/zones.json")
    references = load("data/spot-sources.json")
    locations = {s["id"]: (s["lng"], s["lat"]) for s in spots}
    if any(locations.get(r["spot_id"]) != (r["lng"], r["lat"]) for r in references):
        raise ValueError("参考位置与机位坐标不符，已取消同步")
    ids = [s["id"] for s in spots]
    if ([f["properties"]["name"] for f in regions] != ["北京"]
            or len(spots) != 30 or len(set(ids)) != 30 or not all(0 < i < 1000 for i in ids)
            or any(row["region"] != "北京" for row in spots + peaks)
            or not zones or not peaks):
        raise ValueError("北京版机位库、目标、暗夜分区或市界不完整，已取消同步")
    with cursor() as cur:
        cur.execute((BACKEND / "schema.sql").read_text(encoding="utf-8"))
        # 自建站位从 1000 起。手工改库造成的重号必须先解决，防止旧计划指向另一地点。
        cur.execute("SELECT id FROM camera_spots WHERE is_custom AND id = ANY(%s)", (ids,))
        conflicts = [r["id"] for r in cur.fetchall()]
        if conflicts:
            raise ValueError(f"内置编号与自建机位冲突，已取消同步：{conflicts}")
        cur.execute("DELETE FROM regions WHERE name IN ('天津', '河北', '京津冀')")
        for region in regions:
            cur.execute("""
                INSERT INTO regions (name, geom)
                VALUES (%s, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_GeomFromGeoJSON(%s)), 3)))
                ON CONFLICT (name) DO UPDATE SET geom = EXCLUDED.geom
            """, (region["properties"]["name"], json.dumps(region["geometry"])))
        for peak in peaks:
            cur.execute("""
                INSERT INTO target_peaks (id, name, region, elevation, category, geom)
                VALUES (%(id)s, %(name)s, %(region)s, %(elevation)s, %(category)s,
                        ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326))
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, region = EXCLUDED.region,
                    elevation = EXCLUDED.elevation, category = EXCLUDED.category, geom = EXCLUDED.geom
            """, peak)
        # 退役内置机位的预报由外键级联清除。保留旧版市外自建机位及关联资料。
        cur.execute("DELETE FROM camera_spots WHERE NOT is_custom AND id < 1000 AND NOT id = ANY(%s)", (ids,))
        for spot in spots:
            cur.execute("""
                INSERT INTO camera_spots (id, name, region, elevation, bortle_level, themes, target_peak_id, geom)
                VALUES (%(id)s, %(name)s, %(region)s, %(elevation)s, %(bortle_level)s, %(themes)s,
                    %(target_peak_id)s, ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326))
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, region = EXCLUDED.region,
                    elevation = EXCLUDED.elevation, bortle_level = EXCLUDED.bortle_level,
                    themes = EXCLUDED.themes, target_peak_id = EXCLUDED.target_peak_id, geom = EXCLUDED.geom
                WHERE NOT camera_spots.is_custom
            """, spot)
        # 兴趣点来源没有抵达路线核验。避免默认“中等”在比较中变成凭空的 60 分。
        cur.execute("""
            UPDATE camera_spots SET difficulty='未知'
            WHERE NOT is_custom AND id = ANY(%s) AND difficulty <> '未知'
        """, ([r["spot_id"] for r in references],))
        cur.execute("""
            DELETE FROM weather_cache w USING camera_spots s
            WHERE w.spot_id = s.id AND NOT s.is_custom
              AND (w.payload->'lng' IS DISTINCT FROM to_jsonb(ST_X(s.geom))
                OR w.payload->'lat' IS DISTINCT FROM to_jsonb(ST_Y(s.geom)))
        """)
        peak_ids = [p["id"] for p in peaks]
        cur.execute("""
            DELETE FROM target_peaks p WHERE NOT p.id = ANY(%s)
                AND NOT EXISTS (SELECT 1 FROM camera_spots s WHERE s.target_peak_id = p.id)
        """, (peak_ids,))
        # 半径以米计，裁剪到北京市界。分区仅用于展示，不替换机位自身的暗夜等级。
        cur.execute("DELETE FROM dark_sky_zones WHERE NOT id = ANY(%s)", ([z["id"] for z in zones],))
        for zone in zones:
            cur.execute("""
                INSERT INTO dark_sky_zones (id, name, zone_type, bortle_level, color, geom)
                SELECT %(id)s, %(name)s, %(type)s, %(bortle)s, %(color)s,
                    ST_Multi(ST_CollectionExtract(ST_Intersection(geom,
                      ST_Buffer(ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s), 4326)::geography,
                                %(km)s * 1000, 16)::geometry), 3))
                FROM regions WHERE name = '北京'
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, zone_type = EXCLUDED.zone_type,
                    bortle_level = EXCLUDED.bortle_level, color = EXCLUDED.color, geom = EXCLUDED.geom
            """, zone)
        cur.execute("""
            SELECT count(*) FILTER (WHERE NOT is_custom) AS builtin,
                   count(*) FILTER (WHERE is_custom) AS custom,
                   (SELECT count(*) FROM target_peaks p JOIN regions r
                    ON r.name='北京' AND ST_Covers(r.geom, p.geom) WHERE p.id = ANY(%s)) AS targets,
                   (SELECT count(*) FROM dark_sky_zones WHERE NOT ST_IsEmpty(geom)) AS zones,
                   postgis_lib_version() AS postgis
            FROM camera_spots s JOIN regions r ON r.name='北京' AND s.region='北京' AND ST_Covers(r.geom, s.geom)
        """, (peak_ids,))
        result = dict(cur.fetchone())
        if (result["builtin"], result["targets"], result["zones"]) != (len(ids), len(peaks), len(zones)):
            raise ValueError("北京机位、目标或分区数量与市界核查不符，已取消同步")
        return result


if __name__ == "__main__":
    print(seed())
