"""按经纬度查询北京 VIIRS 历史月合成。仅使用标准库，原始观测不换算 Bortle。"""
from copy import deepcopy
from functools import lru_cache
import gzip
import hashlib
import json
import logging
import math
from pathlib import Path
import struct


ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "data/nightlights"
NAME = "viirs-202512"
MANIFEST = DATA / f"{NAME}.json"
RASTER = DATA / f"{NAME}.bin.gz"
IMAGE = ROOT / f"frontend/public/nightlights/{NAME}.png"
# 校验元数据本身，防止损坏的范围或像素尺寸导致位置错配。文本按 LF 校验。
MANIFEST_SHA256 = "c698c5bd9e961df76f776e34a6b6a16377a0d186ad22f97334d856ea33bacbde"
LOG = logging.getLogger(__name__)


def _stamp(path):
    try:
        stat = path.stat()
        return path, stat.st_size, stat.st_mtime_ns
    except OSError:
        return path, None, None


def _checked(path, expected):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"{path.name} 校验失败")
    return data


@lru_cache(maxsize=1)
def _read(manifest_stamp, raster_stamp):
    """按文件版本复用内存中的约 12 MB 栅格，替换或恢复文件后自动重读。"""
    try:
        text = MANIFEST.read_text(encoding="utf-8")
        if hashlib.sha256(text.encode()).hexdigest() != MANIFEST_SHA256:
            raise ValueError("夜光元数据校验失败")
        info = json.loads(text)
        packed = _checked(RASTER, info["sha256"][RASTER.name])
        raw = gzip.decompress(packed)
        # 原始经纬网先存整幅 little-endian float32 辐亮度，之后是 uint8 有效夜数。
        if len(raw) != 5 * info["width"] * info["height"]:
            raise ValueError("夜光栅格尺寸不匹配")
        return info, raw
    except (OSError, ValueError, EOFError, KeyError) as exc:
        LOG.warning("夜光栅格暂不可用 (%s)", type(exc).__name__)
        return None, None


@lru_cache(maxsize=1)
def _image_ready(image_stamp, expected):
    try:
        _checked(IMAGE, expected)
        return True
    except (OSError, ValueError):
        return False


def metadata():
    """原始经纬网用于取值，供前端显示的 PNG 单独按 Web Mercator 重采样。"""
    info, _ = _read(_stamp(MANIFEST), _stamp(RASTER))
    if not info:
        return {"available": False, "period": None, "reason": "夜光数据暂不可用",
                "overlay": {"available": False, "url": None}}
    result = deepcopy(info)
    result["available"] = True
    result["period_reason"] = (
        "北京时间 2025 年 12 月 1–4 日缺轨道清单，使用 5–31 日数据，"
        "其中 18 夜在原始覆盖范围内有合格像元。不同地点的有效观测夜数不同。"
    )
    result["low_sample_threshold"] = 3
    ready = _image_ready(_stamp(IMAGE), info["sha256"][IMAGE.name])
    result["overlay"].update(available=ready, url=f"/nightlights/{IMAGE.name}" if ready else None)
    return result


def sample(lng, lat):
    """按 WGS84 所在像元查询，避免插值把城市灯光混到邻近暗区或缺测像元。"""
    info, raw = _read(_stamp(MANIFEST), _stamp(RASTER))
    if not info:
        return {"period": None, "units": None, "radiance": None, "nights": None, "quality": "unavailable"}
    result = {"period": info["period"], "units": info["units"],
              "radiance": None, "nights": None, "quality": "outside"}
    west, south, east, north = info["bounds_wsen"]
    if not (west <= lng < east and south < lat <= north):
        return result
    # 以投影外框西北角为起点，每度 240 个像元。边界恰好落在栅格线上时归东侧/南侧。
    ppd = info["pixels_per_degree"]
    col = math.floor(lng * ppd - round(west * ppd * 2) / 2)
    row = math.floor(round(north * ppd * 2) / 2 - lat * ppd)
    width, height = info["width"], info["height"]
    if not 0 <= col < width or not 0 <= row < height:
        return result
    index = row * width + col
    nights = raw[width * height * 4 + index]
    if nights == 255:  # 外接框内但在源数据轮廓以外。
        return result
    value, = struct.unpack_from("<f", raw, index * 4)
    if not nights or not math.isfinite(value):
        return {**result, "nights": 0, "quality": "missing"}
    return {**result, "radiance": round(value, 5), "nights": nights,
            "quality": "low" if nights < 3 else "valid"}
