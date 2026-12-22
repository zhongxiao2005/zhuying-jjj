"""每次只为一组 SQL 开连接。天文计算和外部网络等待期间不占用数据库。"""
import os
from contextlib import contextmanager
from pathlib import Path

import psycopg2
from dotenv import load_dotenv
from psycopg2.extras import RealDictCursor

BACKEND = Path(__file__).resolve().parents[1]
load_dotenv(BACKEND / ".env")


@contextmanager
def cursor():
    url = os.getenv("DATABASE_URL")
    if not url:
        raise psycopg2.OperationalError("请先启动项目数据库并配置 backend/.env")
    conn = psycopg2.connect(url, connect_timeout=4, application_name="zhuying")
    try:
        # 正常退出提交，异常退出回滚。
        with conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
            yield cur
    finally:
        conn.close()
