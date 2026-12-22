"""自建机位管理。列表和详情的 properties.revision 取 camera_spots.xmin::text。

PUT /api/spots/{id}?revision=原版本号     请求体同新增，返回更新后的 Feature。
DELETE /api/spots/{id}?revision=原版本号&confirm=true     返回 {id, deleted: true}。
"""
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query

from .. import spatial
from ..db import cursor
from .spots import NewSpot, SpotId

router = APIRouter(prefix="/api/spots", tags=["自建机位"])
Revision = Annotated[str, Query(pattern=r"^[0-9]{1,10}$", description="当前页面读取到的机位 revision")]


def _lock_custom(cur, spot_id, revision):
    # xmin 是生成本行版本的 PostgreSQL 事务号。先锁行，再核对页面上的版本，
    # 避免两次并发提交同时通过检查，或删除另一个页面刚修改的机位。
    cur.execute("""
        SELECT is_custom, xmin::text AS revision, ST_X(geom) AS lng, ST_Y(geom) AS lat,
               ST_Z(geom) AS elevation
        FROM camera_spots WHERE id = %s FOR UPDATE
    """, (spot_id,))
    row = cur.fetchone()
    if not row:
        raise HTTPException(404, "机位不存在或已被删除，请刷新机位列表")
    if not row["is_custom"]:
        raise HTTPException(403, "内置机位不允许修改或删除")
    if row["revision"] != revision:
        raise HTTPException(409, "该机位已被修改，请刷新后重新核对")
    return row


@router.put("/{spot_id}", summary="替换自建机位的信息，按新坐标重新判区")
def update_spot(spot_id: SpotId, revision: Revision, spot: NewSpot):
    values = spot.model_dump()
    with cursor() as cur:
        old = _lock_custom(cur, spot_id, revision)
        values["id"] = spot_id
        values["region"] = spatial.region_at(values)
        if spot.target_peak_id is not None:
            cur.execute("SELECT 1 FROM target_peaks WHERE id = %s FOR KEY SHARE", (spot.target_peak_id,))
            if not cur.fetchone():
                raise HTTPException(422, "关联的目标点不存在")
        cur.execute("""
            UPDATE camera_spots SET
                name = %(name)s, region = %(region)s, elevation = %(elevation)s,
                bortle_level = %(bortle_level)s, themes = %(themes)s, difficulty = %(difficulty)s,
                description = %(description)s, target_peak_id = %(target_peak_id)s,
                geom = ST_SetSRID(ST_MakePoint(%(lng)s, %(lat)s, %(elevation)s), 4326)
            WHERE id = %(id)s AND is_custom
            RETURNING xmin::text AS revision
        """, values)
        new_version = cur.fetchone()["revision"]
        if any(old[field] != values[field] for field in ("lng", "lat", "elevation")):
            cur.execute("DELETE FROM weather_cache WHERE spot_id = %s", (spot_id,))
        result = spatial._find(cur, spot_id)
        result["revision"] = new_version
        return spatial.feature(result)


@router.delete("/{spot_id}", summary="确认删除当前版本的自建机位")
def delete_spot(spot_id: SpotId, revision: Revision,
                confirm: Annotated[Literal["true"], Query(description="仅在确认删除自建机位后传 true")]):
    with cursor() as cur:
        _lock_custom(cur, spot_id, revision)
        # 关联缓存由数据库外键 ON DELETE CASCADE 一并清除。
        cur.execute("DELETE FROM camera_spots WHERE id = %s AND is_custom", (spot_id,))
    return {"id": spot_id, "deleted": True}
