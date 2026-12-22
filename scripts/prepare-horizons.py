"""为公开机位生成地形地平线。仅本脚本需要 NumPy 和 Pillow。

从工程根目录运行 python scripts/prepare-horizons.py
已缓存后用 python scripts/prepare-horizons.py --offline 离线复算。
脚本只向公开 S3 桶读取 XYZ 图块，不读数据库或任何用户数据。
"""

import argparse
import hashlib
import http.client
import io
import json
import math
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".tools/horizons"
OUTPUT = ROOT / "data/horizons.json"
HOST = "s3.amazonaws.com"
PREFIX = "/elevation-tiles-prod/terrarium/"
LIMIT = 220_000_000
TILE_LIMIT = 350_000
# 机位清单变化后须人工复核坐标均公开，再更新指纹。
PUBLIC_SHA256 = "3644d76e80d79bf3cea0a1511dd0f2c8b73659013bba6f8d907b4294134cab17"
R = 6_371_008.8
EYE = 1.65
STEP = 0.5
# 各圈层的图块层级、最远距离和径向步长，单位米。
# z14 在东灵山以北约 2.2 km 存在一整行异常低值，该处使用 z13 的实测栅格。
RINGS = [(14, 1900, 5), (13, 6700, 10), (12, 18000, 15), (11, 30000, 30), (10, 50000, 60)]


def public_spots():
    spots = json.loads((ROOT / "data/spots.json").read_text(encoding="utf-8"))
    coords = sorted((s["id"], s["lng"], s["lat"]) for s in spots)
    signature = hashlib.sha256(json.dumps(coords).encode()).hexdigest()
    if signature != PUBLIC_SHA256 or any(s.get("is_custom") for s in spots):
        raise ValueError("公开机位坐标清单发生变化，已停止联网")
    return spots


def bounds(spot, z, radius):
    """球面距离覆盖的 XYZ 外接矩形，多留一个像元做跨图块插值。"""
    n = 1 << z
    phi = math.radians(spot["lat"])
    arc = radius / R
    x = n * (0.5 + spot["lng"] / 360)
    dx = math.asin(math.sin(arc) / math.cos(phi)) * n / math.tau

    def y(lat):
        return n * (0.5 - math.asinh(math.tan(lat)) / math.tau)

    return (int(x - dx - 1/256), int(y(phi + arc) - 1/256),
            int(x + dx + 1/256), int(y(phi - arc) + 1/256))


def tile_keys(spots):
    for spot in spots:
        for z, radius, _ in RINGS:
            left, top, right, bottom = bounds(spot, z, radius)
            for y in range(top, bottom+1):
                for x in range(left, right+1):
                    yield f"{z}/{x}/{y}.png"


def valid(data):
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.format != "PNG" or image.size != (256, 256):
                return False
            image.verify()
            return True
    except (OSError, SyntaxError, ValueError):
        return False


class Archive:
    """限并发、限实际响应体大小，复用 HTTPS 连接。离线模式不建连接。"""
    def __init__(self, offline):
        self.offline = offline
        self.lock = threading.Lock()
        self.local = threading.local()
        self.bytes = sum(p.stat().st_size for p in CACHE.glob("*/*/*.png"))
        self.received = 0

    def download(self, key):
        conn = getattr(self.local, "conn", None)
        if conn is None:
            conn = self.local.conn = http.client.HTTPSConnection(HOST, timeout=18)
        conn.request("GET", PREFIX + key)
        with conn.getresponse() as response:
            if response.status != 200:
                raise OSError(f"HTTP {response.status}")
            size = int(response.getheader("Content-Length", "-1"))
            if not 0 < size <= TILE_LIMIT:
                raise ValueError("瓦片响应大小异常")
            with self.lock:
                if self.bytes + size > LIMIT:
                    raise ValueError("下载额度已用完")
                self.bytes += size
                self.received += size
            return response.read(size)

    def fetch(self, key):
        path = CACHE / key
        if path.is_file() and valid(data := path.read_bytes()):
            return hashlib.sha256(data).digest()
        if self.offline:
            return None
        for attempt in range(3):
            try:
                data = self.download(key)
                if not valid(data):
                    raise OSError("PNG 校验失败")
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".part")
                tmp.write_bytes(data)
                tmp.replace(path)
                return hashlib.sha256(data).digest()
            except (OSError, ValueError, http.client.HTTPException) as exc:
                if getattr(self.local, "conn", None):
                    self.local.conn.close()
                    self.local.conn = None
                if isinstance(exc, ValueError) or attempt == 2:
                    print(key, exc, flush=True)
                    return None
                time.sleep(1 + attempt)

    def prepare(self, spots):
        keys = sorted(set(tile_keys(spots)))
        print(f"Tiles: {len(keys)}; cached: {self.bytes:,} B", flush=True)
        digest = hashlib.sha256()
        missing = set()
        with ThreadPoolExecutor(max_workers=10) as pool:
            for count, (key, result) in enumerate(zip(keys, pool.map(self.fetch, keys)), 1):
                if result is None:
                    missing.add(key)
                digest.update(key.encode() + (result or b"missing"))
                if count % 100 == 0 or count == len(keys):
                    print(f"{count}/{len(keys)}, {self.received:,} B received, {len(missing)} missing", flush=True)
        return missing, digest.hexdigest()


