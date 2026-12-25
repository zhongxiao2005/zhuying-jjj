"""启动器回归。健康检查只访问随机回环端口，不启动真实 API、数据库或网页。"""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from threading import Thread
from unittest.mock import Mock, call

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = spec_from_file_location("webgis_launcher", ROOT / "scripts/backend.py")
launcher = module_from_spec(spec)
spec.loader.exec_module(launcher)
HEALTH = {"service": "zhuying", "status": "ok"}
CURRENT = {**HEALTH, "version": f"{launcher.API_MAJOR}.0.0"}


@pytest.mark.parametrize(("info", "expected"), [
    (HEALTH, "legacy"), ({**HEALTH, "version": "1.0.0"}, "legacy"),
    (CURRENT, "ready"), ({**HEALTH, "version": f"{launcher.API_MAJOR + 1}.2.3"}, "ready"),
    ({**HEALTH, "version": "0.9.1"}, "unknown"), ({**HEALTH, "version": None}, "unknown"),
    ({**HEALTH, "version": "8"}, "unknown"), ({**HEALTH, "version": ""}, "unknown"),
    ({**HEALTH, "version": "8x"}, "unknown"), ({**HEALTH, "version": 8}, "unknown"),
    ({**CURRENT, "service": "other"}, "unknown"), ({**CURRENT, "status": "failed"}, "unknown"),
    ({"service": "zhuying"}, "unknown"), ([], "unknown"),
])
def test_api_identity(info, expected):
    assert launcher.identify(info) == expected


@pytest.mark.parametrize("major", range(2, launcher.API_MAJOR))
def test_older_version_compatibility(major):
    info = {**HEALTH, "version": f"{major}.2.3"}
    assert launcher.identify(info) == ("legacy" if major >= 8 else "unknown")


@pytest.mark.parametrize(("statuses", "code"), [
    (["free"], 0), (["ready"], 10), (["unknown"], 1),
    (["legacy", "free"], 11), (["legacy", "ready"], 10),
    (["legacy", "unknown"], 1), (["legacy", "legacy", "ready"], 10),
    (["legacy", "legacy", "free"], 12), (["legacy", "legacy", "unknown"], 1),
    (["legacy"] * 3 + ["free"], 13), (["legacy"] * 3 + ["ready"], 10),
    (["legacy"] * 3 + ["unknown"], 1), (["legacy"] * 4, 1),
])
def test_only_known_legacy_checks_secondary_and_only_free_port_installs(monkeypatch, statuses, code):
    probe = Mock(side_effect=statuses)
    install = Mock()
    monkeypatch.setattr(launcher, "probe", probe)
    monkeypatch.setattr(launcher, "dependencies", install)
    assert launcher.check() == code
    assert probe.call_args_list == [call(8000), call(8001), call(8002), call(8003)][:len(statuses)]
    assert install.call_count == int(code in (0, 11, 12, 13))


@pytest.mark.parametrize("port", [8001, 8003])
def test_wait_tracks_selected_port_and_times_out(monkeypatch, port):
    probe = Mock(side_effect=["free", "unknown", "ready"])
    monkeypatch.setattr(launcher, "probe", probe)
    monkeypatch.setattr(launcher, "time", Mock(monotonic=Mock(return_value=0)))
    assert launcher.wait(port) == 0
    assert probe.call_args_list == [call(port)] * 3
    launcher.time.monotonic.side_effect = [0, 26]
    assert launcher.wait(port) == 1


@pytest.mark.parametrize(("recovering", "ready_at", "expected", "elapsed"), [
    (False, 32, 1, 25),  # 普通启动不延长等待
    (True, 0, 0, 0),     # 已就绪立即返回
    (True, 32, 0, 32),   # 最长退避 30 秒后重启还需 2 秒
    (True, 50, 1, 45),   # 无法恢复也必须结束
])
def test_wait_budget_during_guard_restart(monkeypatch, recovering, ready_at, expected, elapsed):
    now = 0

    def advance(seconds):
        nonlocal now
        now = round(now + seconds, 3)

    monkeypatch.setattr(launcher, "time", Mock(monotonic=lambda: now, sleep=advance))
    monkeypatch.setattr(launcher, "probe", lambda port: "ready" if now >= ready_at else "free")
    assert launcher.wait(8002, recovering=recovering) == expected
    assert now == elapsed


@contextmanager
def local_site():
    pages = {}
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.path)
            reply = pages.get(self.path, (404, ""))
            status, body = reply.pop(0) if isinstance(reply, list) else reply
            if status == 0:  # 新服务刚监听但尚未完成首个请求
                self.close_connection = True
                return
            raw = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(status)
            if status == 302:
                self.send_header("Location", "/redirected")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.03}, daemon=True)
        thread.start()
        try:
            yield server.server_port, pages, seen
        finally:
            server.shutdown()
            thread.join(3)


def test_real_health_probe_only_gets_local_health():
    with local_site() as (port, pages, seen):
        for status, body, expected in [
            (200, HEALTH, "legacy"), (200, {**HEALTH, "version": f"{launcher.API_MAJOR - 1}.9.9"}, "legacy"),
            (200, CURRENT, "ready"), (302, "", "unknown"),
            (503, CURRENT, "unknown"), (200, "not json", "unknown"),
            (200, json.dumps(CURRENT) + " " * 4096, "unknown"),
        ]:
            pages["/api/health"] = status, body
            assert launcher.probe(port) == expected
        assert seen == ["/api/health"] * 7


