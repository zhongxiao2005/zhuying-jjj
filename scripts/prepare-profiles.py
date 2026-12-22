"""为京津冀离线地形剖面打包 Mapzen Terrarium 分块。

在项目根目录运行 python scripts/prepare-profiles.py。仅预处理依赖 NumPy、Pillow。
用 --offline 从 .tools/horizons 复算。固定公共矩形覆盖京津冀及边缘像元，
不访问用户机位、数据库或查询历史。复用 prepare-horizons.py 的受限下载器。
用 --detail --offline 单独打包 29 个公开机位的 z13、z14 近景，不更新 z10。
"""

import argparse
import hashlib
import json
import math
import runpy
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/profiles"
ZOOM = 10
BOUNDS = (113.0, 36.0, 120.0, 43.0)
LIMIT = 50_000_000


def tile_keys():
    # Web Mercator XYZ，边缘为双线性插值额外预留 1 像元。
    west, south, east, north = BOUNDS
    size = 1 << ZOOM

    def x(lng):
        return size * (0.5 + lng / 360)

    def y(lat):
        return size * (0.5 - math.asinh(math.tan(math.radians(lat))) / math.tau)

    for col in range(int(x(west) - 1/256), int(x(east) + 1/256) + 1):
        for row in range(int(y(north) - 1/256), int(y(south) + 1/256) + 1):
            yield f"{ZOOM}/{col}/{row}.png"


def encode(path):
    with Image.open(path) as image:
        rgba = np.asarray(image.convert("RGBA"))
    # 将 3 个字节平面分开再压缩，完整保留原始 Terrarium 的 1/256 米编码。
    # 此编码步长不代表 DEM 观测精度。透明、异常低值或溢出用 RGB(0,0,0) 标记。
    rgb = rgba[:, :, :3].copy()
    whole = rgb[:, :, 0].astype(np.int32)*256 + rgb[:, :, 1] - 32768
    invalid = (rgba[:, :, 3] != 255) | (whole < -500) | (whole > 9000)
    rgb[invalid] = 0
    return zlib.compress(rgb.transpose(2, 0, 1).tobytes(), 6), int(invalid.sum())


def detail_levels(shared):
    spots = shared["public_spots"]()  # 校验内置机位坐标指纹，排除私有坐标。
    radii = {z: radius for z, radius, _ in shared["RINGS"] if z in (13, 14)}
    # 东灵山以北约 2.2 km 有 z14 异常行。局部包与地平线保持同一安全半径。
    if len(spots) != 29 or radii != {13: 6700, 14: 1900}:
        raise SystemExit("公开机位数或近景半径发生变化，请先复核覆盖范围")
    centers = [[spot["lng"], spot["lat"]] for spot in sorted(spots, key=lambda s: s["id"])]
    # 地平线的球面外接框已为双线性邻居留出 1 像元。只打包选中的层级，重叠区域去重。
    keys = sorted(set(shared["tile_keys"](spots)))
    return [(zoom, [k for k in keys if k.startswith(f"{zoom}/")],
             {"centers": centers, "radius_m": radius}) for zoom, radius in sorted(radii.items())]


def check_sources(archive, keys):
    source_hash = hashlib.sha256()
    with ThreadPoolExecutor(max_workers=8) as pool:
        for key, digest in zip(keys, pool.map(archive.fetch, keys)):
            if not digest:
                raise SystemExit(f"缺少 {key}，本次不覆盖已有剖面数据")
            source_hash.update(key.encode() + digest)
    print(f"{len(keys)} tiles, {archive.received:,} B downloaded", flush=True)
    return source_hash.hexdigest()


def pack(cache, zoom, keys, extra, source_sha256):
    OUT.mkdir(parents=True, exist_ok=True)
    packed_path = OUT / f"terrain-z{zoom}.bin"
    index_path = OUT / f"terrain-z{zoom}.json"
    packed_temp = packed_path.with_suffix(".bin.tmp")
    index_temp = index_path.with_suffix(".json.tmp")
    content_hash = hashlib.sha256()
    tiles = {}
    nodata = 0
    with packed_temp.open("wb") as dest:
        for key in keys:
            block, invalid = encode(cache / key)
            nodata += invalid
            tiles[key] = [dest.tell(), len(block), hashlib.sha256(block).hexdigest()]
            content_hash.update(block)
            dest.write(block)
        size = dest.tell()
    index = {
        "version": 1, "zoom": zoom, "bounds_wsen": BOUNDS,
        **extra,
        "source": "Mapzen Terrain Tiles · Terrarium · AWS Open Data",
        "url": "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
        "attribution": "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
        "format": "XYZ, 256x256, zlib planar RGB, 256*R+G+B/256-32768 m, RGB(0,0,0) nodata",
        "invalid_pixels": nodata, "source_sha256": source_sha256,
        "packed_bytes": size, "packed_sha256": content_hash.hexdigest(),
        "tiles": tiles,
    }
    encoded = (json.dumps(index, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if size + len(encoded) > LIMIT:
        packed_temp.unlink()
        raise SystemExit("超过 50 MB 限额，保留现有文件")
    index_temp.write_bytes(encoded)
    packed_temp.replace(packed_path)
    index_temp.replace(index_path)
    print(f"{size + len(encoded):,} B total, {nodata} nodata, SHA256 {content_hash.hexdigest()}")


def prepare(offline, detail=False):
    if detail and not offline:
        raise SystemExit("--detail 仅支持与 --offline 一起使用，不下载瓦片")
    shared = runpy.run_path(str(ROOT / "scripts/prepare-horizons.py"))
    archive = shared["Archive"](offline)
    levels = detail_levels(shared) if detail else [(ZOOM, list(tile_keys()), {})]
    # 两层缓存都齐全后才开始生成，缺少任一瓦片时保留已有文件。
    digests = [check_sources(archive, keys) for _, keys, _ in levels]
    for (zoom, keys, extra), digest in zip(levels, digests):
        pack(shared["CACHE"], zoom, keys, extra, digest)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--offline", action="store_true", help="从工程缓存离线生成")
    cli.add_argument("--detail", action="store_true", help="仅用本地缓存生成公开机位近景包，须加 --offline")
    args = cli.parse_args()
    prepare(args.offline, args.detail)
