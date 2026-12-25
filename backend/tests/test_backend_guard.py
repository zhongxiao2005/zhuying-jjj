"""只启动临时目录中使用随机回环端口的测试应用，不访问真实机位库、云图或账户。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
from threading import Thread
import time

ROOT = Path(__file__).resolve().parents[2]
API_MAJOR = json.loads((ROOT / "api-version.json").read_text(encoding="utf-8"))["major"]
APP = """
import json
import os
from pathlib import Path
from fastapi import FastAPI

assert not os.getenv("DATABASE_URL")
with Path("starts").open("a") as handle:
    handle.write(str(os.getpid()) + chr(10))
app = FastAPI()

@app.get("/api/health")
def health():
    # 实际云图模块使用原生扩展。在管道线程开始等待后也必须能够加载。
    import numpy
    assert numpy.asarray([1]).sum() == 1
    if Path("crash").exists():
        Path("crash").unlink()
        os._exit(3)
    state = json.loads(Path(".tools/backend/vTEST_MAJOR.json").read_text())
    assert app.state.control_instance == state["instance"]
    return {"service": "zhuying", "status": "ok", "version": "TEST_MAJOR.0.0", "pid": os.getpid()}
"""


def isolated_project(root, primary):
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(3)]
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        ports = [primary] + [sock.getsockname()[1] for sock in sockets]
    assert all(p > 8003 for p in ports)
    (root / "scripts").mkdir()
    shutil.copyfile(ROOT / "api-version.json", root / "api-version.json")
    source = (ROOT / "scripts/backend.py").read_text(encoding="utf-8")
    defaults = "8000, 8001, 8002, 8003"
    assert source.count(defaults) == 1
    source = source.replace(defaults, ", ".join(map(str, ports)))
    (root / "scripts/backend.py").write_text(source, encoding="utf-8")
    shutil.copyfile(ROOT / "scripts/backend_guard.py", root / "scripts/backend_guard.py")
    app = root / "backend" / "app"
    app.mkdir(parents=True)
    (app / "__init__.py").touch()
    (app / "main.py").write_text(APP.replace("TEST_MAJOR", str(API_MAJOR)), encoding="utf-8")
    return ports[1]


def run(root, action, script="backend_guard.py"):
    result = subprocess.run([sys.executable, f"scripts/{script}", action], cwd=root,
                            env={**os.environ, "DATABASE_URL": "must-be-ignored", "PYTHONPATH": ""},
                            stdin=subprocess.DEVNULL, capture_output=True,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                            timeout=35)
    assert result.returncode == (10 if action == "check" else 0), (result.stdout, result.stderr)
    return result.stdout


@contextmanager
def occupied_port(*, version="42.0.0"):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            if version is not None:
                self.wfile.write(json.dumps({"service": "zhuying", "status": "ok",
                                             "version": version}).encode("ascii"))

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join(timeout=2)


def health(port):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.5)
    try:
        conn.request("GET", "/api/health")
        return json.loads(conn.getresponse().read())
    except (OSError, http.client.HTTPException):
        return {}
    finally:
        conn.close()


def test_detached_recovery_reuse_and_deliberate_stop(tmp_path):
    try:
        with occupied_port() as primary:
            port = isolated_project(tmp_path, primary)
            with ThreadPoolExecutor(max_workers=3) as pool:
                attempts = [pool.submit(run, tmp_path, "start") for _ in range(3)]
                assert all(str(port).encode() in task.result() for task in attempts)
            previous = health(port)["pid"]
            assert health(primary)["version"] == "42.0.0"
        # 低位端口已空闲，再次启动仍复用高位端口，且不重新执行依赖安装或 seed。
        assert str(port).encode() in run(tmp_path, "check", "backend.py")
        assert str(port).encode() in run(tmp_path, "start")
        assert health(port)["pid"] == previous
        (tmp_path / "crash").touch()
        assert health(port) == {}
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and not health(port):
            time.sleep(0.25)
        current = health(port)["pid"]
        assert current != previous
        assert (tmp_path / "starts").read_text().splitlines() == [str(previous), str(current)]
    finally:
        if (tmp_path / "scripts/backend_guard.py").is_file():
            run(tmp_path, "stop")
    time.sleep(1.5)
    assert health(port) == {}
    assert not (tmp_path / f".tools/backend/v{API_MAJOR}.json").exists()
    assert b"No managed API" in run(tmp_path, "stop")


def test_unknown_port_and_stale_state_never_claim_another_process(tmp_path):
    with occupied_port(version=None) as primary:
        isolated_project(tmp_path, primary)
        state = tmp_path / f".tools/backend/v{API_MAJOR}.json"
        state.parent.mkdir(parents=True)
        state.write_text(json.dumps({"port": primary, "instance": "stale"}))
        assert b"No managed API" in run(tmp_path, "stop")
        result = subprocess.run([sys.executable, "scripts/backend_guard.py", "start"], cwd=tmp_path,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                                capture_output=True, timeout=5)
        assert result.returncode == 1
        assert b"No process was stopped" in result.stderr
        assert not (tmp_path / "starts").exists()


def test_orphan_recovery_honors_stop_and_port_owner(tmp_path):
    with occupied_port(version=None) as primary:
        isolated_project(tmp_path, primary)
        state = tmp_path / f".tools/backend/v{API_MAJOR}.json"
        state.parent.mkdir(parents=True)
        record = {"port": primary, "instance": "a" * 32}
        state.write_text(json.dumps(record))
        run(tmp_path, "recover")
        assert not (tmp_path / "starts").exists()
    # 旧进程已死且显式执行了停止。即使 Vite 先前已经排队，也不能再恢复。
    run(tmp_path, "stop")
    run(tmp_path, "recover")
    assert not state.exists() and not (tmp_path / "starts").exists()


def test_recovery_skips_compatible_api_on_another_port(tmp_path):
    for major in (API_MAJOR, API_MAJOR + 1):
        root = tmp_path / str(major)
        root.mkdir()
        with occupied_port(version=f"{major}.0.0") as primary:
            port = isolated_project(root, primary)
            state = root / f".tools/backend/v{API_MAJOR}.json"
            state.parent.mkdir(parents=True)
            record = {"port": port, "instance": "c" * 32}
            state.write_text(json.dumps(record))
            # 使用真实隔离端口做健康检查。拦在派生进程前，分别验证前置检查
            # 和已排队的 resume 都会让位给另一个端口上的兼容 API。
            (root / "scripts/check_peer.py").write_text("""
