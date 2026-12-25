"""在临时目录运行真实 WinForms 事件循环，模拟服务脚本，不接触本机服务。"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Thread
import time

import pytest


pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows Forms")


def _window(tmp_path, on_tick=""):
    root = tmp_path / "测试 工程"
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    source = Path(__file__).resolve().parents[2] / "scripts" / "control.ps1"
    panel = source.with_name("control-sources.ps1")
    (scripts / panel.name).write_bytes(panel.read_bytes())
    script = source.read_text(encoding="utf-8-sig")
    # 保留窗口、互斥量、事件和按钮逻辑。仅在副本里隐藏窗口、模拟点击、观察状态。
    form = "$form = [Windows.Forms.Form]::new()"
    tick = "$timer.Add_Tick({"
    assert form in script and tick in script and "$form.Activate()" in script
    script = script.replace(form, """
    Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition '
        public class TestForm : System.Windows.Forms.Form {
            protected override bool ShowWithoutActivation { get { return true; } }
        }'
    $form = [TestForm]::new()
    $form.ShowInTaskbar = $false
    $form.Opacity = 0
    """).replace("$form.Activate()", "[IO.File]::WriteAllText((Join-Path $root 'wake'), 'ok')")
    script = script.replace(tick, tick + "\n" + on_tick + """
        if ($state.lastObserved -ne $state.phase) {
            $state.lastObserved = $state.phase
            [IO.Directory]::CreateDirectory((Join-Path $root $state.phase)) | Out-Null
        }
        foreach ($action in 'click-stop','click-start','close') {
            $path = Join-Path $root $action
            if ([IO.File]::Exists($path)) {
                [IO.File]::Delete($path)
                switch ($action) {
                    'click-stop' {
                        # 模拟数据库进程保留启动日志句柄，停止命令仍应成功。
                        $state.logLock = [IO.File]::Open((Join-Path $toolsDir 'system-start.log'),
                            'Open','Read','Read')
                        $stopButton.PerformClick()
                    }
                    'click-start' { $startButton.PerformClick() }
                    'close' { $form.Close() }
                }
            }
        }
        if ($state.logLock -and $state.phase -eq 'stopped') {
            $state.logLock.Dispose()
            $state.logLock = $null
        }
    """)
    (scripts / "control.ps1").write_text(script, encoding="utf-8-sig")
    (scripts / "system.cmd").write_text(
        '@echo off\n>>calls.txt echo %1\n'
        'if "%1"=="start" if exist slow powershell.exe -NoProfile -Command "Start-Sleep -Seconds 1"\n'
        'exit /b 0\n', encoding="ascii")
    args = ["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
            "-File", "scripts/control.ps1"]
    options = dict(cwd=root, env={**os.environ, "BROWSER": "none"},
                   creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL)
    return root, args, options


def test_control_window(tmp_path):
    root, args, options = _window(tmp_path)

    def wait_for(marker):
        deadline = time.monotonic() + 10
        while not (root / marker).exists():
            assert window.poll() is None and time.monotonic() < deadline, marker
            time.sleep(0.05)
        if (root / marker).is_dir():
            (root / marker).rmdir()

    for close_method in ("during-start", "close", "stop-only"):
        if close_method == "during-start":
            (root / "slow").touch()
        window = subprocess.Popen(args, **options)
        try:
            if close_method == "during-start":
                wait_for("start")
                (root / "close").touch()
                assert window.wait(timeout=10) == 0
                assert not (root / "running").exists()
                (root / "slow").unlink()
                continue
            wait_for("running")
            if close_method == "close":
                subprocess.run(args, **options, check=True, timeout=10)
                wait_for("wake")
                (root / "click-stop").touch()
                wait_for("stopped")
                (root / "click-start").touch()
                wait_for("running")
                # 运行中重新启动，必须先停再启。
                (root / "click-start").touch()
                wait_for("running")
                (root / "close").touch()
            else:
                subprocess.run([*args, "-StopOnly"], **options, check=True, timeout=10)
            assert window.wait(timeout=10) == 0
        finally:
            if window.poll() is None:
                window.kill()
                window.wait(timeout=5)
    # 即便窗口意外退出，独立停止入口仍需调用同一个停止脚本。
    subprocess.run([*args, "-StopOnly"], **options, check=True, timeout=10)
    calls = (root / "calls.txt").read_text(encoding="ascii").splitlines()
    assert calls == ["start", "stop"] * 5 + ["stop"]


def test_select_sources_in_real_form(tmp_path):
    """临时回环端口响应假数据，整个控制窗口不能触发启动采集或访问真实机位库。"""
    seen = []
    token = "b" * 32
    rows = {k: dict(enabled=True, tone="ok", label="本机已就绪")
            for k in ("satellite", "forecast", "profiles", "weather", "library", "fy4b")}
    rows["fy4b"].update(day="2026-12-25", revision="idle")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.headers.get("X-Zhuying-Instance") == token
            assert self.path == "/api/control/sources"
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"]))) if self.command == "POST" else {}
            seen.append(body)
            reply = {k: rows[k] for k in body.get("sources", rows)}
            if body.get("sources") == ["forecast", "profiles"]:
                reply["profiles"] = dict(enabled=False, tone="busy", label="更新中")
            data = json.dumps(dict(rows=reply)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_POST = do_GET

    actions = r"""
        if ($state.phase -eq 'running' -and !$sources.action) {
            if (!$sources.rows.satellite) { throw $sourceNote.Text }
            switch ([int]$state.step) {
                0 {
                    $statusButton.PerformClick()
                    $state.step = 1
                }
                1 {
                    $sourceChecks.profiles.Checked = $true
                    if (!$sourceChecks.forecast.Checked) { throw 'missing dependency' }
                    $sourceChecks.forecast.Checked = $false
                    if ($sourceChecks.profiles.Checked) { throw 'stale selection' }
                    $sourceChecks.profiles.Checked = $true
                    $updateButton.PerformClick()
                    $state.step = 2
                }
                2 {
                    if ($sources.watching -notcontains 'profiles') { throw 'no progress' }
                    $sources.next = [DateTime]::MinValue
                    $state.step = 3
                }
                3 {
                    if ($sources.watching.Count) { throw 'unfinished' }
                    $sourceChecks.weather.Checked = $true
                    $updateButton.PerformClick()
                    $state.step = 4
                }
                4 {
                    $sourceChecks.fy4b.Checked = $true
                    $updateButton.PerformClick()
                    if ($sources.action) { throw 'ignored cancel' }
                    $state.confirmed = $true
                    $updateButton.PerformClick()
                    $state.step = 5
                }
                5 {
                    if ($sourceChecks.fy4b.Checked) { throw 'stale consent' }
                    Start-PairImport @('C:\数据 & 资料\云检测.NC','D:\云顶高度.NC')
                    if ($sources.action -ne 'import') { throw 'worker unavailable' }
                    $form.Close()
                    if (!$state.stopping -or $state.phase -ne 'running') { throw 'early stop' }
                    $state.step = 6
                }
            }
        }
    """
    root, args, options = _window(tmp_path, actions)
    panel = root / "scripts/control-sources.ps1"
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        port = server.server_port
        source = panel.read_text(encoding="utf-8-sig").replace("8000,8001,8002,8003", str(port))
        source = source.replace(r"Join-Path $root '.venv\Scripts\python.exe'", "$env:TEST_PYTHON")
        options["env"]["TEST_PYTHON"] = sys.executable
        (root / "scripts/import_fy_pair.py").write_text(
            "from pathlib import Path\nimport sys,time\n"
            "Path('paths.json').write_bytes(sys.stdin.buffer.read())\n"
            "print('{\"ok\":true,\"message\":\"ok\"}',flush=True)\n"
            "time.sleep(.6)\n"
            "with open('calls.txt','a') as f: f.write('import\\n')\n", encoding="ascii")
        source = source.replace("function Confirm-SourceUpdate($text) {",
                                "function Confirm-SourceUpdate($text) { return $state.confirmed\n")
        panel.write_text(source, encoding="utf-8-sig")
        (root / "api-version.json").write_text('{"major":53}', encoding="ascii")
        state = root / ".tools/backend/v53.json"
        state.parent.mkdir(parents=True)
        state.write_text(json.dumps(dict(port=port, instance=token)), encoding="ascii")
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            subprocess.run(args, **options, check=True, timeout=20)
        finally:
            server.shutdown()
    assert seen == [{}, {}, {"sources": ["forecast", "profiles"]}, {}, {"sources": ["weather"]},
                    {"sources": ["fy4b"], "fy": dict(day="2026-12-25", revision="idle", confirm=True)}]
    assert json.loads((root / "paths.json").read_bytes()) == [r"C:\数据 & 资料\云检测.NC", r"D:\云顶高度.NC"]
    assert (root / "calls.txt").read_text(encoding="ascii").splitlines() == ["start", "import", "stop"]
