"""为浏览器验收创建隔离数据库与本地服务。先构建前端，node 侧需能加载 playwright-core。"""
import argparse
import asyncio
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import uvicorn
from fastapi.staticfiles import StaticFiles
from psycopg2 import sql
from psycopg2.extensions import make_dsn, parse_dsn

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))
from app import spatial, weather
from app.db import cursor
from app.main import app
from app.routers import cloud_profiles, clouds, fy_clouds
from seed import seed


def check_sun_trip(target, schema, *, night=False):
    # 仅在本次隔离库提供一条模拟预报。固定拍摄日期，其余查询、评分、山脊及缓存路径照常执行。
    first = datetime(2026, 12, 12 if night else 22, 2, tzinfo=weather.BJ)
    with cursor() as cur:
        cur.execute("SELECT current_schema() AS name")
        if not schema.startswith("ui_zhuying_") or cur.fetchone()["name"] != schema:
            raise RuntimeError("拍摄窗口测试仅允许使用隔离库")
        spot = spatial.get_spot(1)
        rows = []
        for i in range(61):
            when = first + i * weather.HOUR
            low = 40 if when.hour == 8 else 0
            rows.append({**weather._sample(spot, when), "cloud_low": low, "cloud_mid": 40, "cloud_high": 40,
                         "cloud_cover": 65 + low // 2, "wind_speed": 8, "visibility": 25})
        weather._write_cache(cur, spot, rows, None, datetime.now(weather.BJ))
    with patch.object(weather, "_availability", return_value=(True, None)):
        subprocess.run(["node", str(ROOT / ("scripts/check_night_trip.cjs" if night else "scripts/check_sun_trip.cjs")), target],
                       check=True, cwd=ROOT, timeout=90)


SUITES = ("beijing", "browser", "mobile", "scenes", "album", "map", "basemap", "refresh", "private_weather", "field_batch",
          "plans", "sun_trip", "night_trip", "spatial", "spatial_touch", "clouds", "volume", "recovery", "fy_daily")


def run(suites=SUITES):
    driver = ROOT / ".tools/browser-test/node_modules"
    if (driver / "playwright-core/package.json").exists():
        os.environ["NODE_PATH"] = str(driver)
    app.mount("/", StaticFiles(directory=ROOT / "frontend/dist", html=True))
    os.environ["WEATHER_OFFLINE"] = "1"
    url = os.environ["DATABASE_URL"]
    if parse_dsn(url).get("host") != "127.0.0.1" or parse_dsn(url).get("hostaddr") not in (None, "127.0.0.1"):
        raise RuntimeError("仅允许在本机测试")
    schema = "ui_zhuying_" + uuid4().hex
    with cursor() as cur:
        cur.execute("SELECT public.postgis_lib_version()")
        cur.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
    try:
        os.environ["DATABASE_URL"] = make_dsn(url, options=f"-csearch_path={schema},public")
        with cursor() as cur:
            cur.execute("SELECT current_schema() AS name")
            if cur.fetchone()["name"] != schema:
                raise RuntimeError("测试 schema 未生效")
        seed()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            target = f"http://127.0.0.1:{sock.getsockname()[1]}/"
            server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
            def serve():
                # Windows 默认的异步管道在浏览器取消瓦片请求时可能报 10054。
                # 这里仅处理测试 HTTP 套接字，显式使用选择器事件循环。
                with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as loop:
                    loop.run(server.serve(sockets=[sock]))
            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            try:
                for _ in range(100):
                    if server.started:
                        break
                    time.sleep(0.05)
                if not server.started:
                    raise RuntimeError("隔离服务启动失败")
                for suite in suites:
                    if suite in ("sun_trip", "night_trip"):
                        continue
                    subprocess.run(["node", str(ROOT / "scripts" / f"check_{suite}.cjs"), target],
                                   check=True, cwd=ROOT, timeout=150)
                if "sun_trip" in suites:
                    check_sun_trip(target, schema)
                if "night_trip" in suites:
                    check_sun_trip(target, schema, night=True)
            finally:
                server.should_exit = True
                thread.join(8)
    finally:
        os.environ["DATABASE_URL"] = url
        with cursor() as cur:
            cur.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", nargs="+", choices=(*SUITES, "spatial_lab"), help="仅运行指定的隔离验收场景，独立调试页需单独构建")
    # 离线模式也会清理过期帧。风云心跳、红外图、分层预报与立体云都使用临时目录。
    with TemporaryDirectory() as temp:
        root = Path(temp)
        grids = {key: clouds.CloudCache(key, cache.plan, cache.load, root)
                 for key, cache in clouds._caches.items()}
        with (patch.object(fy_clouds, "_cache", fy_clouds.FyCache(root / "fy4b", root / "profile")),
              patch.object(clouds, "_caches", grids),
              patch.object(cloud_profiles, "_cache", cloud_profiles.ProfileCache(root / "volume"))):
            run(parser.parse_args().only or SUITES)
