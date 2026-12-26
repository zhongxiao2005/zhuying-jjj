"""只读本地 Terrarium 高程包。近景半径按公开机位的球面距离计算。"""

from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import zlib


BOUNDS = (113, 36, 120, 43)
R = 6_371_008.8
PIXELS = 256 * 256
RADII = {13: 6700, 14: 1900}
_CELLS = 8  # 每度分 8 格，查询时只检查所在格内有覆盖的中心。
_EDGE_M = 1e-7  # 消除经纬度往返换算导致的圆周浮点误差，圆周归入外层。


def _inside(lng, lat):
    w, s, e, n = BOUNDS
    return type(lng) in (int, float) and type(lat) in (int, float) and w <= lng <= e and s <= lat <= n


def _centers(points):
    if not points or not all(_inside(x, y) for x, y in points):
        return ()
    centers = tuple(sorted((x, y) for x, y in points))
    return centers if len(set(centers)) == len(centers) else ()


@lru_cache(maxsize=4)
def _public_centers(path, stamp):
    # 两个近景索引都缺失时仍可判断哪部分路径发生了降级，不读取机位库。
    try:
        spots = json.loads(path.read_text(encoding="utf-8"))
        return _centers([(s["lng"], s["lat"]) for s in spots if not s.get("is_custom")])
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return ()


@lru_cache(maxsize=8)
def _index(path, stamp, zoom=10):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if (type(data["version"]) is not int or data["version"] != 1
                or type(data["zoom"]) is not int or data["zoom"] != zoom
                or tuple(data["bounds_wsen"]) != BOUNDS or not isinstance(data["tiles"], dict)):
            return {}, ()
        if zoom == 10:
            return data["tiles"], ()
        centers = _centers(data["centers"])
        if centers and data["radius_m"] == RADII[zoom]:
            return data["tiles"], centers
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        pass
    return {}, ()


@lru_cache(maxsize=64)
def _block(path, stamp, offset, size, sha256):
    """分块校验与解码。单块损坏只使该块的高程不可用。"""
    if type(offset) is not int or type(size) is not int or offset < 0 or not 0 < size <= 256 * 1024:
        return None
    try:
        with path.open("rb") as file:
            file.seek(offset)
            raw = file.read(size)
        if len(raw) != size or hashlib.sha256(raw).hexdigest() != sha256:
            return None
        decoder = zlib.decompressobj()
        block = decoder.decompress(raw, PIXELS*3 + 1)
        if len(block) == PIXELS*3 and decoder.eof and not decoder.unused_data:
            return block
    except (OSError, OverflowError, ValueError, zlib.error):
        pass
    return None


def _unavailable(lng, lat):
    return None


def _layer(directory, zoom):
    """每条路径只读取一次文件版本，每次跨块时复用按需解压的像元。"""
    index = directory / f"terrain-z{zoom}.json"
    packed = index.with_suffix(".bin")
    try:
        tiles, centers = _index(index, index.stat().st_mtime_ns, zoom)
    except OSError:
        return _unavailable, ()
    if not tiles:
        return _unavailable, centers
    try:
        stamp = packed.stat().st_mtime_ns
    except OSError:
        return _unavailable, centers
    blocks = {}
    world = 256 << zoom

    def pixel(x, y):
        key = (x >> 8, y >> 8)
        if key not in blocks:
            entry = tiles.get(f"{zoom}/{key[0]}/{key[1]}.png")
            blocks[key] = None
            if (isinstance(entry, list) and len(entry) == 3 and type(entry[0]) is int
                    and type(entry[1]) is int and isinstance(entry[2], str)):
                blocks[key] = _block(packed, stamp, *entry)
        block = blocks[key]
        if block is None:
            return None
        i = (y & 255)*256 + (x & 255)
        value = block[i]*65536 + block[PIXELS+i]*256 + block[2*PIXELS+i]
        return value/256 - 32768 if value else None

    def elevation(lng, lat):
        if not _inside(lng, lat):
            return None
        u = world*(0.5 + lng/360) - 0.5
        v = world*(0.5 - math.asinh(math.tan(math.radians(lat)))/math.tau) - 0.5
        x, y = math.floor(u), math.floor(v)
        a, b = u-x, v-y
        height = 0.0
        for i, j, weight in ((x, y, (1-a)*(1-b)), (x+1, y, a*(1-b)),
                             (x, y+1, (1-a)*b), (x+1, y+1, a*b)):
            if weight <= 1e-10:
                continue
            h = pixel(i, j)
            if h is None:
                return None
            height += h * weight
        return height

    return elevation, centers


