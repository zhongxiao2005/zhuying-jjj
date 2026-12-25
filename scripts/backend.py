"""启动器只探测本机健康接口，不替换正在运行的服务。"""
import hashlib
import http.client
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import time


API_MAJOR = json.loads((Path(__file__).resolve().parents[1] / "api-version.json").read_text(encoding="utf-8"))["major"]
PRIMARY, SECONDARY, THIRD, FOURTH = 8000, 8001, 8002, 8003
# start-backend.bat 约定。其余退出码均视为失败。
START_PRIMARY, REUSE, START_SECONDARY, START_THIRD, START_FOURTH = 0, 10, 11, 12, 13
PORTS = ((PRIMARY, START_PRIMARY), (SECONDARY, START_SECONDARY),
         (THIRD, START_THIRD), (FOURTH, START_FOURTH))
GUARD_MAX_BACKOFF = 30


def identify(info):
    if not isinstance(info, dict) or info.get("service") != "zhuying" or info.get("status") != "ok":
        return "unknown"
    # 工作站的 V1 健康响应没有 version。空值、畸形版本不应冒充旧版。
    if "version" not in info:
        return "legacy"
    version = info["version"]
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        return "unknown"
    major = int(version.partition(".")[0])
    # 只为已知旧接口启用备用端口。V2 至 V7 仍按未知服务处理。
    if major == 1 or 8 <= major < API_MAJOR:
        return "legacy"
    return "ready" if major >= API_MAJOR else "unknown"


def probe(port):
    # Windows 上连接空端口有时超过两秒才拒绝。先检查是否空闲，避免误判。
    with socket.socket() as sock:
        try:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind(("127.0.0.1", port))
            return "free"
        except OSError:
            pass
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", "/api/health")
        response = conn.getresponse()
        if response.status == 200:
            body = response.read(4097)
            if len(body) <= 4096:
                return identify(json.loads(body))
    except (ValueError, RecursionError, OSError, http.client.HTTPException):
        return "unknown"
    finally:
        conn.close()
    return "unknown"


def dependencies():
    # 仅在首次启动或依赖清单更改后安装，现场重启不依赖网络。
    deps = Path("backend/requirements.txt")
    stamp = Path(".venv/zhuying-deps")
    digest = hashlib.sha256(deps.read_bytes()).hexdigest()
    if not stamp.exists() or stamp.read_text() != digest:
        subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                        "-r", str(deps)], check=True)
        stamp.write_text(digest)


def check(*, install=True):
    for port, code in PORTS:
        status = probe(port)
        if status == "ready":
            print(f"API ready: http://127.0.0.1:{port}/docs")
            return REUSE
        if status == "free":
            if install:
                dependencies()
            return code
        if status != "legacy":
            break
        print(f"Existing legacy API on {port} left running.")
    print(f"Port {port} is busy or has no compatible API. No process was stopped.", file=sys.stderr)
    return 1


def wait(port, *, recovering=False):
    # 已有守护可能刚进入最长退避，留出 15 秒给重启和健康检查。新启动仍按原预算。
    deadline = time.monotonic() + (GUARD_MAX_BACKOFF + 15 if recovering else 25)
    while time.monotonic() < deadline:
        if probe(port) == "ready":
            print(f"API ready: http://127.0.0.1:{port}/docs")
            return 0
        time.sleep(0.2)
    print(f"Timed out waiting for the API on {port}.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    if sys.argv[1:] == ["check"]:
        # 旧版退出后低位端口可能重新空闲，先找到本版本正在运行或重启的守护。
        from backend_guard import running
        state = running()
        if state:
            sys.exit(REUSE if wait(state["port"], recovering=True) == 0 else 1)
        sys.exit(check())
    ports = [str(port) for port, _ in PORTS]
    if sys.argv[1:] == ["wait"] or (len(sys.argv) == 3 and sys.argv[1] == "wait" and sys.argv[2] in ports):
        sys.exit(wait(int(sys.argv[2]) if len(sys.argv) == 3 else PRIMARY))
    sys.exit(f"Usage: backend.py check | wait [{'|'.join(ports)}]")
