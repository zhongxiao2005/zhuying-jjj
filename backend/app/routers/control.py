"""仅供本工程 Windows 控制窗口使用。状态查询不会触发任何联网任务。"""
from datetime import datetime
import logging
import os
import secrets
from threading import Lock
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from psycopg2.extensions import parse_dsn
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .. import spatial, weather
from ..db import cursor
from ..planning_time import BEIJING
from . import clouds, cloud_profiles, fy_clouds

logger = logging.getLogger(__name__)
_update_lock = Lock()
Source = Literal["satellite", "forecast", "profiles", "weather", "fy4b", "library"]


def _controller(request: Request):
    instance = getattr(request.app.state, "control_instance", None)
    token = request.headers.get("x-zhuying-instance", "")
    if (not instance or not request.client or request.client.host != "127.0.0.1"
            or "origin" in request.headers or not token.isascii()
            or not secrets.compare_digest(instance, token)):
        raise HTTPException(403, "请使用本项目的系统管理窗口。")


router = APIRouter(prefix="/api/control", dependencies=[Depends(_controller)], include_in_schema=False)


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sources: list[Source] = Field(min_length=1, max_length=6)
    fy: fy_clouds.Refresh | None = None

    @model_validator(mode="after")
    def validate_selection(self):
        if len(set(self.sources)) != len(self.sources):
            raise ValueError("不能重复提交数据源")
        if "profiles" in self.sources and "forecast" not in self.sources:
            raise ValueError("立体云需要同批次分层预报")
        if ("fy4b" in self.sources) != (self.fy is not None) or (self.fy and not self.fy.confirm):
            raise ValueError("风云必须单独确认")
        return self


def _time(ms):
    return datetime.fromtimestamp(ms / 1000, BEIJING).strftime("%m-%d %H:%M") if ms else ""


def _row(label, tone="ok", enabled=True):
    return dict(label=label, tone=tone, enabled=enabled)


def _cloud(name, refresh):
    cache = cloud_profiles._cache if name == "profiles" else clouds._caches[name]
    result = cache.control(refresh)
    count = f"{result['ready']}/{result['expected']}" if result["expected"] else f"{result['ready']} 帧"
    if result["offline"]:
        return _row(f"离线 · 已加载 {count}", "muted", False)
    if result["refreshing"]:
        return _row(f"更新中 · {count}", "busy", False)
    if refresh and result.get("retry_after"):
        return _row(f"{count} · {result['retry_after']} 秒后可重试", "warn" if result["issue"] else "muted")
    if result["issue"]:
        message = result.get("reason") or "未补齐"
        return _row(f"{message} · {count}", "warn")
    if result["ready"]:
        return _row(f"{count} · 至 {_time(result['latest'])}")
    return _row("尚未加载" if not refresh else "暂无可用帧", "muted")


def _fy():
    info = fy_clouds._cache.snapshot()
    daily = info["daily"]
    latest = max((f["t"] for f in info["frames"]), default=0)
    stamp = f" · {_time(latest)}" if latest else ""
    if info["status"] in ("starting", "authorizing"):
        return _row("等待验证" if info["status"] == "authorizing" else "正在连接", "busy", False)
    if daily["state"] in ("pending", "updating") or info["status"] == "updating":
        text = "正在采集" if daily["state"] != "pending" else "已排队"
        if daily["nextEligible"]:
            text = "排队至 " + _time(daily["nextEligible"])
        return _row(text, "busy", False)
    if not daily["canRequest"]:
        reason = {"login": "需重新登录", "manual": "未启用采集", "offline": "离线",
                  "stopped": "请稍后刷新状态"}.get(info["status"], "暂不可用")
        return _row(reason + stamp, "muted", False)
    state = daily["state"]
    label = {"updated": "已有观测", "unchanged": "无更新", "login": "待重新核对",
             "error": "上次更新失败"}.get(state, "可更新")
    return _row(label + stamp, "warn" if state in ("login", "error") else "ok") | {
        "day": daily["day"], "revision": daily["revision"]}


