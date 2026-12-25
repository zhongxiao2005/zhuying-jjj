"""本机 API 守护。依赖和数据库由启动器准备，这里只管理自己创建的子进程。"""
from contextlib import contextmanager
import errno
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import subprocess
import sys
from threading import Thread
import time
from uuid import UUID, uuid4

from backend import API_MAJOR, GUARD_MAX_BACKOFF, PORTS, REUSE, check, probe, wait

SCRIPT = Path(__file__).resolve()
ROOT = SCRIPT.parents[1]
BASE = ROOT / ".tools" / "backend" / f"v{API_MAJOR}"
STATE = BASE.with_suffix(".json")


@contextmanager
def exclusive():
    """进程退出时由系统释放。遗留的锁文件或 PID 不代表实例仍在运行。"""
    BASE.parent.mkdir(parents=True, exist_ok=True)
    with BASE.with_suffix(".lock").open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            yield False
        else:
            yield True


def read_state():
    try:
        state = json.loads(STATE.read_text(encoding="ascii"))
        if (isinstance(state, dict) and type(state.get("port")) is int and state["port"] in dict(PORTS)
                and isinstance(state.get("instance"), str)
                and UUID(state["instance"]).hex == state["instance"]):
            return state
    except (OSError, ValueError):
        pass
    return None


def running():
    if STATE.exists():
        with exclusive() as acquired:
            if not acquired:
                return read_state()
    return None


def start():
    state = running()
    if state:
        return wait(state["port"], recovering=True)
    code = check(install=False)
    if code == REUSE:
        return 0
    if code == 1:
        return 1
    port = next(p for p, result in PORTS if result == code)
    launch_watch("watch", str(port))
    return wait(port)


def launch_watch(*args):
    env = os.environ.copy()
    env.pop("DATABASE_URL", None)  # 与 start-backend.bat 一致，只读本项目 .env
    flags = (subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == "nt" else 0
    subprocess.Popen([sys.executable, SCRIPT, *args], cwd=ROOT, env=env,
                     creationflags=flags, start_new_session=os.name != "nt",
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def can_resume(state):
    # 另一份本机工程可能已在其他端口提供同版或兼容新版接口。
    # 仅在自动恢复时检查约定端口，既不替换该服务，也不接管它的生命周期。
    if not state or stop_signal(state).exists() or probe(state["port"]) != "free":
        return False
    return not any(probe(port) == "ready" for port, _ in PORTS if port != state["port"])


def recover():
    with exclusive() as acquired:
        if not acquired or not can_resume(read_state()):
            return
    # 与普通启动同样脱离短命进程。子进程取得锁后会再次确认恢复意图。
    launch_watch("resume")


def stop_signal(state):
    return BASE.with_suffix(f".{state['instance']}.stop")


def stop():
    # 接管期间状态可能尚未发布或仍指向旧实例，只有拿到锁才确认已停机。
    signals = set()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        with exclusive() as acquired:
            state = read_state()
            if acquired:
                # 异常退出留下的记录也要撤销，避免前端再次恢复。
                if state:
                    STATE.unlink(missing_ok=True)
                    stop_signal(state).unlink(missing_ok=True)
                for signal in signals:
                    signal.unlink(missing_ok=True)
                print("Managed API stopped." if signals else "No managed API is running.")
                return 0
            if state:
                signal = stop_signal(state)
                if signal not in signals:
                    signal.touch()
                    signals.add(signal)
        time.sleep(0.2)
    print("API shutdown still pending. No process was forcibly stopped.", file=sys.stderr)
    return 1


def wait_for_parent():
    # 在 Windows 上阻塞读取 stdin 管道会卡住 NumPy 等原生扩展的加载。
    # Python 3.13 支持将管道设为非阻塞。父进程关闭写端时 read 返回空字节。
    if os.name == "nt":
        os.set_blocking(0, False)
    while True:
        try:
            os.read(0, 1)
            return
        except BlockingIOError:
            time.sleep(.5)


def serve(port):
    sys.path.insert(0, str(ROOT / "backend"))
    import uvicorn
    from app.main import app
    state = read_state()
    if state and state["port"] == port:
        app.state.control_instance = state["instance"]
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port,
                                          access_log=False, timeout_graceful_shutdown=8))

    def watch_parent():
        # 管道写端只归守护所有。主动停机、守护意外退出都能通知到实际服务进程，
        # 无需按 PID 结束进程，也适用于 Windows 虚拟环境的 python.exe 启动器。
        try:
            wait_for_parent()
        finally:
            server.should_exit = True

    Thread(target=watch_parent, daemon=True).start()
    server.run()


