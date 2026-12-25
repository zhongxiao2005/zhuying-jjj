"""专用采集进程与 API 仅通过本地心跳、开关和已校验的帧通信。"""
from contextlib import contextmanager
import errno
import json
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "fy_observations.py"
ENABLED = "session.enabled"  # 不能沿用 V50 的 enabled，否则旧版 API 会抢占同一个浏览器目录。
LIVE = {"authorizing", "starting", "updating", "ok", "error"}
EXPIRE = 60_000
SHUTDOWN = b"shutdown:enabled"
SHUTDOWN_OFF = b"shutdown:off"


@contextmanager
def exclusive(root, name="session.lock"):
    root.mkdir(parents=True, exist_ok=True)
    with (root / name).open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_NB | fcntl.LOCK_EX)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            yield False
        else:
            yield True


def report(cache, now):
    # 严格限制状态内容，不写入网页、地址、异常详情或登录资料。
    data = dict(status=cache.status, heartbeat=now, checked=cache.checked, nextCheck=cache.next_check)
    temp = cache.root / f"session.{uuid4().hex}.tmp"
    try:
        temp.write_text(json.dumps(data), encoding="utf-8")
        temp.replace(cache.root / "session.json")
    finally:
        temp.unlink(missing_ok=True)


def status(root, now):
    if os.getenv("WEATHER_OFFLINE") == "1":
        return "offline", 0, 0
    if (root / "session.stop").exists():
        return "manual", 0, 0
    try:
        state = json.loads((root / "session.json").read_bytes())
        key, beat, checked, due = (state[k] for k in ("status", "heartbeat", "checked", "nextCheck"))
        if all(type(t) is int and 0 <= t < 10**13 for t in (beat, checked, due)):
            if key in LIVE and -1000 <= now - beat < EXPIRE:
                return key, checked, due
            if key in ("login", "stopped"):
                return key, checked, 0
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return ("stopped" if (root / ENABLED).is_file() else "manual"), 0, 0


def launch(*, interactive):
    # 控制台、uvicorn 或网页关闭都不应关闭同一用户的登录窗口。
    options = (dict(creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)
               if os.name == "nt" else dict(start_new_session=True))
    return subprocess.Popen(
        [sys.executable, str(SCRIPT), "worker" if interactive else "resume"],
        cwd=SCRIPT.parents[1], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, close_fds=True, **options,
    )


def finish_shutdown(root):
    """调用者持有会话锁。旧版接到 stop 后会移除 enabled，按停机前的设置恢复。"""
    stop = root / "session.stop"
    if not stop.is_file():
        return
    mode = stop.read_bytes()
    if mode == SHUTDOWN:
        (root / ENABLED).touch()
    if mode in (SHUTDOWN, SHUTDOWN_OFF):
        stop.unlink(missing_ok=True)


def backend_tick(root, now, retry_after):
    # 停止后端后保留会话但暂停下载。仅恢复用户已主动启用的采集，绝不自动弹出登录框。
    root.mkdir(parents=True, exist_ok=True)
    # V51 的采集器看到旧心跳就会按固定间隔下载。新版存活信号与单次授权分开。
    beat = root / "api.online"
    if os.getenv("WEATHER_OFFLINE") == "1":
        beat.unlink(missing_ok=True)
        return retry_after
    beat.touch()
    if (root / "session.stop").is_file():
        # 上次启动器如被意外关闭，在旧采集器已退出后收尾。显式停用的空标记永远保留。
        with exclusive(root) as acquired:
            if acquired:
                finish_shutdown(root)
    if now >= retry_after and (root / ENABLED).is_file() and status(root, now)[0] == "stopped":
        with exclusive(root) as acquired:
            if not acquired:
                return retry_after
        launch(interactive=False)
        return now + 120_000
    return retry_after


def online(root, now):
    try:
        return 0 <= now - int((root / "api.online").stat().st_mtime * 1000) < EXPIRE
    except OSError:
        return False