def _public_weather():
    # 不走包含照片、地形等附加资料的完整机位列表，也绝不读取自建站位。
    with cursor() as cur:
        cur.execute(f"""SELECT s.id, s.is_custom, ST_X(s.geom) AS lng, ST_Y(s.geom) AS lat
                       FROM {spatial.BEIJING_SPOTS} WHERE NOT s.is_custom ORDER BY s.id""")
        spots = cur.fetchall()
    result = weather.refresh_public(spots)
    if result["offline"]:
        return _row("离线 · 未更新", "muted", False)
    count = f"{result['ready']}/{result['expected']}"
    if result["issue"]:
        return _row(f"本次更新 {count} · 其余保留原缓存", "warn")
    return _row(f"已更新 {count} · {_time(result['latest'])}")


def _library():
    from seed import seed
    settings = parse_dsn(os.environ.get("DATABASE_URL", ""))
    if (settings.get("host") != "127.0.0.1" or settings.get("dbname") != "zhuying"
            or settings.get("port") not in ("5432", "5433")
            or any(settings.get(k) or os.getenv("PG" + k.upper()) for k in ("hostaddr", "service", "options"))):
        return _row("非项目便携数据库 · 未导入", "warn", False)
    result = seed()
    return _row(f"已同步 {result['builtin']} 机位 · {result['targets']} 目标")


def _db_status():
    with cursor() as cur:
        cur.execute(f"""SELECT count(*) AS total, count(w.spot_id) AS recent
                       FROM {spatial.BEIJING_SPOTS} LEFT JOIN weather_cache w ON w.spot_id = s.id
                       AND NOT w.is_fallback AND w.updated_at BETWEEN now() - interval '1 hour' AND now()
                       AND w.payload->'lng' = to_jsonb(ST_X(s.geom))
                       AND w.payload->'lat' = to_jsonb(ST_Y(s.geom))
                       WHERE NOT s.is_custom""")
        counts = cur.fetchone()
    online = os.getenv("WEATHER_OFFLINE") != "1"
    return {"library": _row(f"库内 {counts['total']} 个内置机位"),
            "weather": _row(f"近 1 小时入库 {counts['recent']}/{counts['total']}" if online else "离线",
                            "ok" if online else "muted", online)}


def _response(rows):
    return JSONResponse({"rows": rows}, headers={"Cache-Control": "no-store"})


@router.get("/sources")
def status():
    rows = {}
    for name in ("satellite", "forecast", "profiles", "fy4b"):
        try:
            rows[name] = _fy() if name == "fy4b" else _cloud(name, False)
        except Exception as exc:
            logger.warning("%s 本地状态读取失败 (%s)", name, type(exc).__name__)
            rows[name] = _row("读取失败 · 请刷新状态", "warn", False)
    try:
        rows.update(_db_status())
    except Exception as exc:
        logger.warning("本地数据状态读取失败 (%s)", type(exc).__name__)
        rows["weather"] = rows["library"] = _row("机位库离线", "warn", False)
    return _response(rows)


@router.post("/sources")
def refresh(request: Request, body: Selection):
    if not _update_lock.acquire(blocking=False):
        raise HTTPException(409, "正在处理上一批更新，请稍后查看状态。")
    try:
        rows = {}
        # 只处理显式选择的项。先启动独立云图队列，再同步内置库，最后查询公开机位天气。
        for name in ("satellite", "forecast", "profiles", "fy4b", "library", "weather"):
            if name not in body.sources:
                continue
            try:
                if name == "fy4b":
                    fy_clouds.refresh(request, body.fy)
                    rows[name] = _fy()
                elif name == "library":
                    rows[name] = _library()
                elif name == "weather":
                    rows[name] = _public_weather()
                elif name == "profiles" and rows["forecast"]["tone"] == "warn":
                    rows[name] = _row("分层预报未就绪 · 请重试", "warn")
                else:
                    rows[name] = _cloud(name, True)
            except HTTPException as exc:
                rows[name] = _row("状态已变化 · 请刷新状态" if exc.status_code == 409 else "请求被拒绝",
                                  "warn", False)
            except Exception as exc:
                logger.warning("%s 手动更新失败 (%s)", name, type(exc).__name__)
                rows[name] = _row("更新失败 · 请检查来源后重试", "warn")
        return _response(rows)
    finally:
        _update_lock.release()