import backend_guard as guard
def duplicate(*args):
    raise AssertionError("duplicate API")
guard.launch_watch = guard.supervise = duplicate
guard.recover()
guard.watch()
""", encoding="utf-8")
            run(root, "verify", "check_peer.py")
            assert json.loads(state.read_text()) == record
            assert not (root / "starts").exists()
            assert health(primary)["version"] == f"{major}.0.0"


def test_stop_during_guard_takeover_cancels_resume(tmp_path):
    with occupied_port() as primary:
        port = isolated_project(tmp_path, primary)
        state = tmp_path / f".tools/backend/v{API_MAJOR}.json"
        state.parent.mkdir(parents=True)
        record = {"port": port, "instance": "b" * 32}
        state.write_text(json.dumps(record))
        # 隔离副本停在 resume 完成检查、尚未发布状态的窗口。此时 stop
        # 只能读到旧记录，必须等它发出对应的停止信号再让接管进程继续。
        script = tmp_path / "scripts/backend_guard.py"
        source = script.read_text(encoding="utf-8")
        script.write_text(source.replace("temp.replace(STATE)", """old_signal = stop_signal(read_state())
        Path("taking-over").touch()
        deadline = time.monotonic() + 10
        while not old_signal.exists():
            assert time.monotonic() < deadline
            time.sleep(.02)
        temp.replace(STATE)
        if not signal.exists():
            Path("missed-stop").touch()"""), encoding="utf-8")
        try:
            run(tmp_path, "recover")
            deadline = time.monotonic() + 8
            while not (tmp_path / "taking-over").exists() and time.monotonic() < deadline:
                time.sleep(.02)
            assert (tmp_path / "taking-over").exists()
            assert json.loads(state.read_text()) == record
            assert b"Managed API stopped" in run(tmp_path, "stop")
            assert not (tmp_path / "missed-stop").exists()
            assert not state.exists() and not list(state.parent.glob("*.stop"))
            run(tmp_path, "recover")
            assert not (tmp_path / "starts").exists()
        finally:
            run(tmp_path, "stop")


def test_stop_follows_state_change_until_guard_releases_lock(tmp_path):
    with occupied_port() as primary:
        port = isolated_project(tmp_path, primary)
    # 模拟已有版本的守护持锁接管并换号，最后异常退出留下状态。
    # 仅在隔离目录中交换文件，不启动 API 或向 PID 发送信号。
    helper = tmp_path / "scripts/takeover.py"
    helper.write_text("""
