"""控制窗口的本地风云导入。路径仅经标准输入传递，不登录或请求下载。"""
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app import fy_daily, fy_session
from app.fy4b import parse_name
from app.routers import fy_clouds as fy

MAX_FILE = 128 * 1024 * 1024


class ImportProblem(Exception):
    """可直接展示给用户的固定文案。"""


def _local_file(value):
    if not isinstance(value, str) or "\0" in value:
        raise ImportProblem("请选择本机的两个 .NC 文件。")
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts or value.startswith(("\\\\", "//")):
        raise ImportProblem("仅支持本机文件，请先复制到本地目录。")
    if os.name == "nt":
        import ctypes
        if ctypes.windll.kernel32.GetDriveTypeW(path.anchor) not in (2, 3, 5, 6):
            raise ImportProblem("仅支持本机文件，请先复制到本地目录。")
    for part in (*reversed(path.parents), path):
        if part.is_symlink() or part.is_junction():
            raise ImportProblem("请选择原始文件，不能使用目录联接或链接。")
    if not path.is_file() or not 0 < path.stat().st_size <= MAX_FILE:
        raise ImportProblem("文件不存在、为空或单份超过 128 MB。")
    return path


def _valid(root, t, now):
    try:
        return fy._read(root / f"{t}.json", t)["produced"] <= now
    except (FileNotFoundError, ValueError, OverflowError):
        return False


def import_pair(paths, root, now):
    if not isinstance(paths, list) or len(paths) != 2:
        raise ImportProblem("请同时选择云检测 CLM 和云顶高度 CTH 两份文件。")
    pair = {}
    for value in paths:
        path = _local_file(value)
        item = parse_name(path.name)
        if not item:
            raise ImportProblem("请使用风云四号 B 全圆盘 4 km 产品的原始 .NC 文件名。")
        kind, t = item
        pair[kind] = (t, path)
    if len(pair) != 2 or pair["CLM"][0] != pair["CTH"][0]:
        raise ImportProblem("请选择同一时次的 CLM 和 CTH 各一份。")
    stamp = pair["CLM"][0]
    if not fy._in_window(stamp, now):
        raise ImportProblem("只接受最近 24 小时内的风云观测。")

    # 与网页发起的更新共享任务锁。仅查看状态，不推进日记录或领取联网许可。
    with fy_session.exclusive(root, "daily.lock") as owned:
        if not owned:
            raise ImportProblem("风云任务正在处理，请稍后再试。")
        session = fy_session.status(root, now)
        daily = fy_daily.view(root, now, 0, session=session)
        if session[0] == "updating" or daily["state"] in ("pending", "updating"):
            raise ImportProblem("风云正在排队或更新，请完成后再导入。")
        latest = stamp
        for t in sorted(fy._timestamps(root.glob("*.json")), reverse=True):
            if t > stamp and fy._in_window(t, now) and _valid(root, t, now):
                latest = t
                break
        if _valid(root, stamp, now):
            return "此时次已有有效数据，已保留原帧。", latest
        try:
            fy.publish(root, pair["CLM"][1], pair["CTH"][1], now)
        except ValueError:
            raise ImportProblem("产品内容、质量或扫描时间核验失败，未导入。") from None
        return "已校验并导入风云观测。", latest


def main():
    try:
        paths = json.loads(sys.stdin.buffer.read(512 * 1024).decode("utf-8-sig"))
        message, latest = import_pair(paths, fy.ROOT, fy.now_ms())
    except ImportProblem as exc:
        message, latest = str(exc), 0
    except Exception:
        message, latest = "导入失败，请检查文件格式及本地读写权限。", 0
    print(json.dumps({"ok": bool(latest), "message": message, "latest": latest}, ensure_ascii=True))
    return 0 if latest else 1


if __name__ == "__main__":
    sys.exit(main())
