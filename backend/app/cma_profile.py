"""从 CMA-GFS 同一时次提取覆盖北京的各等压面位势高度、云水和冰水混合比。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timezone
import io
import math
import struct
from threading import local
from time import monotonic

from PIL import Image

from . import cma_cloud as cma


LEVELS = (1000, 950, 900, 850, 800, 700, 600, 500, 400, 300, 250, 200)
# GRIB2 表 4.2，学科 0。雨、雪和整层积分量不计入云水。
_PARAMS = {(3, 5): "height", (1, 22): "liquid", (1, 23): "ice"}
_MAX_FIELDS = 480
_MAX_BYTES = 48 * 1024 * 1024
_MAX_SECONDS = 100
_HEAD_SIZE = 168


def _key(data, parts, stamp, lead):
    meta, field = parts[1], parts[4]
    if len(meta) != 21 or meta[12:19] != stamp or len(field) < 34:
        raise ValueError("CMA 剖面起报时间或报文定义不符")
    name = _PARAMS.get((field[9], field[10]))
    if data[6] != 0 or not name or field[22] != 100:
        return None
    # 仅用单个等压面（Pa）在目标预报时效的瞬时值。
    if (field[7:9] != b"\0\0" or field[17] != 1 or int.from_bytes(field[18:22]) != lead
            or field[23] != 0 or field[28] != 255):
        raise ValueError("CMA 剖面层型或时效不符")
    hpa, remainder = divmod(int.from_bytes(field[24:28]), 100)
    return (hpa, name) if not remainder and hpa in LEVELS else None


def _decode(parts):
    """沿用云图网格与 JPEG2000 编码，先保留浮点物理量，云水、云冰相加后再量化。"""
    grid, packing, bitmap = parts[3], parts[5], parts[6]
    if (len(grid) != 72 or grid[12:14] != b"\0\0" or grid[38:42] != bytes(4)
            or struct.unpack_from(">II", grid, 30) != cma._GRID or grid[71] != 0
            or [cma._signed(grid[i:i+4]) for i in (46, 50, 55, 59, 63, 67)]
            != [89937500, 0, -89937500, 359875000, 125000, 125000]):
        raise ValueError("CMA 剖面网格不符")
    if (len(packing) != 23 or int.from_bytes(packing[5:9]) != math.prod(cma._GRID)
            or int.from_bytes(packing[9:11]) != 40 or bitmap[5:] != b"\xff"):
        raise ValueError("CMA 剖面编码不符或有缺测")
    ref = struct.unpack_from(">f", packing, 11)[0]
    exponent, decimal = cma._signed(packing[15:17]), cma._signed(packing[17:19])
    bits, stream = packing[19], parts[7][5:]
    if not math.isfinite(ref) or abs(exponent) > 30 or abs(decimal) > 12 or bits > 16:
        raise ValueError("CMA 剖面缩放参数错误")
    x0, y0, x1, y1 = cma._BOX
    if bits == 0 and not stream:
        return [ref / 10**decimal] * ((x1 - x0) * (y1 - y0))
    if not bits or stream[:4] != b"\xff\x4f\xff\x51" or stream[40:43] != bytes((0, 1, bits - 1)):
        raise ValueError("CMA 剖面像元精度错误")
    with Image.open(io.BytesIO(stream), formats=["JPEG2000"]) as image:
        if image.size != cma._GRID or image.mode != ("L" if bits <= 8 else "I;16"):
            raise ValueError("CMA 剖面图像尺寸或类型错误")
        pixels = image.load()
        shift = (8 if bits <= 8 else 16) - bits
        scale, divisor = 2**exponent, 10**decimal
        return [(ref + (pixels[x, y] >> shift) * scale) / divisor
                for y in range(y0, y1) for x in range(x0, x1)]


def _fetch(path, stamp, lead):
    # 报文偏移因时次而异，顺序跳读小报文头，同时最多用两条连接取已定位的字段。
    deadline = monotonic() + _MAX_SECONDS
    readers = local()
    pending = {}
    with ExitStack() as connections:
        def reader():
            conn = cma._connection()
            connections.callback(conn.close)
            source = cma._Ranges(conn, path)
            source.deadline = deadline
            return source

        index = reader()
        # 每个线程独占一条连接，连接对象到第一次请求时才实际打开。
        workers = iter((reader(), reader()))

        def load(key, offset, length, identity):
            if not hasattr(readers, "source"):
                readers.source = next(workers)
                readers.source.identity = identity
            data = readers.source.read(offset, length)
            _, parts = cma._sections(data)
            if _key(data, parts, stamp, lead) != key:
                raise ValueError("CMA 剖面字段已改变")
            return _decode(parts)

        offset = used = 0
        with ThreadPoolExecutor(max_workers=2) as pool:
            try:
                for _ in range(_MAX_FIELDS):
                    # 文件切换、解码失败时及时停止索引，避免继续请求无用字段。
                    for future in pending.values():
                        if future.done():
                            future.result()
                    if used + _HEAD_SIZE > _MAX_BYTES:
                        raise ValueError("CMA 剖面流量超限")
                    head = index.read(offset, _HEAD_SIZE)
                    used += _HEAD_SIZE
                    length, parts = cma._sections(head, head_only=True)
                    key = _key(head, parts, stamp, lead)
                    if key:
                        if key in pending or length > 4 * 1024 * 1024 or used + length > _MAX_BYTES:
                            raise ValueError("CMA 剖面字段重复或流量超限")
                        used += length
                        pending[key] = pool.submit(load, key, offset, length, index.identity)
                        if len(pending) == len(LEVELS) * len(_PARAMS):
                            break
                    offset += length
                    if index.identity and offset >= int(index.identity[0]):
                        break
                if len(pending) != len(LEVELS) * len(_PARAMS):
                    raise ValueError("CMA 剖面字段不全")
                return {key: future.result() for key, future in pending.items()}
            finally:
                for future in pending.values():
                    future.cancel()


def profile_frame(item: dict) -> dict:
    """返回由低到高的模式剖面。height 为位势米，water 为云水、冰水之和（mg/kg）。"""
    run, t = item["run"], item["t"]
    path = cma._path(run, t)
    dt = datetime.fromtimestamp(run // 1000, timezone.utc)
    stamp = struct.pack(">H5B", dt.year, dt.month, dt.day, dt.hour, 0, 0)
    fields = _fetch(path, stamp, (t - run) // 3600_000)
    levels = []
    for hpa in LEVELS:
        height = [round(h) for h in fields[hpa, "height"]]
        liquid, ice = fields[hpa, "liquid"], fields[hpa, "ice"]
        water = [round((w + i) * 1_000_000) for w, i in zip(liquid, ice, strict=True)]
        if (min(height) < -1000 or max(height) > 20000 or min(liquid) < 0 or min(ice) < 0
                or max(water) > 50000):
            raise ValueError("CMA 剖面数值越界")
        if levels and any(a >= b for a, b in zip(levels[-1]["height"], height, strict=True)):
            raise ValueError("CMA 剖面高度层序错误")
        levels.append({"hpa": hpa, "height": height, "water": water})
    x0, y0, x1, y1 = cma._BOX
    return {"run": run, "t": t, "bounds": list(cma._BOUNDS), "width": x1 - x0,
            "height": y1 - y0, "levels": levels}
