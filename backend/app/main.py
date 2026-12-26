import json
import logging
from pathlib import Path

import psycopg2
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from . import spatial
from .db import cursor
from .routers.spots import router
from .routers.custom import router as custom_router
from .routers.sightline import router as sightline_router
from .routers.clouds import router as clouds_router
from .routers.cloud_profiles import router as cloud_profiles_router
from .routers.fy_clouds import router as fy_clouds_router
from .routers.control import router as control_router

API_MAJOR = json.loads((Path(__file__).resolve().parents[2] / "api-version.json").read_text(encoding="utf-8"))["major"]
app = FastAPI(title="逐影北京", version=f"{API_MAJOR}.0.0", description=(
    "本地摄影机位与拍摄窗口服务。经纬度采用 WGS84，高程单位为米，时间按北京时间计算。"
    "机位、目标点和暗夜分区为示意，天气来源见 source。"))
app.add_middleware(GZipMiddleware, minimum_size=1500, compresslevel=4)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173", "http://localhost:5173"],
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Content-Type"],
)
app.include_router(router)
app.include_router(custom_router)
app.include_router(sightline_router)
app.include_router(cloud_profiles_router)
app.include_router(fy_clouds_router)
app.include_router(clouds_router)
app.include_router(control_router)


@app.exception_handler(RequestValidationError)
async def invalid_input(request: Request, exc: RequestValidationError):
    error = exc.errors()[0]
    field = ".".join(map(str, error["loc"][1:])) or "请求"
    return JSONResponse(status_code=422, content={"detail": f"请检查 {field} 的格式或取值范围"})


@app.exception_handler(psycopg2.Error)
async def database_error(request: Request, exc: psycopg2.Error):
    # 错误响应里不返回数据库连接串或用户提交的内容。
    logging.getLogger(__name__).error("数据库错误 %s (%s)", type(exc).__name__, exc.pgcode)
    return JSONResponse(status_code=503, content={"detail": "空间数据库不可用，请检查本地数据库是否启动"})


@app.get("/api/health", summary="检查数据库、PostGIS 与机位数据")
def health():
    with cursor() as cur:
        cur.execute(f"SELECT postgis_lib_version() AS postgis, count(*) AS spots FROM {spatial.BEIJING_SPOTS}")
        return {"service": "zhuying", "status": "ok", "version": app.version, **cur.fetchone()}


@app.get("/api/zones", summary="北京暗夜与光污染示意区")
def zones():
    return spatial.zones()
