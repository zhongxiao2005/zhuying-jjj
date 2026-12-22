"""从机位到用户手选目标。坐标只用于本次本地查询，不入库。"""
import math
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .. import profiles, spatial
from ..db import cursor

router = APIRouter(prefix="/api", tags=["取景分析"])


class Location(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    lng: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)


class Sightline(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    origin: Location
    target: Location
    target_height_m: float = Field(default=0, ge=0, le=1000, description="目标高出地面的米数")


@router.post("/ground", summary="按本地地形栅格估计机位坐标的地面海拔")
def ground(point: Location):
    region = spatial.region_at(point.model_dump())
    elevation = profiles.ground_at(point.lng, point.lat)
    resolution = math.tau * profiles.R * math.cos(math.radians(point.lat)) / profiles.WORLD
    return {"region": region, "source": profiles.SOURCE,
            "elevation_m": round(elevation, 1) if elevation is not None else None,
            "resolution_m": round(resolution, 1) if elevation is not None else None}


def geodesic(params: Sightline):
    """相同两点间用 geography 计算椭球距离和起始方位，经纬度不能直接当平面坐标相减。"""
    with cursor() as cur:
        cur.execute("""
            WITH points AS (
                SELECT ST_SetSRID(ST_MakePoint(%s,%s),4326) AS a, ST_SetSRID(ST_MakePoint(%s,%s),4326) AS b
            )
            SELECT ST_Covers(r.geom, a) AND ST_Covers(r.geom, b) AS inside,
                   ST_Distance(a::geography, b::geography) AS distance_m,
                   degrees(ST_Azimuth(a::geography, b::geography)) AS azimuth
            FROM points JOIN regions r ON r.name='京津冀'
        """, (params.origin.lng, params.origin.lat, params.target.lng, params.target.lat))
        row = cur.fetchone()
    if row is None:
        raise HTTPException(503, "尚未导入京津冀边界")
    if not row["inside"]:
        raise HTTPException(422, "请在京津冀范围内选择机位和目标")
    if row["distance_m"] < 1 or row["azimuth"] is None:
        raise HTTPException(422, "机位和目标过近，请另选目标")
    return {"distance_m": round(row["distance_m"], 1), "azimuth": round(row["azimuth"], 4) % 360}


@router.post("/sightline", summary="计算机位到手选目标的距离、方向及沿途地形")
def sightline(params: Sightline):
    result = geodesic(params)
    result["target_height_m"] = params.target_height_m
    try:
        result["profile"] = profiles.profile(params.origin.lng, params.origin.lat, params.target.lng,
                                             params.target.lat, params.target_height_m)
    except ValueError:
        result["profile"] = None
        result["notice"] = "所选点超出本地地形数据覆盖范围，仅计算方位与距离"
    return result
