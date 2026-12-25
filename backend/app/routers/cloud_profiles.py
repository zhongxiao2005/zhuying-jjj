"""单队列预取未来 48 小时的 CMA 云层剖面，手动选择的有效预报帧优先。"""

import json
import logging
import os
import re
from threading import Event, Lock, Thread
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..cma_cloud import _BOUNDS, _BOX
from ..cma_profile import LEVELS, profile_frame
from . import clouds

router = APIRouter(prefix="/api/clouds", tags=["区域云图"])
logger = logging.getLogger(__name__)
_WIDTH, _HEIGHT = _BOX[2] - _BOX[0], _BOX[3] - _BOX[1]
_NAME = re.compile(r"profile-(\d{13})-(\d{13})\.json")
_STEP = 3 * clouds._HOUR
_AUTO_RETRY_MS = 90_000
_MANUAL_RETRY_MS = 10_000


def _read(path, limit):
    try:
        with path.open("rb") as stream:
            raw = stream.read(limit + 1)
        if len(raw) <= limit:
            return json.loads(raw)
    except (OSError, ValueError, OverflowError, RecursionError):
        pass
    return None


def _forecast(key, now):
    # 不调用 snapshot，读取剖面不能触发新的预报批次或补齐整条时间轴。
    forecast = clouds._caches["forecast"]
    if not forecast._eligible(*key, now):
        return False
    with forecast.lock:
        frame = forecast.frames.get(key)
    if clouds._valid(frame, *key):
        return True
    run, t = key
    path = forecast.directory / f"forecast-{run}-{t}.json"
    return clouds._valid(_read(path, 149_999), *key)


def _valid(frame, key):
    if not isinstance(frame, dict) or frame.keys() != {"run", "t", "bounds", "width", "height", "levels"}:
        return False
    if any(type(frame[k]) is not int for k in ("run", "t", "width", "height")):
        return False
    if ((frame["run"], frame["t"]) != key or frame["bounds"] != _BOUNDS
            or (frame["width"], frame["height"]) != (_WIDTH, _HEIGHT)):
        return False
    levels = frame["levels"]
    if not isinstance(levels, list) or len(levels) != len(LEVELS):
        return False
    previous = None
    for level, hpa in zip(levels, LEVELS):
        if not isinstance(level, dict) or level.keys() != {"hpa", "height", "water"}:
            return False
        if type(level["hpa"]) is not int or level["hpa"] != hpa:
            return False
        for name, low, high in (("height", -1000, 20_000), ("water", 0, 50_000)):
            values = level[name]
            if not isinstance(values, list) or len(values) != _WIDTH * _HEIGHT:
                return False
            if not all(type(v) is int and low <= v <= high for v in values):
                return False
        if previous and any(a >= b for a, b in zip(previous, level["height"])):
            return False
        previous = level["height"]
    return True