def supervise(port, signal):
    delay = 1
    while not signal.exists():
        # 更新工程时保留正在运行的旧版，但旧版退出后不能在旧端口另起新版。
        try:
            if json.loads((ROOT / "api-version.json").read_text(encoding="utf-8"))["major"] != API_MAJOR:
                logging.info("API version changed, retiring old guard")
                return
            available = probe(port) == "free"
        except (KeyError, OSError, ValueError, TypeError):
            logging.warning("Cannot verify API version or port")
            available = False
        if available:
            started = time.monotonic()
            try:
                with subprocess.Popen([sys.executable, SCRIPT, "serve", str(port)], cwd=ROOT,
                                      creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                                      stdin=subprocess.PIPE) as child:
                    logging.info("API starting on %s", port)
                    heartbeat = time.monotonic()
                    while child.poll() is None and not signal.exists():
                        time.sleep(0.5)
                        if time.monotonic() - heartbeat >= 5:
                            heartbeat = time.monotonic()
                            try:
                                os.utime(STATE)
                            except OSError as error:
                                logging.warning("Heartbeat unavailable (%s)", type(error).__name__)
                    # Popen 退出上下文时关闭 stdin 并等服务正常退出。
                if signal.exists():
                    return
                logging.warning("API exited with code %s", child.returncode)
            except OSError as error:
                logging.error("Cannot launch API (%s)", type(error).__name__)
            if time.monotonic() - started >= 60:
                delay = 1
        else:
            logging.warning("API port %s unavailable, no process stopped", port)
        logging.info("Retrying in %ss", delay)
        deadline = time.monotonic() + delay
        while time.monotonic() < deadline and not signal.exists():
            time.sleep(0.25)
        delay = min(delay * 2, GUARD_MAX_BACKOFF)


def watch(port=None):
    with exclusive() as acquired:
        if not acquired:
            return
        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s",
                            handlers=[RotatingFileHandler(BASE.with_suffix(".log"),
                                                         maxBytes=256_000, backupCount=2)])
        if port is None:
            # 只接管本版本已失锁的实例。前端不指定端口、脚本或数据库。
            # 恢复仍属原来那次启动，沿用同一停止信号。即使 stop 恰在
            # 检查端口和发布状态之间到达，supervise 也会在创建子进程前看到它。
            state = read_state()
            if not can_resume(state):
                return
            port = state["port"]
            logging.warning("Recovering interrupted guard on %s", port)
        else:
            state = {"port": port, "instance": uuid4().hex}
        signal = stop_signal(state)
        temp = STATE.with_suffix(".tmp")
        temp.write_text(json.dumps(state), encoding="ascii")
        temp.replace(STATE)
        try:
            supervise(port, signal)
        except BaseException as error:
            logging.error("Guard interrupted (%s)", type(error).__name__)
            raise
        logging.info("Guard stopped")
        STATE.unlink(missing_ok=True)
        signal.unlink(missing_ok=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["start"]:
        sys.exit(start())
    if sys.argv[1:] == ["stop"]:
        sys.exit(stop())
    if sys.argv[1:] == ["recover"]:
        sys.exit(recover())
    if sys.argv[1:] == ["resume"]:
        sys.exit(watch())
    if len(sys.argv) == 3 and sys.argv[1] in ("watch", "serve") and sys.argv[2] in {str(p) for p, _ in PORTS}:
        sys.exit((watch if sys.argv[1] == "watch" else serve)(int(sys.argv[2])))
    sys.exit("Usage: backend_guard.py start | stop | recover")
