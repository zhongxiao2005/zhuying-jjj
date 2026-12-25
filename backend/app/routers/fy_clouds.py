"""FY-4B 只发布已校验的区域帧。原始文件、登录资料和网页均不经 API 转发。"""
from contextlib import asynccontextmanager
import json
import logging
import os
from pathlib import Path
from threading import Event, Lock, Thread
from time import time
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, StrictBool

from ..fy4b import parse_name, parse_pair
from .. import fy_daily, fy_session
from ..fy_portal import LoginRequired

ROOT = Path(__file__).resolve().parents[3] / ".tools" / "weather" / "fy4b"
PROFILE = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local" / "share") / "Zhuying" / "fy4b-profile"
MINUTE = 60_000
DAY = 24 * 60 * MINUTE
logger = logging.getLogger(__name__)


def now_ms():
    return int(time() * 1000)


def _in_window(t, now):
    return type(t) is int and not t % (15 * MINUTE) and now - DAY < t <= now


def _check(frame, t):
    keys = {"t", "start", "end", "produced", "width", "height", "row0", "col0", "mask", "top"}
    if (not isinstance(frame, dict) or frame.keys() != keys or frame["t"] != t or
            not all(type(frame[k]) is int for k in keys - {"mask", "top"})):
        return False
    start, end, produced = (frame.get(k) for k in ("start", "end", "produced"))
    if not (t <= start < end <= t + 15 * MINUTE and end <= produced):
        return False
    if [frame.get(k) for k in ("row0", "col0", "width", "height")] != [336, 1530, 168, 160]:
        return False
    mask, top = frame.get("mask"), frame.get("top")
    if not all(isinstance(x, list) and len(x) == 168 * 160 for x in (mask, top)):
        return False
    return all(type(m) is int and 0 <= m <= 4 and type(z) is int and 0 <= z <= 20000
               and (not z or m == 0) for m, z in zip(mask, top)) and min(mask) != 4


def _read(path, t):
    if path.stat().st_size > 512_000:
        raise ValueError("区域帧过大")
    frame = json.loads(path.read_bytes())
    if not _check(frame, t):
        raise ValueError("区域帧损坏")
    return frame


def publish(root, clm, cth, now):
    frame = parse_pair(clm, cth)
    t = frame["t"]
    if not _in_window(t, now) or not _check(frame, t) or frame["produced"] > now:
        raise ValueError("非近期有效观测")
    root.mkdir(parents=True, exist_ok=True)
    temp = root / f"{t}.{uuid4().hex}.tmp"
    try:
        temp.write_text(json.dumps(frame, separators=(",", ":")), encoding="utf-8")
        temp.replace(root / f"{t}.json")
    finally:
        temp.unlink(missing_ok=True)
    return t


def _timestamps(paths):
    return [int(p.stem) for p in paths if len(p.stem) == 13 and not p.stem.startswith("0")
            and p.stem.isascii() and p.stem.isdigit() and int(p.stem) % (15 * MINUTE) == 0]


