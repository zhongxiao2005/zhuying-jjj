"""中国气象局 WIS 公开 CMA-GFS。只读取四段瞬时云量，不下载整份全球 GRIB2。"""

from datetime import datetime, timezone
import http.client
import io
import math
import re
import struct
from time import monotonic

from PIL import Image


_HOST = "data.wis.cma.cn"
_ROOT = "/DCPC_WMC_BJ/open/nwp/gmf_gra"
_STEP = 3 * 3600_000
_CLOUDS = {1: "total", 3: "low", 4: "mid", 5: "high"}  # GRIB2 表 4.2，学科 0，类别 6
_MAX_BYTES = 26 * 1024 * 1024
_GRID = (2880, 1440)
# 格点中心从 (0, 89.9375) 开始，间距 0.125°，在 35°N 和 44°N 外各留半格。
_BOX = (896, 367, 969, 441)
_BOUNDS = [112.0, 34.9375, 121.0, 44.0625]


def _directory(hour):
    return f"{_ROOT}/t{hour:02}00/f0_f120_3h/"


def _path(run, t):
    dt = datetime.fromtimestamp(run // 1000, timezone.utc)
    lead = (t - run) // 3600_000
    if dt.hour not in (6, 18) or run % 3600_000 or (t - run) % _STEP or not 0 <= lead <= 120:
        raise ValueError("CMA 预报时次错误")
    return (_directory(dt.hour) + f"Z_NAFP_C_BABJ_{dt:%Y%m%d%H}0000_P_NWPC-GRAPES-GFS-GLB-"
            f"{lead:03}00.grib2")


def _connection():
    # 该公开目录目前按 HTTP 提供。不接受自定义主机、重定向或用户传入的链接。
    return http.client.HTTPConnection(_HOST, timeout=10)


def _directory_files(hour):
    conn = _connection()
    try:
        conn.request("GET", _directory(hour))
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("CMA 目录暂不可用")
        raw = response.read(512 * 1024)
        return set(re.findall(r'href="([A-Za-z0-9_.-]+\.grib2)"', raw.decode("ascii", "ignore")))
    finally:
        conn.close()


def cma_plan(now_ms: int) -> list[dict]:
    """选择完整覆盖当前 48 小时的一轮，留出时间插值所需的首尾帧。"""
    first = now_ms // _STEP * _STEP
    last = (now_ms + 16 * _STEP + _STEP - 1) // _STEP * _STEP
    # 只选每日 06、18 UTC 的 3 小时产品。00、12 UTC 目录内为 6 小时步长。
    cycle = 4 * _STEP
    newest = (now_ms - 2 * _STEP) // cycle * cycle + 2 * _STEP
    reached = False
    last_error = None
    for run in (newest, newest - cycle):
        hour = datetime.fromtimestamp(run // 1000, timezone.utc).hour
        try:
            files = _directory_files(hour)
        except (OSError, http.client.HTTPException, ValueError) as exc:
            last_error = exc
            continue
        reached = True
        frames = []
        for t in range(first, last + 1, _STEP):
            path = _path(run, t)
            if path.rsplit("/", 1)[1] not in files:
                break
            frames.append({"run": run, "t": t, "url": f"http://{_HOST}{path}"})
        else:
            return frames
    if not reached:
        raise ConnectionError("CMA 预报目录暂不可用") from last_error
    raise ValueError("CMA 暂无完整的 48 小时预报批次")


class _Ranges:
    """同一连接逐段读取，拒绝整文件、错位字节和文件中途被替换的情况。"""

    def __init__(self, conn, path):
        self.conn = conn
        self.path = path
        self.identity = None
        self.deadline = monotonic() + 45

    def read(self, start, size):
        if start < 0 or not 0 < size <= _MAX_BYTES or monotonic() > self.deadline:
            raise ValueError("CMA 分段读取超限")
        end = start + size - 1
        self.conn.request("GET", self.path, headers={"Range": f"bytes={start}-{end}"})
        r = self.conn.getresponse()
        content_range = re.fullmatch(rf"bytes {start}-{end}/(\d+)", r.getheader("Content-Range", ""))
        if r.status != 206 or not content_range or int(content_range[1]) <= end or r.length != size:
            raise ValueError("CMA 未按请求范围返回数据")
        identity = content_range[1], r.getheader("ETag"), r.getheader("Last-Modified")
        if self.identity is not None and self.identity != identity:
            raise ValueError("CMA 文件发生改变")
        self.identity = identity
        data = r.read(size)
        if len(data) != size:
            raise ValueError("CMA 数据截断")
        return data


def _sections(data, head_only=False):
    """本数据源每个字段有独立报文。定位时只需第 1、3、4 段。"""
    length = int.from_bytes(data[8:16])
    if data[:4] != b"GRIB" or data[7:8] != b"\x02" or not 140 <= length <= _MAX_BYTES:
        raise ValueError("GRIB2 报文头错误")
    offset = 16
    parts = {}
    for section in (1, 3, 4, 5, 6, 7):
        size = int.from_bytes(data[offset:offset+4])
        end = offset + size
        if size < 5 or end > len(data) or end > length - 4 or data[offset+4] != section:
            raise ValueError("GRIB2 分段错误")
        parts[section] = data[offset:end]
        offset = end
        if section == 4 and head_only:
            break
    if not head_only and (offset + 4 != length or length != len(data) or data[-4:] != b"7777"):
        raise ValueError("GRIB2 报文不完整")
    return length, parts


def _variable(data, parts, run, t):
    meta, field = parts[1], parts[4]
    if len(meta) != 21 or len(field) < 34:
        raise ValueError("GRIB2 字段定义不完整")
    dt = datetime.fromtimestamp(run // 1000, timezone.utc)
    if meta[12:19] != struct.pack(">H5B", dt.year, dt.month, dt.day, dt.hour, 0, 0):
        raise ValueError("CMA 起报时刻不符")
    if data[6] != 0 or field[9] != 6 or field[10] not in _CLOUDS or field[22] != 1:
        return None
    # 仅使用瞬时云量，不允许替换为时段平均值或累积值。
    if field[7:9] != b"\0\0" or field[17] != 1 or int.from_bytes(field[18:22])*3600_000 != t-run:
        raise ValueError("CMA 云量时效不符")
    return _CLOUDS[field[10]]


def _signed(raw):
    """GRIB 使用符号位加绝对值。"""
    value = int.from_bytes(raw)
    sign = 1 << (len(raw)*8 - 1)
    return -(value - sign) if value & sign else value


def _decode(parts):
    grid, packing, bitmap = parts[3], parts[5], parts[6]
    if (len(grid) != 72 or grid[12:14] != b"\0\0" or grid[38:42] != bytes(4)
            or struct.unpack_from(">II", grid, 30) != _GRID or grid[71] != 0
            or [_signed(grid[i:i+4]) for i in (46, 50, 55, 59, 63, 67)]
            != [89937500, 0, -89937500, 359875000, 125000, 125000]):
        raise ValueError("不支持的 CMA 网格")
    if (len(packing) != 23 or int.from_bytes(packing[5:9]) != math.prod(_GRID)
            or int.from_bytes(packing[9:11]) != 40 or bitmap[5:] != b"\xff"):
        raise ValueError("不支持的 CMA 编码或存在缺测位图")
    ref = struct.unpack_from(">f", packing, 11)[0]
    exponent, decimal = _signed(packing[15:17]), _signed(packing[17:19])
    bits = packing[19]
    if not math.isfinite(ref) or abs(exponent) > 30 or abs(decimal) > 10 or not 1 <= bits <= 16:
        raise ValueError("GRIB2 云量缩放参数错误")
    stream = parts[7][5:]
    # JPEG2000 SIZ 的单分量精度必须等于第 5 段。Pillow 会把样本左对齐到 8 或 16 位。
    if stream[:4] != b"\xff\x4f\xff\x51" or stream[40:43] != bytes((0, 1, bits-1)):
        raise ValueError("CMA 云量像元精度不符")
    with Image.open(io.BytesIO(stream), formats=["JPEG2000"]) as image:
        if image.size != _GRID or image.mode != ("L" if bits <= 8 else "I;16"):
            raise ValueError("CMA 云量图尺寸或类型错误")
        shift = (8 if bits <= 8 else 16) - bits
        scale, divisor = 2**exponent, 10**decimal
        values = []
        pixels = image.load()
        for row in range(_BOX[1], _BOX[3]):
            for col in range(_BOX[0], _BOX[2]):
                percent = (ref + (pixels[col, row] >> shift) * scale) / divisor
                if not -0.01 <= percent <= 100.01:
                    raise ValueError("CMA 云量越界")
                values.append(round(percent))
        return values


def cma_frame(item: dict) -> dict:
    """按每个报文自己的长度查找四层。不同预报帧的字段偏移不同。"""
    run, t = item["run"], item["t"]
    path = _path(run, t)
    conn = _connection()
    sections = []
    try:
        source = _Ranges(conn, path)
        offset = 0
        for _ in range(48):
            head = source.read(offset, 256)
            length, parts = _sections(head, head_only=True)
            key = _variable(head, parts, run, t)
            if key:
                sections.append((offset, length, key))
                if len(sections) == 4:
                    break
            offset += length
        if {key for _, _, key in sections} != set(_CLOUDS.values()):
            raise ValueError("CMA 云量字段不全")
        first = sections[0][0]
        data = source.read(first, sections[-1][0] + sections[-1][1] - first)
    finally:
        conn.close()

    frame = {"run": run, "t": t, "bounds": list(_BOUNDS),
             "width": _BOX[2]-_BOX[0], "height": _BOX[3]-_BOX[1]}
    for offset, length, key in sections:
        start = offset-first
        message = data[start:start+length]
        _, parts = _sections(message)
        if _variable(message, parts, run, t) != key:
            raise ValueError("CMA 字段顺序不符")
        frame[key] = _decode(parts)
    return frame
