"""回传表的证据和素材只读检查。不联网，不确认版权、站位或全景真实性。"""

import math
import ntpath
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit

from PIL import Image


def _local_file(root: Path, value: str, directory: str) -> Path | None:
    """仅允许指定子目录里的常规文件。先检查各级目录，再打开图片。"""
    parts = value.replace("\\", "/").split("/")
    if (len(parts) < 2 or parts[0] != directory
            or any(not part or part in (".", "..") or ":" in part or ntpath.isreserved(part)
                   for part in parts)):
        return None
    path = root
    try:
        for part in parts:
            path = path / part
            info = path.lstat()
            # Windows 目录联接也可以把路径引到其他磁盘或共享目录。
            if (stat.S_ISLNK(info.st_mode)
                    or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                return None
        if stat.S_ISREG(info.st_mode) and info.st_size:
            return path
    except (OSError, ValueError):
        pass
    return None


def _web_link(value: str) -> bool:
    if "\\" in value or any(c.isspace() or ord(c) < 32 for c in value):
        return False
    try:
        url = urlsplit(value)
        return bool(url.scheme in ("http", "https") and url.hostname
                    and url.username is None and url.port != 0)
    except ValueError:
        return False


def evidence_error(root: Path, value: object) -> str | None:
    """支持逐行填写多个来源。只检查网址形式与证据文件是否存在。"""
    if not isinstance(value, str) or not value.strip():
        return "请填写来源链接或证据文件"
    for line in value.splitlines():
        item = line.strip()
        if item and not _web_link(item) and not _local_file(root, item, "证据"):
            return "请逐行填写 HTTP(S) 链接或证据/ 下实际存在的非空文件"
    return None


_FORMATS = {".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG", ".webp": "WEBP"}


def _picture_error(root: Path, sid: int, code: str, value: object) -> str | None:
    path = _local_file(root, value, "素材") if isinstance(value, str) else None
    if path is None or path.parent != root / "素材" / f"{sid:02d}" or path.stem != code:
        return f"请核对素材文件，路径应为 素材/{sid:02d}/{code} 加真实扩展名"
    expected = _FORMATS.get(path.suffix.lower())
    if not expected:
        return "用于实景的附件应为 JPEG、PNG 或 WebP"
    try:
        if path.stat().st_size > 40 * 1024 * 1024:
            return "单张图片超过 40 MB，请提供适合预览的副本"
        with Image.open(path, formats=[expected]) as image:
            if image.width * image.height > 72_000_000 or getattr(image, "is_animated", False):
                return "请使用不超过 7200 万像素的静态照片"
            if "_V" in code and image.width != 2 * image.height:
                return "全景图片宽高比应为 2:1"
            image.load()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return "图片损坏、无法解码或扩展名与实际格式不符"
    return None


def review_media(root: Path, sid: int, row: dict[str, object]) -> tuple[list[str], list[str]]:
    """审核一行 B1。工作簿的日期、编号唯一性和批次完整性由调用方检查。"""
    errors, warnings = [], []
    code = row.get("E")
    if not isinstance(code, str) or not re.fullmatch(rf"{sid:02d}_[PV](?!00)[0-9]{{2}}", code):
        return [f"E 素材编号应与机位匹配，如 {sid:02d}_P01 或 {sid:02d}_V01"], []
    pano = "_V" in code
    if row.get("F") != ("全景" if pano else "照片"):
        errors.append("F 类型与素材编号不符，P 为照片，V 为全景")
    if all(row.get(k) is None for k in "GHIJKLMNOPQRSTUV"):
        return errors, warnings

    relation, status = row.get("G"), row.get("H")
    if status not in ("可附文件", "仅链接", "待授权", "未找到"):
        return errors + ["H 请选择使用状态"], warnings
    if status != "可附文件" and row.get("M") is not None:
        errors.append("M 只有授权明确并选择可附文件时才可附图")
    if status == "未找到":
        if not isinstance(row.get("I"), str) or not row["I"].strip():
            errors.append("I 未找到时请记录检索词和查过的平台")
        return errors, warnings + ["未找到素材，保留为缺口"]

    if relation not in ("同站位", "同景区", "周边参考", "位置未知"):
        errors.append("G 请选择站位关系，无法定位时填位置未知")
    if relation == "同站位":
        warnings.append("同站位需复核原拍摄位置及直接证据")
    distance = row.get("R")
    if distance is not None and (type(distance) not in (int, float) or distance < 0
                                 or (type(distance) is float and not math.isfinite(distance))):
        errors.append("R 距站位千米数应为非负数，未知留空")
    elif relation == "同站位" and distance:
        warnings.append(f"G 同站位与 R 距站位约 {distance} 千米不一致，请复核摄影师位置")
    for key in ("I", "L"):
        if key == "L" and row.get(key) is None and status != "可附文件":
            continue
        problem = evidence_error(root, row.get(key))
        if problem:
            errors.append(f"{key} {problem}")
    if status != "可附文件":
        return errors, warnings + [f"{status}，不计入可用附件"]

    for key, label in (("J", "作者及平台"), ("K", "许可名称及版本")):
        if not isinstance(row.get(key), str) or row[key] in ("", "未知", "待授权"):
            errors.append(f"{key} 附件缺少{label}")
    if row.get("M") is None and str(row.get("V") or "").startswith("已有"):
        warnings.append("已有素材需与原库的来源、许可和站位核对")
    else:
        problem = _picture_error(root, sid, code, row.get("M"))
        if problem:
            errors.append(f"M {problem}")
        elif pano:
            warnings.append("2:1 仅为比例检查，需人工核对实拍来源、360° 接缝、顶部与地面")
    return errors, warnings
