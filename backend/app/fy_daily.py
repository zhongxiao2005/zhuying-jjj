"""风云采集按北京时间和真实项目启动去重。日记录由 API 推进，停用时取消未完成任务。"""
from datetime import datetime, timedelta, timezone
import json
from threading import Lock
from uuid import uuid4

from . import fy_session

_BEIJING = timezone(timedelta(hours=8))
_LOCK = Lock()
_BUSY = {"pending", "updating"}
_READY = {"ok", "error"}
_STATES = _BUSY | {"idle", "updated", "unchanged", "error", "login"}
# 兼容升级时仍持有登录会话的 V51 进程。它只认此文件最近 60 秒的修改时间，
# 且两次检查至少间隔 5 分钟。新版进程额外校验单次授权并在联网前删除它。
_PERMIT = "api.active"


class Conflict(Exception):
    pass


def day_key(now):
    return datetime.fromtimestamp(now / 1000, _BEIJING).date().isoformat()


def _save(path, data):
    temp = path.with_suffix(f".{uuid4().hex}.tmp")
    try:
        temp.write_text(json.dumps(data), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def _record(root, now, checked, newest):
    today = day_key(now)
    empty = dict(day=today, revision="idle", state="idle", requested=0, checked=0, sent=0, before=0)
    try:
        data = json.loads((root / "daily.json").read_bytes())
        if (not isinstance(data, dict) or data["state"] not in _STATES
                or not isinstance(data["revision"], str) or not isinstance(data["day"], str)
                or any(type(data[k]) is not int or not 0 <= data[k] < 10**13
                       for k in ("requested", "checked", "sent", "before"))):
            raise ValueError
        if data["day"] == today:
            return data
        if data["day"] > today:  # 系统时钟回拨，不能重放以前的自动任务。
            raise ValueError
    except FileNotFoundError:
        # 首次升级复用旧采集记录，避免今天已取过一对又下载一次。
        stamp = max(checked, newest)
        if stamp and day_key(stamp) == today:
            return empty | dict(state="updated" if newest else "unchanged", requested=stamp,
                                checked=stamp, revision=f"prior-{stamp}")
    except (ValueError, KeyError, TypeError):
        # 记录异常时宁可少采，保留手动确认修复的通道。
        return empty | dict(state="error", revision="invalid")
    return empty


def _view(root, record, status, due, now):
    ready = (status in _READY and (root / fy_session.ENABLED).is_file()
             and record["state"] not in _BUSY)
    return {k: record[k] for k in ("day", "revision", "state", "requested", "checked")} | dict(
        canRequest=ready, nextEligible=due if due > now else 0)


def view(root, now, newest, *, session=None):
    status, checked, due = session or fy_session.status(root, now)
    return _view(root, _record(root, now, checked, newest), status, due, now)


def request(root, now, newest, confirmation=None):
    """启动通知幂等。手动操作必须与用户看到的当天版本一致，不能重放。"""
    with _LOCK, fy_session.exclusive(root, "daily.lock") as acquired:
        if not acquired:
            raise Conflict("风云任务正在处理，请稍后核对状态。")
        status, checked, due = fy_session.status(root, now)
        record = _record(root, now, checked, newest)
        public = _view(root, record, status, due, now)
        if confirmation is not None:
            if confirmation != (record["day"], record["revision"]):
                raise Conflict("风云状态已变化，请查看最新状态后重新确认。")
            if not public["canRequest"]:
                raise Conflict("风云采集器未就绪或已有任务，请先查看当前状态。")
        elif record["state"] != "idle":
            return
        elif not public["canRequest"]:
            # 后端刚恢复时保留此次启动。未启用、离线或尚未登录时不安排下载。
            if status not in ("starting", "stopped", "updating") or not (root / fy_session.ENABLED).is_file():
                return
        record.update(state="pending", requested=now, checked=0, sent=0, before=newest,
                      revision=uuid4().hex)
        _save(root / "daily.json", record)


def revoke(root):
    (root / _PERMIT).unlink(missing_ok=True)


def sync(root, now, newest):
    """心跳只推进已经登记的任务。无请求、已完成、失败、过期都不会派发。"""
    with _LOCK, fy_session.exclusive(root, "daily.lock") as acquired:
        if not acquired:
            return
        path, permit = root / "daily.json", root / _PERMIT
        status, checked, due = fy_session.status(root, now)
        record = _record(root, now, checked, newest)
        if record["state"] not in _BUSY:
            if record["revision"].startswith("prior-") and not path.exists():
                _save(path, record)
            revoke(root)
            return
        # 旧进程在心跳中确认已开始，但不会删除许可。不能让短时间内恢复的进程重复领取。
        if record["state"] == "updating" and checked >= record["sent"]:
            revoke(root)
        result = "error"
        if status == "login":
            result = "login"
        elif status in ("manual", "offline") or not (root / fy_session.ENABLED).is_file():
            pass
        elif now < record["requested"]:
            # 心跳先采样、后拿到锁，新请求可能已入队。下个心跳再处理。
            return
        elif record["state"] == "pending" and now - record["requested"] < 32 * 60_000:
            if status in _READY and due <= now:
                # 先持久化已派发状态，即使 API 在发出信号时退出，重启也不会重复下载。
                record.update(state="updating", sent=now, before=newest)
                _save(path, record)
                _save(permit, record["revision"])
            return  # 等待会话恢复或旧进程结束冷却
        elif record["state"] == "updating" and checked >= record["sent"] and status in ("ok", "error"):
            if status == "ok":
                result = "updated" if newest > record["before"] else "unchanged"
        elif record["state"] == "updating" and now - record["sent"] < (420_000 if status == "updating" else 90_000):
            return
        revoke(root)
        record.update(state=result, checked=now, revision=uuid4().hex)
        _save(path, record)


def claim(root, now):
    """后台浏览器只在 API 在线时领取匹配、未过期且未消费的授权。"""
    permit = root / _PERMIT
    if (not permit.is_file() or not fy_session.online(root, now)
            or not (root / fy_session.ENABLED).is_file() or (root / "session.stop").exists()):
        return False
    try:
        record = _record(root, now, 0, 0)
        if (record["state"] != "updating" or not 0 <= now - record["sent"] < fy_session.EXPIRE
                or json.loads(permit.read_bytes()) != record["revision"]):
            return False
        permit.unlink()
        return True
    except (ValueError, OSError):
        return False