@pytest.mark.skipif(not shutil.which("node"), reason="需要 Node.js")
def test_frontend_wait_verifies_title_and_proxy_without_opening_browser():
    js = """
      const probe = require('./scripts/wait-frontend.cjs')
      probe[process.argv[1]](Number(process.argv[2]), 3000)
        .then(code => { process.exitCode = code })
        .catch(() => { process.exitCode = 1 })
    """

    def run(command):
        return subprocess.run(["node", "-e", js, command, str(port)], cwd=ROOT,
                              capture_output=True, timeout=8).returncode

    with local_site() as (port, pages, seen):
        pages["/"] = 200, "<title>other</title>"
        assert run("check") == 1
        assert run("wait") == 1
        assert seen == ["/", "/"]
        pages["/"] = 200, ((ROOT / "frontend/index.html").read_text(encoding="utf-8")
                            + '<script src="/@vite/client"></script>')
        assert run("check") == 10
        page = pages["/"]
        pages["/"] = [(0, ""), page, page]
        pages["/api/health"] = [(0, ""), (200, CURRENT)]
        assert run("wait") == 0
        pages["/"] = page
        for status, body, code in [
            (200, CURRENT, 0), (200, HEALTH, 1), (200, {**CURRENT, "service": "other"}, 1),
            (200, {**CURRENT, "version": f"{launcher.API_MAJOR - 1}.9.9"}, 1),
            (200, {**CURRENT, "version": "7.0.0"}, 1), (200, {**CURRENT, "status": "bad"}, 1),
            (201, CURRENT, 1), (302, "", 1), (503, "unknown", 1),
            (200, json.dumps(CURRENT) + " " * 4096, 1),
        ]:
            pages["/api/health"] = status, body
            before = seen.count("/api/health")
            assert run("wait") == code
            assert seen.count("/api/health") == before + 1
        offline = (503, {"detail": "offline"})
        before = seen.count("/api/health")
        pages["/api/health"] = [offline, (200, CURRENT)]
        assert run("wait") == 0
        assert seen.count("/api/health") == before + 2
        pages["/api/health"] = offline
        assert run("wait") == 0
        assert seen.count("/api/health") == before + 5
        assert set(seen) == {"/", "/api/health"}


@pytest.mark.skipif(os.name != "nt", reason="Windows 批处理")
@pytest.mark.parametrize(("backend", "expected_port"), [
    (0, "8000"), (11, "8001"), (12, "8002"), (13, "8003"), (10, None), (1, None),
])
@pytest.mark.parametrize("frontend", [0, 10])
def test_windows_double_click_isolated(tmp_path, backend, frontend, expected_port):
    # 只用临时目录内的替身。把启动外部进程的命令替换为回显，禁止数据库、依赖安装和浏览器。
    work = tmp_path / "模拟 启动"
    work.mkdir()
    (work / "frontend").mkdir()
    (work / "scripts").mkdir()
    (work / "scripts/system.cmd").write_bytes((ROOT / "scripts/system.cmd").read_bytes())
    (work / "start-db.bat").write_text("@exit /b 0\n", encoding="ascii")
    for name in ("start.bat", "start-backend.bat", "start-frontend.bat"):
        lines = []
        for line in (ROOT / name).read_text(encoding="ascii").splitlines():
            if line.startswith('set "PY='):
                line = 'set "PY=%TEST_PYTHON%"'
            elif line.startswith('"%PY%" scripts\\backend.py check'):
                line = f"cmd.exe /d /c exit /b {backend}"
            elif line.startswith('"%PY%" backend\\seed.py'):
                line = "echo MOCK-SEED & cmd.exe /d /c exit /b 0"
            elif line.startswith('"%PY%" scripts\\backend_guard.py start'):
                line = "echo MOCK-GUARD %API_PORT% & cmd.exe /d /c exit /b 0"
            elif line.startswith("node.exe ") and line.endswith("frontend-control.cjs start"):
                line = "echo MOCK-LAUNCH & cmd.exe /d /c exit /b 0"
            elif line.startswith("node.exe "):
                line = (f"cmd.exe /d /c exit /b {frontend}" if line.endswith("check")
                        else "echo MOCK-PAGE & cmd.exe /d /c exit /b 0")
            elif "npm.cmd ci" in line or "start \"\" " in line:
                line = "rem never install or launch a browser"
            lines.append(line)
        (work / name).write_text("\n".join(lines) + "\n", encoding="ascii")
    result = subprocess.run(["cmd.exe", "/d", "/c", "start.bat"], cwd=work, timeout=8,
                            env={**os.environ, "BROWSER": "none", "TEST_PYTHON": sys.executable},
                            creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, errors="replace")
    assert result.returncode == int(backend == 1), (result.stdout, result.stderr)
    assert "MOCK-PAGE" in result.stdout
    assert ("MOCK-SEED" in result.stdout) == bool(expected_port)
    assert ("MOCK-GUARD" in result.stdout) == bool(expected_port)
    assert ("MOCK-LAUNCH" in result.stdout) == (frontend == 0)
    assert "--open" not in result.stdout
    if expected_port:
        assert f"MOCK-GUARD {expected_port}" in result.stdout
