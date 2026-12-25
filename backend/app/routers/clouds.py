"""京津冀云图按需刷新。每种来源只启动一个下载任务，拖动时间轴只读取本地帧。"""

import json
import logging
import os
import re
from pathlib import Path
from threading import Lock, Thread
from time import time
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

from ..cma_cloud import cma_frame, cma_plan
from ..nsmc_cloud import satellite_frame, satellite_plan

router = APIRouter(prefix="/api/clouds", tags=["区域云图"])
_CACHE = Path(__file__).resolve().parents[3] / ".tools" / "weather"
_HOUR = 3600_000
_AUTO_RETRY_MS = 90_000
_MANUAL_RETRY_MS = 10_000
logger = logging.getLogger(__name__)


def _now():
    return int(time() * 1000)


def _valid(frame, run, t):
    if not isinstance(frame, dict) or frame.get("t") != t or frame.get("run", 0) != run:
        return False
    if type(frame.get("width")) is not int or type(frame.get("height")) is not int:
        return False
    if t % _HOUR or (run and (run % (12 * _HOUR) != 6 * _HOUR or t % (3 * _HOUR) or t < run)):
        return False
    size = (73, 74) if run else (96, 96)
    if (frame.get("width"), frame.get("height")) != size:
        return False
    # 仅复用与本版取数网格完全一致的帧，防止新旧区域或像元中心混用。
    bounds = [112, 34.9375, 121, 44.0625] if run else [112.046875, 35.046875, 120.953125, 43.953125]
    if frame.get("bounds") != bounds:
        return False
    for key in (("total", "low", "mid", "high") if run else ("ir",)):
        values = frame.get(key)
        if not isinstance(values, list) or len(values) != size[0] * size[1]:
            return False
        limit = 100 if run else 255
        if not all(type(v) is int and 0 <= v <= limit for v in values):
            return False
    return bool(run) or min(frame["ir"]) != max(frame["ir"])


