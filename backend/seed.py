"""在一个事务里建表、同步内置数据。只更新预置记录，不清空自建机位。"""
import json

from app.db import BACKEND, cursor

ROOT = BACKEND.parent


def load(filename):
    return json.loads((ROOT / filename).read_text(encoding="utf-8"))


def target_rows():
    # peaks.json 保留 V38 回填表原始列。新坐标和地表高程成对应用。
    references = {p["id"]: p for p in load("data/target-references.json")}
    surfaces = {p["id"]: p for p in load("data/surface.json")["targets"]}
    for peak in load("data/peaks.json"):
        ref = references.pop(peak["id"], None)
        if ref:
            z = surfaces[peak["id"]]
            if (ref["name"] != peak["name"] or z["surface_m"] is None or
                    (ref["lng"], ref["lat"]) != (z["lng"], z["lat"])):
                raise ValueError(f"目标 #{peak['id']} 名称或地表取样位置不匹配")
            peak.update(lng=z["lng"], lat=z["lat"], elevation=z["surface_m"])
        yield peak
    if references:
        raise ValueError("目标参考表存在未知 ID")


def seed():
    # 与地图共用轮廓，避免前后端对边界附近的取点判断不一致。
    regions = load("frontend/src/preview/regions.json")["features"]
    with cursor() as cur:
        cur.execute((BACKEND / "schema.sql").read_text(encoding="utf-8"))
        for region in regions:
            cur.execute("""
                INSERT INTO regions (name, geom)
                VALUES (%s, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_GeomFromGeoJSON(%s)), 3)))
                ON CONFLICT (name) DO UPDATE SET geom = EXCLUDED.geom
            """, (region["properties"]["name"], json.dumps(region["geometry"])))
        for peak in target_rows():
            cur.execute("""
                INSERT INTO target_peaks (id, name, region, elevation, category, geom)
                VALUES (%(id)s, %(name)s, %(region)s, %(elevation)s, %(category)s,
                        ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326))
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, region = EXCLUDED.region,
                    elevation = EXCLUDED.elevation, category = EXCLUDED.category, geom = EXCLUDED.geom
            """, peak)
        for spot in load("data/spots.json"):
            cur.execute("""
                INSERT INTO camera_spots (id, name, region, elevation, bortle_level, themes, target_peak_id, geom)
                VALUES (%(id)s, %(name)s, %(region)s, %(elevation)s, %(bortle_level)s, %(themes)s,
                    %(target_peak_id)s, ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326))
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, region = EXCLUDED.region,
                    elevation = EXCLUDED.elevation, bortle_level = EXCLUDED.bortle_level,
                    themes = EXCLUDED.themes, target_peak_id = EXCLUDED.target_peak_id, geom = EXCLUDED.geom
                WHERE NOT camera_spots.is_custom
            """, spot)
        # 半径以米计，裁剪到京津冀外缘。分区仅用于展示，不替换机位自身的暗夜等级。
        for zone in load("data/zones.json"):
            cur.execute("""
                INSERT INTO dark_sky_zones (id, name, zone_type, bortle_level, color, geom)
                SELECT %(id)s, %(name)s, %(type)s, %(bortle)s, %(color)s,
                    ST_Multi(ST_CollectionExtract(ST_Intersection(geom,
                      ST_Buffer(ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s), 4326)::geography,
                                %(km)s * 1000, 16)::geometry), 3))
                FROM regions WHERE name = '京津冀'
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, zone_type = EXCLUDED.zone_type,
                    bortle_level = EXCLUDED.bortle_level, color = EXCLUDED.color, geom = EXCLUDED.geom
            """, zone)
        cur.execute("""
            SELECT count(*) FILTER (WHERE NOT is_custom) AS builtin,
                   count(*) FILTER (WHERE is_custom) AS custom,
                   (SELECT count(*) FROM target_peaks) AS targets,
                   (SELECT count(*) FROM dark_sky_zones) AS zones,
                   postgis_lib_version() AS postgis
            FROM camera_spots
        """)
        return dict(cur.fetchone())


if __name__ == "__main__":
    print(seed())