class FyCache:
    def __init__(self, root=ROOT, profile=PROFILE):
        self.root, self.profile = root, profile
        self.index = {}
        self.lock = Lock()
        self.stop = Event()
        self.status = "starting"
        self.checked = self.next_check = 0
        self._seen = {}

    def restore(self, now):
        # 仅在目录变化时读取文件。重启时重新检查缓存内容，不信任残缺 JSON。
        known = {}
        for t in sorted(_timestamps(self.root.glob("*.json")), reverse=True):
            file = self.root / f"{t}.json"
            try:
                if not _in_window(t, now):
                    if t <= now - DAY:
                        file.unlink(missing_ok=True)
                    continue
                signature = file.stat().st_mtime_ns
                if t in self._seen and self._seen[t][0] == signature:
                    known[t] = self._seen[t]
                else:
                    frame = _read(file, t)
                    if frame["produced"] <= now:
                        known[t] = signature, {k: frame[k] for k in ("t", "start", "end", "produced")}
            except (OSError, ValueError, OverflowError):
                logger.warning("略过无效风云区域帧 %d", t)
        self._seen = known
        with self.lock:
            self.index = {t: entry[1] for t, entry in known.items()}

    def consume(self, now):
        # 下载程序在两份都校验通过后才发布数字目录。只清理本应用生成的指定原件。
        inbox = self.root / "inbox"
        for t in _timestamps(inbox.glob("*")):
            folder = inbox / str(t)
            if not folder.is_dir() or folder.is_symlink() or folder.is_junction():
                continue
            files = {}
            for p in folder.glob("*.NC"):
                item = parse_name(p.name)
                if item and item[1] == t and p.is_file() and not p.is_symlink():
                    files[item[0]] = p
            if not _in_window(t, now) or len(files) != 2:
                continue
            try:
                publish(self.root, files["CLM"], files["CTH"], now)
            except (ValueError, OSError):
                logger.warning("风云原件无法解码，跳过时次 %d", t)
                continue
            for path in files.values():
                path.unlink(missing_ok=True)
            if not any(folder.iterdir()):
                folder.rmdir()

    async def tick(self, now, fetch):
        self.restore(now)
        enabled = self.root / fy_session.ENABLED
        if os.getenv("WEATHER_OFFLINE") == "1" or not enabled.is_file():
            self.status = "offline" if os.getenv("WEATHER_OFFLINE") == "1" else "manual"
            self.next_check = 0
            return
        self.status = "updating"
        self.checked = now
        try:
            self.consume(now)
            self.restore(now)
            newest = max(self.index, default=0)
            latest = await fetch(self.root / "inbox", newest, now)
            finished = now_ms()
            self.consume(finished)
            self.restore(finished)
            if latest not in self.index:
                raise ValueError("最新配对未能入库")
            self.status = "ok"
        except LoginRequired:
            self.status = "login"
            self.next_check = 0
        except Exception as exc:
            logger.warning("风云同步失败 (%s)，保留此前的有效观测", type(exc).__name__)
            self.status = "error"

    def run(self):
        retry_after = 0
        while not self.stop.is_set():
            try:
                now = now_ms()
                self.restore(now)
                retry_after = fy_session.backend_tick(self.root, now, retry_after)
                fy_daily.sync(self.root, now_ms(), max(self.index, default=0))
                self.status, self.checked, self.next_check = fy_session.status(self.root, now_ms())
            except Exception as exc:
                self.status = "error"
                logger.warning("风云缓存不可用 (%s)", type(exc).__name__)
            self.stop.wait(5)

    def snapshot(self):
        now = now_ms()
        with self.lock:
            frames = [v for t, v in self.index.items() if _in_window(t, now)]
        # 登录状态和手动更新资格共用同一次心跳，避免目录刷新间隔内提示与按钮相互矛盾。
        session = fy_session.status(self.root, now)
        newest = max((f["t"] for f in frames), default=0)
        return dict(source="fy4b", status=session[0], frames=frames,
                    checked=session[1], nextCheck=0,
                    daily=fy_daily.view(self.root, now, newest, session=session))

    def get(self, t):
        with self.lock:
            if t not in self.index or not _in_window(t, now_ms()):
                return None
        try:
            frame = _read(self.root / f"{t}.json", t)
            return frame if frame["produced"] <= now_ms() else None
        except (OSError, ValueError, OverflowError):
            return None


_cache = FyCache()


@asynccontextmanager
async def lifespan(app):
    _cache.stop.clear()
    worker = Thread(target=_cache.run, daemon=True, name="fy4b")
    worker.start()
    try:
        yield
    finally:
        _cache.stop.set()
        worker.join(timeout=.5)


router = APIRouter(prefix="/api/clouds/fy4b", tags=["风云四号"], lifespan=lifespan)


@router.get("")
def observations():
    return JSONResponse(_cache.snapshot(), headers={"Cache-Control": "no-store"})


class Startup(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Refresh(Startup):
    day: str
    revision: str
    confirm: StrictBool


def _request(request, confirmation=None):
    origin = request.headers.get("origin")
    if origin is not None and origin not in ("http://127.0.0.1:5173", "http://localhost:5173"):
        raise HTTPException(403, "仅允许本机项目发起风云更新。")
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "请使用 JSON 提交。")
    try:
        fy_daily.request(_cache.root, now_ms(), max(_cache.index, default=0), confirmation)
    except fy_daily.Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    return observations()


@router.post("/start")
def start(request: Request, body: Startup):
    return _request(request)


@router.post("/refresh")
def refresh(request: Request, body: Refresh):
    if not body.confirm:
        raise HTTPException(422, "请先确认本次风云更新。")
    return _request(request, (body.day, body.revision))


@router.get("/{t}")
def observation(t: int):
    frame = _cache.get(t)
    if frame is None:
        raise HTTPException(404, "所选风云观测不可用")
    return JSONResponse(frame, headers={"Cache-Control": "no-store"})
