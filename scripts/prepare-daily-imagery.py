"""京津冀单日真彩色。示例 python scripts/prepare-daily-imagery.py 2026-12-23 --satellite 21
依赖 httpx、numpy、rasterio、Pillow。仅处理公开区域，不读取机位或数据库。
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date
import hashlib
from io import BytesIO
import json
from pathlib import Path
import time

import httpx
import numpy as np
from PIL import Image
from rasterio.features import geometry_mask
from rasterio.transform import from_origin
from rasterio.warp import transform_geom, transform

ROOT = Path(__file__).resolve().parents[1]
MASK = ROOT / "frontend/src/preview/regions.json"
CACHE = ROOT / ".tools/gibs"
BASE = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/"
EDGE = 20037508.342789244
RES = 2*EDGE / (512*256)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("day", type=date.fromisoformat)
    parser.add_argument("--satellite", choices=["20", "21"], default="21")
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    prefix = f"VIIRS_NOAA{args.satellite}_CorrectedReflectance_TrueColor/default/{args.day}/GoogleMapsCompatible_Level9/9/"
    folder = CACHE / prefix
    folder.mkdir(exist_ok=True, parents=True)
    regions = json.loads(MASK.read_text("utf8"))["features"]
    geom = next(f["geometry"] for f in regions if f["properties"]["name"] == "京津冀")
    geom = transform_geom("EPSG:4326", "EPSG:3857", geom)
    xy = np.array([pt for polygon in geom["coordinates"] for pt in polygon[0]])
    ij = (xy * [1, -1] + EDGE) / RES
    left, top = np.floor(ij.min(axis=0)).astype(int)
    right, bottom = np.ceil(ij.max(axis=0)).astype(int)
    x0, y0 = left*RES-EDGE, EDGE-top*RES
    inside = geometry_mask([geom], (bottom-top, right-left), from_origin(x0, y0, RES, RES), invert=True)
    rgba = np.zeros((*inside.shape, 4), dtype="uint8")
    tiles = {}

    def fetch(key):
        y, x = key
        path = folder / f"{y}-{x}.jpg"
        if not path.exists() and not args.offline:
            for attempt in range(3):
                try:
                    r = client.get(f"{BASE}{prefix}{y}/{x}.jpg")
                    r.raise_for_status()
                    with Image.open(BytesIO(r.content)) as im:
                        if im.format != "JPEG" or im.size != (256, 256):
                            raise ValueError("图块异常")
                        im.load()
                    path.write_bytes(r.content)
                    break
                except httpx.TransportError:
                    if attempt == 2:
                        raise
                    time.sleep(2)
        buf = path.read_bytes()
        with Image.open(BytesIO(buf)) as im:
            return key, np.array(im.convert("RGB")), hashlib.sha256(buf).hexdigest()

    def slices(i, start, stop):
        a, b = max(start, i*256), min(stop, (i+1)*256)
        return slice(a-start, b-start), slice(a-i*256, b-i*256)

    keys = {}
    for y in range(top//256, (bottom-1)//256+1):
        for x in range(left//256, (right-1)//256+1):
            sy, iy = slices(y, top, bottom)
            sx, ix = slices(x, left, right)
            if inside[sy, sx].any():
                keys[y, x] = sy, sx, iy, ix
    with httpx.Client(timeout=25) as client, ThreadPoolExecutor(4) as pool:
        for key, rgb, sha in pool.map(fetch, keys):
            sy, sx, iy, ix = keys[key]
            rgba[sy, sx, :3] = rgb[iy, ix]
            tiles[f"{key[0]}/{key[1]}.jpg"] = sha
    # GIBS 无数据的 JPEG 为空黑，连同压缩边缘的极暗像元置透明。云保留。
    valid = inside & (rgba[:, :, :3].max(axis=2) > 8)
    rgba[valid, 3] = 255
    rgba[~valid] = 0
    print(args.day, args.satellite, len(keys), inside.shape, valid.sum()/inside.sum(), flush=True)
    if valid.sum()/inside.sum() < .995:
        raise ValueError("区域覆盖不足 99.5%，未发布。请核查日期、更新延迟及条带空缺")
    west, north = x0, y0
    east, south = right*RES-EDGE, EDGE-bottom*RES
    lng, lat = transform("EPSG:3857", "EPSG:4326", [west, east, east, west], [north, north, south, south])
    dest = ROOT / "frontend/public/terrain" / f"viirs-noaa{args.satellite}-{args.day}.webp"
    Image.fromarray(rgba).save(dest, lossless=True, method=3)
    manifest = dict(day=str(args.day), satellite=f"NOAA-{args.satellite}", source=BASE+prefix,
                    attribution="NASA EOSDIS GIBS · VIIRS", crs="EPSG:3857", coordinates=list(zip(lng, lat)),
                    width=int(right-left), height=int(bottom-top), pixels=int(inside.sum()), valid=int(valid.sum()),
                    url="/terrain/"+dest.name, sha256=hashlib.sha256(dest.read_bytes()).hexdigest(),
                    mask_sha256=hashlib.sha256(MASK.read_bytes()).hexdigest(), tiles=tiles)
    (ROOT / "frontend/src/preview/daily.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False)+"\n",
                                                         encoding="utf8", newline="\n")


if __name__ == "__main__":
    main()