@lru_cache(maxsize=4)
def _buckets(centers):
    """球面圆的外接矩形入格，保留重叠区域的全部候选中心。"""
    arc = RADII[13] / R
    dy = math.degrees(arc)
    buckets = {}
    for x, y in centers:
        phi = math.radians(y)
        dx = math.degrees(math.asin(math.sin(arc) / math.cos(phi)))
        center = (math.radians(x), phi, math.cos(phi))
        for i in range(int((x-dx)*_CELLS), int((x+dx)*_CELLS) + 1):
            for j in range(int((y-dy)*_CELLS), int((y+dy)*_CELLS) + 1):
                buckets.setdefault((i, j), []).append(center)
    return buckets


def _distance(buckets, lng, lat):
    nearby = buckets.get((int(lng*_CELLS), int(lat*_CELLS)))
    if not nearby:
        return math.inf
    lam, phi = math.radians(lng), math.radians(lat)
    cp = math.cos(phi)
    nearest = 1.0
    for x, y, cy in nearby:
        h = math.sin((phi-y)/2)**2 + cp*cy*math.sin((lam-x)/2)**2
        if h < nearest:
            nearest = h
    return 2*R*math.asin(math.sqrt(nearest))


def _centers_for(directory):
    path = directory.parent / "spots.json"
    try:
        return _public_centers(path, path.stat().st_mtime_ns)
    except OSError:
        return ()


def _covered(public, archived):
    """旧地形包可继续为同坐标的机位供数，移除的中心不再扩大精细采样范围。"""
    if not public:
        return archived
    return tuple(sorted(set(public).intersection(archived)))


def sampler(data_path, zoom=10):
    """单层双线性地面高程（米）。缺测、越界或无效数据均返回 None。"""
    if zoom not in (10, 13, 14) or type(zoom) is not int:
        return _unavailable
    directory = Path(data_path)
    sample, centers = _layer(directory, zoom)
    if zoom == 10:
        return sample
    centers = _covered(_centers_for(directory), centers)
    if not centers:
        return _unavailable
    buckets = _buckets(centers)

    def restricted(lng, lat):
        if _inside(lng, lat) and _distance(buckets, lng, lat) < RADII[zoom] - _EDGE_M:
            return sample(lng, lat)
        return None

    return restricted


def detail_sampler(data_path, coarse):
    """返回 (地面米数, 最高参与层级, 过渡带两层原始值范围, 预期覆盖内发生降级)。

    外层像元在该纬度的四倍地面宽度内使用 smoothstep。只向覆盖圆内过渡，
    即使打包的矩形图块还有余量，半径之外也不会读取该层。
    """
    directory = Path(data_path)
    middle, centers13 = _layer(directory, 13)
    fine, centers14 = _layer(directory, 14)
    public = _centers_for(directory)
    # 两层应共用一套精细覆盖圆。某层索引损坏时保留另一层的降级路径。
    centers = _covered(public, centers13 or centers14) if centers13 or centers14 else public
    if _covered(public, centers13) != centers:
        middle = _unavailable
    if _covered(public, centers14) != centers:
        fine = _unavailable
    buckets = _buckets(centers)

    def sample(lng, lat):
        if not _inside(lng, lat):
            return None, 10, None, False
        distance = _distance(buckets, lng, lat)
        if distance >= RADII[13] - _EDGE_M:
            return coarse(lng, lat), 10, None, False
        zoom = 14 if distance < RADII[14] - _EDGE_M else 13
        height = (fine if zoom == 14 else middle)(lng, lat)
        if height is None:
            if zoom == 14:
                h = middle(lng, lat)
                if h is not None:
                    return h, 13, None, True
            return coarse(lng, lat), 10, None, True

        # 先按最宽的 z10 过渡带排除内部点。若 z13 的索引、图块或像元缺失，
        # z14 直接与 z10 接合，过渡带也要改用实际下一级的像元宽度。
        width = 4 * math.tau * R * math.cos(math.radians(lat)) / (256 << 10)
        inset = RADII[zoom] - distance
        if inset >= width - _EDGE_M:
            return height, zoom, None, False
        other = middle(lng, lat) if zoom == 14 else None
        fallback = zoom == 14 and other is None
        if other is None:
            other = coarse(lng, lat)
        else:
            width /= 1 << (13 - 10)
            if inset >= width - _EDGE_M:
                return height, zoom, None, False
        if other is None:
            return height, zoom, None, True
        t = inset / width
        weight = t*t*(3 - 2*t)
        return (other + weight*(height-other), zoom,
                (min(height, other), max(height, other)), fallback)

    return sample