class ProfileCache:
    def __init__(self, directory=clouds._CACHE / "volume"):
        self.directory = directory
        self.lock = Lock()
        self.frames = {}
        self.disk = {}
        self.retry_at = {}
        self.active = self.pending = None
        self.running = False
        self.wake = Event()
        self.times = ()
        self.last_window_start = None
        self.target = 0
        self.attempted = set()
        self.next_cleanup = 0

    def _path(self, key):
        return self.directory / f"profile-{key[0]}-{key[1]}.json"

    def _stamp(self, key):
        try:
            stat = self._path(key).stat()
            return stat.st_mtime_ns, stat.st_size, stat.st_ino
        except OSError:
            return None

    def _disk_status(self, key):
        # 清单只看文件指纹。新文件或被替换的文件由后台校验一次，损坏的文件同样记住。
        stamp = self._stamp(key)
        if stamp is None:
            return False
        previous, valid = self.disk.get(key, (None, False))
        return valid if previous == stamp else None

    def _restore(self, key):
        stamp = self._stamp(key)
        if stamp is None or self.disk.get(key) == (stamp, False):
            return None
        frame = _read(self._path(key), 1_000_000)
        valid = _valid(frame, key)
        self.disk[key] = stamp, valid
        return frame if valid else None

    def _cleanup(self, now):
        eligible = clouds._caches["forecast"]._eligible
        self.frames = {k: v for k, v in self.frames.items() if eligible(*k, now)}
        self.retry_at = {k: v for k, v in self.retry_at.items() if v > now and eligible(*k, now)}
        if now < self.next_cleanup:
            return
        self.next_cleanup = now + 60_000
        self.disk = {k: v for k, v in self.disk.items() if eligible(*k, now)}
        try:
            for path in self.directory.glob("profile-*.json"):
                match = _NAME.fullmatch(path.name)
                if match and not eligible(*map(int, match.groups()), now):
                    path.unlink(missing_ok=True)
        except OSError:
            logger.warning("云层剖面缓存清理失败")

    def _save(self, key, frame):
        path = self._path(key)
        temp = path.with_suffix(f".{uuid4().hex}.tmp")
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            temp.write_text(json.dumps(frame, separators=(",", ":")), encoding="utf-8")
            temp.replace(path)
            return self._stamp(key)
        except OSError:
            logger.warning("云层剖面缓存写入失败，继续使用内存数据")
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass

    def _remember(self, key, frame):
        # 常驻最近两帧供相邻时次来回切换，其余命中时从本地按需读取。
        self.frames.pop(key, None)
        self.frames[key] = frame
        if len(self.frames) > 2:
            self.frames.pop(next(iter(self.frames)))

    def _retry_after(self, key, now):
        remaining = self.retry_at.get(key, 0) - now - (_AUTO_RETRY_MS - _MANUAL_RETRY_MS)
        return max(0, (remaining + 999) // 1000)

    def _manual_retry(self, key, now):
        # 只解除本帧的自动退避。运行中的长队列还用 attempted 防止失败后立即循环重试。
        if key != self.active and not self._retry_after(key, now):
            self.retry_at.pop(key, None)
            self.attempted.discard(key)

    def _batch(self, now, offline, retry=False, *, times=None):
        """在锁内生成元数据和下一项工作，普通预报可能仍在异步补帧。"""
        times = self.times if times is None else times
        base = clouds._caches["forecast"]
        with base.lock:
            available = set(base.frames)
            busy = base.busy
            planning = busy and not base.keys
            # 新批次全部失败时，保留上次有数据的批次。未加载成功的计划不能挤掉有效缓存。
            candidates = available | base.keys if busy or not available else available
        # 计划确定前可展示已恢复的一轮。确定后整批转入新一轮，不拼接不同起报时间。
        run = max((r for r, t in candidates if t in times and r <= t
                   and r % (4 * _STEP) == 2 * _STEP and base._eligible(r, t, now)), default=None)
        frames, work = [], []
        if run is not None:
            for t in times:
                key = run, t
                status = "unavailable"
                if key not in available or not base._eligible(run, t, now):
                    if busy:
                        status = "queued"
                elif key in self.frames:
                    status = "ready"
                elif key == self.active:
                    status = "loading"
                else:
                    disk = self._disk_status(key)
                    if retry and not offline and disk is False:
                        self._manual_retry(key, now)
                    if disk:
                        status = "ready"
                    elif disk is None or (not offline and key not in self.attempted
                                          and now >= self.retry_at.get(key, 0)):
                        status = "queued"
                        # 先检查已有文件，避免把远处的可用时次卡在首帧长下载之后。
                        if disk is None or not planning:
                            work.append((disk is not None, abs(t - self.target), key))
                frames.append({"run": run, "t": t, "status": status})
        return frames, min(work)[2] if work else None, busy

    def _start(self, key=None):
        if self.running:
            self.wake.set()
            return True
        self.running = True
        self.active = key
        try:
            Thread(target=self._refresh, args=(key,), daemon=True, name="cloud-profile").start()
        except RuntimeError:
            self.running = False
            self.active = None
            return False
        return True

    def prefetch(self, at=None, retry=False):
        now = clouds._now()
        end = now + 48 * clouds._HOUR
        target = at if at is not None and now <= at <= end else now
        base = clouds._caches["forecast"]
        base.snapshot(at=target)
        with self.lock:
            self.target = target
            return self._window(now, schedule=True, retry=retry)

    def _window(self, now, *, schedule, retry=False):
        """锁内检查当前窗口。只读时不覆盖地图时间轴的优先级或队列。"""
        offline = os.getenv("WEATHER_OFFLINE") == "1"
        if schedule:
            self._cleanup(now)
        # 右端开区间多留一步，恰好整 3 小时为 17 帧，其余时刻包含插值两端共 18 帧。
        times = range(now // _STEP * _STEP, now + 48 * clouds._HOUR + _STEP, _STEP)
        frames, task, busy = self._batch(now, offline, schedule and retry, times=times)
        if schedule:
            self.last_window_start = times.start
            self.times = times
            if (task or busy) and not self._start():
                for frame in frames:
                    if frame["status"] == "queued":
                        frame["status"] = "unavailable"
            if not self.running:
                self.times = ()
        # 有多个失败时次时，最早可重试的帧决定按钮倒计时。其余帧各自保留保护期。
        failed = [(f["run"], f["t"]) for f in frames if f["status"] == "unavailable"]
        wait = min((self._retry_after(k, now) for k in failed if k in self.retry_at), default=0)
        return {"offline": offline, "refreshing": self.running or busy, "frames": frames,
                "retry_after": 0 if offline else wait,
                "expected": len(times), "ready": sum(f["status"] == "ready" for f in frames)}

    def control(self, refresh=False):
        """调用方已按需刷新分层预报。跟进同批次帧，不再次发起目录请求。"""
        now = clouds._now()
        with self.lock:
            schedule = refresh and os.getenv("WEATHER_OFFLINE") != "1"
            if schedule and not self.running and not now <= self.target <= now + 48 * clouds._HOUR:
                self.target = now
            result = self._window(now, schedule=schedule, retry=True)
            frames = result.pop("frames")
            # 单独刷新分层时，分层任务不计作立体云任务。
            result["refreshing"] = self.running
            result["latest"] = max((f["t"] for f in frames if f["status"] == "ready"), default=0)
            result["issue"] = (not self.running and not result["offline"]
                               and result["ready"] < result["expected"]
                               and now // _STEP * _STEP == self.last_window_start)
            if result["issue"]:
                result["reason"] = "部分立体云时次缺失" if frames else "分层预报尚未就绪"
            return result

    def _fetch(self, key):
        # 等待期间可能已有本地剖面。检查旧文件只更新索引，避免逐一加载到两帧内存缓存。
        with self.lock:
            if key in self.frames:
                return
            disk = self._disk_status(key)
            if disk is None:
                self._restore(key)
                return
            if disk or key in self.attempted:
                return
            self.attempted.add(key)
        if os.getenv("WEATHER_OFFLINE") == "1" or not _forecast(key, clouds._now()):
            return
        frame = profile_frame({"run": key[0], "t": key[1]})
        if not _valid(frame, key):
            raise ValueError("云层剖面数据异常")
        if _forecast(key, clouds._now()):
            stamp = self._save(key, frame)
            with self.lock:
                if stamp:
                    self.disk[key] = stamp, True
                else:
                    self.retry_at[key] = clouds._now() + _AUTO_RETRY_MS
                self._remember(key, frame)

    def _refresh(self, key):
        while True:
            try:
                if key:
                    self._fetch(key)
            except Exception as exc:
                logger.warning("云层剖面 %d 获取失败 (%s)", key[1], type(exc).__name__)
                with self.lock:
                    self.retry_at[key] = clouds._now() + _AUTO_RETRY_MS
            with self.lock:
                self.active = None
                key, self.pending = self.pending, None
                busy = False
                if not key and self.times:
                    _, key, busy = self._batch(clouds._now(), os.getenv("WEATHER_OFFLINE") == "1")
                if not key and not busy:
                    self.times = ()
                    self.attempted.clear()
                    self.running = False
                    return
                self.active = key
                self.wake.clear()
            if not key:
                # 只在普通预报仍在刷新时等待。用户选择新时次立即唤醒，无需页面持续轮询。
                self.wake.wait(0.5)

    def snapshot(self, run, t, cached=False, retry=False):
        key = run, t
        with self.lock:
            now = clouds._now()
            offline = os.getenv("WEATHER_OFFLINE") == "1"
            meta = {"offline": offline, "retry_after": 0}
            self._cleanup(now)
            if not _forecast(key, now):
                return {**meta, "status": "unavailable", "reason": "该时次预报尚未就绪或已过期"}
            # 包括切回当前帧、命中缓存，都撤销上次待取的选择。正在下载的一帧允许完成。
            if not cached:
                self.pending = None
            frame = self.frames.get(key)
            if frame is None:
                frame = self._restore(key)
            if frame is not None:
                self._remember(key, frame)
                return {**meta, "status": "ready", "frame": frame}
            if offline:
                return {**meta, "status": "unavailable", "reason": "离线且没有该时次的云层剖面"}
            meta["retry_after"] = self._retry_after(key, now)
            if cached:
                return {**meta, "status": "unavailable", "reason": "该时次剖面尚未缓存"}
            if retry:
                self._manual_retry(key, now)
            if key in self.retry_at:
                return {**meta, "status": "unavailable", "reason": "云层剖面获取失败，请稍后重试"}
            if not self.running:
                if not self._start(key):
                    return {**meta, "status": "unavailable", "reason": "云层剖面任务暂时无法启动"}
            elif key != self.active:
                self.attempted.discard(key)
                self.pending = key
                self.wake.set()
            return {**meta, "status": "loading"}


_cache = ProfileCache()


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run: int = Field(ge=10**12, lt=10**13)
    t: int = Field(ge=10**12, lt=10**13)
    cached: int = Field(default=0, ge=0, le=1)
    retry: bool = False


class Window(BaseModel):
    model_config = ConfigDict(extra="forbid")
    at: int | None = None
    retry: bool = False


@router.get("/profiles", summary="预取未来 48 小时的京津冀云层剖面并查询各时次进度")
def cloud_profiles(window: Annotated[Window, Query()]):
    return JSONResponse(_cache.prefetch(window.at, retry=window.retry), headers={"Cache-Control": "no-store"})


@router.get("/profile", summary="读取所选 CMA 预报时次的京津冀云层剖面")
def cloud_profile(selection: Annotated[Selection, Query()]):
    return JSONResponse(_cache.snapshot(selection.run, selection.t, selection.cached, retry=selection.retry),
                        headers={"Cache-Control": "no-store"})
