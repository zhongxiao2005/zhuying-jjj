"""从机位到用户手选目标。坐标只用于本次本地查询，不入库。"""
import math
from datetime import date as Date
from typing import Literal

from astral import Observer
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .. import horizons, profiles, spatial, target_windows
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


class TargetWindowQuery(Sightline):
    date: Date = Field(ge=Date(1901, 1, 1), le=target_windows.LAST_DAY, description="查询起始北京日期")
    days: Literal[30, 90] = 30
    body: Literal["sun", "moon"] = "sun"
    tolerance_deg: Literal[0.5, 1, 2] = 1
    spot_id: int | None = Field(default=None, strict=True, ge=1, lt=1000, description="内置机位编号")

    @field_validator("date", mode="before")
    @classmethod
    def calendar_day(cls, value):
        if not isinstance(value, str) or len(value) != 10 or value[4] != "-" or value[7] != "-":
            raise ValueError("需使用 YYYY-MM-DD 日期")
        return value

    @field_validator("tolerance_deg", "target_height_m", mode="before")
    @classmethod
    def numeric(cls, value):
        if type(value) not in (int, float):
            raise ValueError("角度与高度必须为数值")
        return value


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


@router.post("/target-windows", summary="查找未来 30 或 90 天日月与目标顶部的接近时段")
def future_alignment(params: TargetWindowQuery):
    # 与手选目标的剖面接口共用边界、测地线和高程核查，不采信浏览器传入的夹角。
    result = sightline(params)
    profile = result["profile"]
    if not profile or profile["target_elevation_deg"] is None:
        raise HTTPException(422, "起点或目标缺少地面高程，无法计算目标顶部夹角")
    spot = {"id": params.spot_id, **params.origin.model_dump()}
    horizon = horizons.get_horizon(spot) if params.spot_id else horizons.local_horizon(spot)
    observer = Observer(params.origin.lat, params.origin.lng)
    prediction = target_windows.scan(observer, horizon, result["azimuth"], profile["target_elevation_deg"],
                                     params.date, params.days, params.body, params.tolerance_deg)
    return {**prediction, "target_status": profile["status"], "target_height_m": params.target_height_m}
