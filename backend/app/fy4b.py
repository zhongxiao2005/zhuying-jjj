"""FY-4B AGRI 二级云产品，保留 105°E 标称投影的原生零基行列。"""

from datetime import UTC, datetime, timedelta
from pathlib import Path
import re

import h5py
import numpy as np


_NAME = re.compile(
    r"FY4B-_AGRI--_N_DISK_1050E_L2-_(CLM|CTH)-_MULT_NOM_"
    r"([0-9]{14})_([0-9]{14})_4000M_V0001\.NC"
)
_SIZE = 2748
_ROW, _COL = 336, 1530
_WIDTH, _HEIGHT = 168, 160
_CROP = np.s_[_ROW:_ROW + _HEIGHT, _COL:_COL + _WIDTH]


def parse_name(name: str) -> tuple[str, int] | None:
    """只接受完整的 15 分钟全圆盘文件，文件名中的起止时间为 UTC。"""
    match = _NAME.fullmatch(name) if isinstance(name, str) else None
    if not match:
        return None
    kind, begin, end = match.groups()
    try:
        start, stop = (datetime.strptime(s, "%Y%m%d%H%M%S").replace(tzinfo=UTC)
                       for s in (begin, end))
    except ValueError:
        return None
    if start.minute % 15 or start.second or stop - start != timedelta(seconds=899):
        return None
    return kind, int(start.timestamp()) * 1000


def _text(obj, name):
    value = obj.attrs[name]
    if isinstance(value, bytes):
        value = value.decode("ascii")
    if not isinstance(value, str):
        raise ValueError("风云产品属性格式不符")
    return value.strip()


def _time(f, key):
    value = _text(f, key)
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z", value):
        raise ValueError("风云产品时间格式不符")
    return round(datetime.fromisoformat(value).timestamp() * 1000)


def _check_grid(f, kind):
    # 这两项产品都是扁平 NetCDF 文件。先检查链接，再打开数据集，避免访问外部文件。
    for name in f:
        if not isinstance(f.get(name, getlink=True), h5py.HardLink):
            raise ValueError("风云产品包含外部或间接链接")
        item = f[name]
        if not isinstance(item, h5py.Dataset) or item.is_virtual or item.external:
            raise ValueError("风云产品存在非本地数据集或嵌套结构")

    identity = {"platform_ID": "FY4B", "instrument_ID": "AGRI", "dataset_name": kind,
                "processing_level": "L2", "scene_id": "Full Disk", "Project": "NOM",
                "spatial_resolution": "4km at nadir"}
    if any(_text(f, key) != expected for key, expected in identity.items()):
        raise ValueError("风云产品身份、投影或分辨率不符")
    for axis, expected in (("lon", 105), ("lat", 0)):
        coord = f["nominal_satellite_subpoint_" + axis]
        if coord.shape != (1,) or coord.dtype.kind not in "iuf" or coord[0] != expected:
            raise ValueError("风云星下点位置不符")
    for axis in ("x", "y"):
        coord = f[axis]
        if (coord.shape != (_SIZE,) or coord.dtype.kind not in "iuf"
                or not np.array_equal(coord[:], np.arange(_SIZE))):
            raise ValueError("风云全圆盘坐标轴不符")
    for key in (kind, "DQF"):
        grid = f[key]
        if (grid.shape != (_SIZE, _SIZE) or grid.dtype.kind not in ("iu" if kind == "CLM" else "iuf")
                or _text(grid, "coordinates").split() != ["y", "x"]
                or np.asarray(grid.attrs.get("scale_factor", 1)).item() != 1
                or np.asarray(grid.attrs.get("add_offset", 0)).item() != 0):
            raise ValueError("风云网格规格不符")
    if kind == "CTH" and _text(f[kind], "units") != "m":
        raise ValueError("云顶高度单位不符")


def _read(path, kind, stamp):
    try:
        with h5py.File(path, "r") as f:
            _check_grid(f, kind)
            start = _time(f, "time_coverage_start")
            end = _time(f, "time_coverage_end")
            produced = _time(f, "date_created")
            if not (stamp <= start < end < stamp + 900_000 and end <= produced):
                raise ValueError("风云产品实际扫描或生成时间异常")
            return start, end, produced, f[kind][_CROP], f["DQF"][_CROP]
    except (OSError, KeyError, TypeError, RuntimeError, OverflowError) as exc:
        raise ValueError("风云文件损坏或缺少必要字段") from exc


def parse_pair(clm_path: Path, cth_path: Path) -> dict:
    """配对同一扫描。mask 0–3 为原云检测类别，4 为无效，top 为 0 表示不采用高度。"""
    name = parse_name(clm_path.name)
    if not name or name[0] != "CLM" or parse_name(cth_path.name) != ("CTH", name[1]):
        raise ValueError("风云文件名或配对时次不符")
    stamp = name[1]
    start, end, clm_time, clm, mq = _read(clm_path, "CLM", stamp)
    other_start, other_end, cth_time, cth, dqf = _read(cth_path, "CTH", stamp)
    if (start, end) != (other_start, other_end):
        raise ValueError("云检测和云顶高度不属于同一次扫描")

    valid = (mq == 1) & (clm >= 0) & (clm <= 3)
    if not valid.any():
        raise ValueError("区域内没有有效云检测像元")
    mask = np.where(valid, clm, 4)
    # CTH 的 DQF 实际以浮点数存储。先剔除填充值和非整数，再解读质量位。
    usable = np.isfinite(dqf) & (dqf >= 0) & (dqf < 32767) & (dqf == np.trunc(dqf))
    flags = np.where(usable, dqf, 0).astype(np.uint16)
    # 位 0–1 为 2 或 3 才保留，位 2–3 须与独立的 CLM 同为“有云”。
    keep = ((mask == 0) & ((flags & 3) >= 2) & ((flags & 12) == 0)
            & np.isfinite(cth) & (cth >= 1) & (cth <= 20000))
    top = np.rint(np.where(keep, cth, 0)).astype(np.uint16)
    return {"t": stamp, "start": start, "end": end, "produced": max(clm_time, cth_time),
            "width": _WIDTH, "height": _HEIGHT, "row0": _ROW, "col0": _COL,
            "mask": mask.ravel().tolist(), "top": top.ravel().tolist()}