import json
from pathlib import Path
import sys
import time
from backend_guard import exclusive, STATE, stop_signal

with exclusive() as acquired:
    assert acquired
    for marker in ['a', 'b']:
        state = {'port': int(sys.argv[1]), 'instance': marker * 32}
        STATE.write_text(json.dumps(state))
        Path('locked').touch()
        deadline = time.monotonic() + 6
        while not stop_signal(state).exists():
            assert time.monotonic() < deadline
            time.sleep(.02)
""", encoding="utf-8")
    with ThreadPoolExecutor(max_workers=1) as pool:
        handoff = pool.submit(run, tmp_path, str(port), helper.name)
        deadline = time.monotonic() + 6
        while not (tmp_path / "locked").exists() and time.monotonic() < deadline:
            time.sleep(.02)
        assert (tmp_path / "locked").exists()
        assert b"Managed API stopped" in run(tmp_path, "stop")
        handoff.result()
    state = tmp_path / f".tools/backend/v{API_MAJOR}.json"
    assert not state.exists() and not list(state.parent.glob("*.stop"))


def test_frontend_recovers_interrupted_guard(tmp_path):
    with occupied_port() as primary:
        port = isolated_project(tmp_path, primary)
        # 只让隔离副本在第一次写完状态后异常退出，验证真正的跨进程恢复。
        script = tmp_path / "scripts/backend_guard.py"
        source = script.read_text(encoding="utf-8")
        script.write_text(source.replace("temp.replace(STATE)", """temp.replace(STATE)
        if Path('interrupt').exists():
            Path('interrupt').unlink()
            os._exit(7)"""), encoding="utf-8")
        (tmp_path / "interrupt").touch()
        crash = subprocess.run([sys.executable, str(script), "watch", str(port)], cwd=tmp_path, timeout=8)
        assert crash.returncode == 7
        try:
            module = (ROOT / "frontend/guardWatch.js").as_uri()
            test = f"""
                import {{ watchGuard }} from '{module}'
                import {{ spawn }} from 'node:child_process'
                const stop = watchGuard(process.cwd(), {API_MAJOR}, {{
                  interval:50, stale:0,
                  launch: (_, args, opts) => spawn(process.env.TEST_PYTHON, args, opts)
                }})
                setTimeout(stop, 600)
            """
            subprocess.run(["node", "--input-type=module", "-e", test], cwd=tmp_path,
                           env={**os.environ, "TEST_PYTHON": sys.executable, "DATABASE_URL": "must-be-ignored"},
                           check=True, timeout=8)
            deadline = time.monotonic() + 12
            while not health(port) and time.monotonic() < deadline:
                time.sleep(0.15)
            pid = health(port)["pid"]
            run(tmp_path, "recover")
            assert health(port)["pid"] == pid
        finally:
            run(tmp_path, "stop")
        assert not health(port)