def mosaic(spot, z, radius, missing):
    left, top, right, bottom = bounds(spot, z, radius)
    grid = np.full(((bottom-top+1)*256, (right-left+1)*256), np.nan, dtype=np.float32)
    for y in range(top, bottom+1):
        for x in range(left, right+1):
            key = f"{z}/{x}/{y}.png"
            if key in missing:
                continue
            with Image.open(CACHE / key) as image:
                rgba = np.asarray(image.convert("RGBA"), dtype=np.float32)
            # Mapzen Terrarium，像元中心在半整数位置。透明、无效高程保留 NaN。
            h = rgba[:, :, 0]*256 + rgba[:, :, 1] + rgba[:, :, 2]/256 - 32768
            h[(rgba[:, :, 3] != 255) | (h < -500) | (h > 9000)] = np.nan
            row, col = (y-top)*256, (x-left)*256
            grid[row:row+256, col:col+256] = h

    def sample(lon, lat):
        size = 256 << z
        u = (0.5 + lon/math.tau)*size - left*256 - 0.5
        v = (0.5 - np.arcsinh(np.tan(lat))/math.tau)*size - top*256 - 0.5
        col, row = np.floor(u).astype(int), np.floor(v).astype(int)
        a, b = u-col, v-row
        return ((1-b) * ((1-a)*grid[row, col] + a*grid[row, col+1]) +
                b * ((1-a)*grid[row+1, col] + a*grid[row+1, col+1]))

    return sample


def profile(spot, missing):
    """以真北为 0° 顺时针做球面正算，沿视线寻找仰角最大值。"""
    phi, lam = math.radians(spot["lat"]), math.radians(spot["lng"])
    sp, cp = math.sin(phi), math.cos(phi)
    bearings = np.radians(np.arange(0, 360, STEP))[:, None]
    angles = np.full(len(bearings), -np.inf)
    distances = np.zeros(len(angles), dtype=int)
    start = 0
    for z, end, spacing in RINGS:
        sample = mosaic(spot, z, end, missing)
        if start == 0:
            dem = float(sample(lam, phi))
        if not math.isfinite(dem):
            break
        metres = np.append(np.arange(start + spacing, end, spacing), end)
        start = end
        arc = metres / R
        sa, ca = np.sin(arc), np.cos(arc)
        slat = sp*ca + cp*sa*np.cos(bearings)
        dlon = np.arctan2(np.sin(bearings)*sa*cp, ca - sp*slat)
        height = sample(lam+dlon, np.arcsin(slat))
        # 球心半径向为竖直方向，直接在局部水平系求仰角，包含地球曲率。
        vertical = (R+height)*ca - (R+dem+EYE)
        horizontal = (R+height)*sa
        elevation = np.degrees(np.arctan2(vertical, horizontal))
        best = elevation.max(axis=1)
        keep = best > angles
        distances[keep] = metres[elevation.argmax(axis=1)[keep]]
        # 遇到任意缺测就保留该方向未知，不能把缺瓦片当作无障碍。
        angles = np.maximum(angles, best)

    finite = np.isfinite(angles)
    return {
        "lng": spot["lng"], "lat": spot["lat"],
        "nominal_elevation": spot["elevation"],
        "dem_elevation": round(dem, 1) if math.isfinite(dem) else None,
        "delta_m": round(dem - spot["elevation"], 1) if math.isfinite(dem) else None,
        "complete_directions": int(finite.sum()),
        "angles": [round(float(a), 3) if ok else None for a, ok in zip(angles, finite)],
        "distances_m": [int(d) if ok else None for d, ok in zip(distances, finite)],
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--offline", action="store_true", help="只从项目缓存读取")
    cli.add_argument("--allow-missing", action="store_true", help="允许在瓦片缺失时写入部分结果，缺测值为 null")
    options = cli.parse_args()
    spots = public_spots()
    missing, digest = Archive(options.offline).prepare(spots)
    if missing and not options.allow_missing:
        raise SystemExit(f"{len(missing)} 个缺失图块，未修改现有数据。重试或加 --allow-missing")
    result = {
        "version": 1,
        "source": "Mapzen Terrain Tiles · Terrarium · AWS Open Data",
        "url": f"https://{HOST}{PREFIX}{{z}}/{{x}}/{{y}}.png",
        "attribution": "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
        "method": "真北顺时针，球面正算，像元中心双线性插值，沿各方向取局部水平面以上最大仰角。未计地面大气折射。",
        "earth_radius_m": R,
        "eye_height_m": EYE,
        "step_deg": STEP,
        "radius_m": RINGS[-1][1],
        "rings": [{"zoom": z, "end_m": r, "spacing_m": s} for z, r, s in RINGS],
        "public_sha256": PUBLIC_SHA256,
        "tiles_sha256": digest,
        "missing_tiles": sorted(missing),
        "spots": {},
    }
    for spot in spots:
        p = profile(spot, missing)
        result["spots"][str(spot["id"])] = p
        print(spot["id"], p["dem_elevation"], p["delta_m"], p["complete_directions"], flush=True)
    temp = OUTPUT.with_suffix(".tmp")
    temp.write_text(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n",
                    encoding="utf-8", newline="\n")
    temp.replace(OUTPUT)


if __name__ == "__main__":
    main()