class CloudCache:
    def __init__(self, name, plan, load, directory=_CACHE):
        self.name, self.plan, self.load, self.directory = name, plan, load, directory
        self.lock = Lock()
        self.frames = {}
        self.keys = set()
        self.revision = uuid4().hex
        self.busy = self.issue = False
        self.issue_reason = None
        self.checked = self.retry_at = self.manual_at = self.target = 0

    def _eligible(self, run, t, now):
        if self.name == "satellite":
            return run == 0 and now - 24 * _HOUR < t <= now
        return now - 24 * _HOUR <= run <= now and now - 3 * _HOUR < t <= now + 51 * _HOUR

    def _restore(self, now):
        # 启动后或跨时段重刷时先恢复仍有效的局部格网。外网断开也能复用。
        pattern = re.compile(rf"{self.name}-(\d{{1,13}})-(\d{{13}})\.json")
        with self.lock:
            previous = self.frames
            existing = {k: v for k, v in previous.items() if self._eligible(*k, now)}
        for file in self.directory.glob(f"{self.name}-*.json"):
            match = pattern.fullmatch(file.name)
            if not match:
                continue
            key = tuple(map(int, match.groups()))
            try:
                if not self._eligible(*key, now):
                    file.unlink(missing_ok=True)
                elif key not in existing and file.stat().st_size < 150_000:
                    frame = json.loads(file.read_bytes())
                    if _valid(frame, *key):
                        existing[key] = frame
            except (OSError, ValueError, OverflowError):
                continue
        with self.lock:
            if previous.keys() != existing.keys():
                self.revision = uuid4().hex
            self.frames = existing

    def _save(self, key, frame):
        run, t = key
        file = self.directory / f"{self.name}-{run}-{t}.json"
        temp = file.with_suffix(f".{uuid4().hex}.tmp")
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            temp.write_text(json.dumps(frame, separators=(",", ":")), encoding="utf-8")
            temp.replace(file)
        except OSError:
            logger.warning("云图缓存写入失败，继续使用内存数据")
            temp.unlink(missing_ok=True)

    def _refresh(self, now):
        reason = None
        try:
            self._restore(now)
            if os.getenv("WEATHER_OFFLINE") == "1":
                return
            items = self.plan(now)
            pending = {(item.get("run", 0), item["t"]): item for item in items}
            with self.lock:
                self.keys = set(pending)
                self.checked = now
                for key in self.frames:
                    pending.pop(key, None)
            # 最新观测优先。预报先取所选时刻两侧，再补齐余下 48 小时。
            failures = 0
            retried = set()
            while pending and failures < 3:
                target = self.target if self.name == "forecast" else now
                key = min(pending, key=lambda k: abs(k[1] - target))
                item = pending.pop(key)
                try:
                    frame = self.load(item)
                    if not _valid(frame, *key):
                        raise ValueError("云图帧格式错误")
                except Exception as exc:
                    logger.warning("%s 云图时次 %d 获取失败 (%s)", self.name, key[1], type(exc).__name__)
                    failures += 1
                    if key not in retried and failures < 3:
                        retried.add(key)
                        pending[key] = item
                    else:
                        reason = "部分时次获取失败"
                    continue
                with self.lock:
                    self.frames[key] = frame
                    self.revision = uuid4().hex
                self._save(key, frame)
                failures = 0
        except Exception as exc:
            logger.warning("%s 云图刷新失败 (%s)", self.name, type(exc).__name__)
            reason = "天气源暂时无法连接" if isinstance(exc, OSError) else "源站目录暂不可用"
            if self.name == "forecast" and isinstance(exc, ValueError):
                reason = "源站尚无完整的 48 小时预报"
            # 跨过 3 小时边界后，旧计划的第一帧已过期，末帧也需要向后延伸。
            # 目录不可用时，仅按有效缓存计算当前窗口覆盖，不能沿用旧计划计数。
            if self.name == "forecast":
                step = 3 * _HOUR
                times = range(now // step * step, now + 48 * _HOUR + step, step)
                with self.lock:
                    run = max((r for r, t in self.frames if t in times), default=None)
                    self.keys = {(run, t) for t in times} if run is not None else set()
        finally:
            with self.lock:
                self.issue = bool(reason)
                self.issue_reason = reason
                self.busy = False
                # 跨过整点时尽快检查新增观测和覆盖时间轴末端的下一帧。
                finished = _now()
                self.manual_at = finished + _MANUAL_RETRY_MS
                self.retry_at = (finished + _AUTO_RETRY_MS if reason
                                 else min(finished + 600_000, (now // _HOUR + 1) * _HOUR))

    def _start(self, now):
        self.busy = True
        try:
            Thread(target=self._refresh, args=(now,), daemon=True, name=self.name).start()
        except RuntimeError:
            self.busy = False
            self.issue = True
            self.issue_reason = "云图任务暂时无法启动"
            self.manual_at = now + _MANUAL_RETRY_MS
            self.retry_at = now + _AUTO_RETRY_MS

    def control(self, refresh=False):
        """控制窗口只查内存进度。明确更新可提前复查目录，仍只取缺失时次。"""
        now = _now()
        offline = os.getenv("WEATHER_OFFLINE") == "1"
        with self.lock:
            if refresh and not offline and not self.busy and now >= self.manual_at:
                if not now <= self.target <= now + 48 * _HOUR:
                    self.target = now
                self._start(now)
            available = {key for key in self.frames if self._eligible(*key, now)}
            planned = {key for key in self.keys if self._eligible(*key, now)}
            if not planned and available:
                # 离线恢复或目录异常时，只统计同一批次的有效帧。
                run = max(r for r, _ in available)
                planned = {key for key in available if key[0] == run}
            ready = available & planned
            return {"ready": len(ready), "expected": len(planned), "refreshing": self.busy,
                    "offline": offline, "issue": self.issue, "reason": self.issue_reason,
                    # 新目录暂不可用时，保留旧批次仍能在地图显示的最晚时次。
                    "latest": max((t for _, t in ready or available), default=0),
                    "retry_after": 0 if offline else max(0, (self.manual_at - now + 999) // 1000)}

    def snapshot(self, at=None, revision=None, retry=False):
        now = _now()
        with self.lock:
            if at and now <= at <= now + 48 * _HOUR:
                self.target = at
            elif not self.busy:
                self.target = now
            # 手动重试只对获取失败生效，避免反复点击导致并行回源。
            remaining = max(0, self.retry_at - now - (_AUTO_RETRY_MS - _MANUAL_RETRY_MS)) if self.issue else 0
            if not self.busy and (now >= self.retry_at or (retry and self.issue and not remaining)):
                self._start(now)
            result = {"source": self.name, "revision": self.revision, "checked": self.checked,
                      "offline": os.getenv("WEATHER_OFFLINE") == "1",
                      "refreshing": self.busy, "issue": self.issue,
                      "issue_reason": self.issue_reason, "retry_after": (remaining + 999) // 1000,
                      "expected": len(self.keys), "ready": len(self.keys.intersection(self.frames))}
            if revision != self.revision:
                result["frames"] = [self.frames[k] for k in sorted(self.frames)]
            return result


_caches = {
    "satellite": CloudCache("satellite", satellite_plan, satellite_frame),
    "forecast": CloudCache("forecast", cma_plan, cma_frame),
}


@router.get("/{source}", summary="读取京津冀卫星红外云图或 CMA-GFS 分层云量")
def clouds(source: Literal["satellite", "forecast"], at: int | None = None,
           revision: str | None = Query(None, max_length=64), retry: bool = False):
    return JSONResponse(_caches[source].snapshot(at, revision, retry), headers={"Cache-Control": "no-store"})
