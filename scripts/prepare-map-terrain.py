"""离线打包前端三维地形。运行 python scripts/prepare-map-terrain.py，依赖 NumPy、Pillow。

只读 .tools/horizons 中的公共图块及原有全域 z7，逐级输出可按 Range 读取的 PNG。
整数米量化和缺测修补仅用于显示，不写入后端地平线、剖面或原始测高数据。
"""

import io
import json
import runpy
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".tools/horizons"
OUT = ROOT / "frontend/public/terrain/tiles"
SIZE = 256


def source_keys():
    # 只打包固定区域和公开机位，避免扫描并输出缓存里其他来源的文件。
    region = runpy.run_path(str(ROOT / "scripts/prepare-profiles.py"))
    detail = runpy.run_path(str(ROOT / "scripts/prepare-horizons.py"))
    keys = set(region["tile_keys"]())
    spots = detail["public_spots"]()
    keys.update(k for k in detail["tile_keys"](spots) if not k.startswith("10/"))
    # 早期缓存还含 z14 半径 2.5 km 的外圈和一张门头沟 z13。缺失时仍可从标准缓存复算。
    extra = {"13/6728/3102.png"}
    for spot in spots:
        left, top, right, bottom = detail["bounds"](spot, 14, 2500)
        extra.update(f"14/{x}/{y}.png" for x in range(left, right+1) for y in range(top, bottom+1))
    keys.update(key for key in extra if (CACHE / key).is_file())
    return sorted(tuple(map(int, k.removesuffix(".png").split("/"))) for k in keys)


def read_tile(key):
    z, x, y = key
    with Image.open(CACHE / f"{z}/{x}/{y}.png") as src:
        if src.format != "PNG" or src.size != (SIZE, SIZE):
            raise ValueError(f"图块格式错误 {key}")
        rgba = np.asarray(src.convert("RGBA"))
    height = rgba[:, :, 0].astype(np.int32) * 256 + rgba[:, :, 1] - 32768 + (rgba[:, :, 2] >= 128)
    # 仅限京津冀。双向线性插值修补区域内异常值，整行无效时只用上下列邻居。
    bad = (rgba[:, :, 3] != 255) | (height < -100) | (height > 3200)
    if bad.any():
        rows, cols = np.where(bad)
        interpolated = np.zeros(len(rows))
        count = np.zeros(len(rows))
        for a, b, h, missing in ((rows, cols, height, bad), (cols, rows, height.T, bad.T)):
            for i in np.unique(a):
                good = np.flatnonzero(~missing[i])
                if good.size:
                    select = a == i
                    interpolated[select] += np.interp(b[select], good, h[i, good])
                    count[select] += 1
        if np.any(count == 0):
            raise ValueError(f"图块缺测范围过大 {key}")
        height[bad] = np.rint(interpolated / count)
    return height, int(bad.sum())


def half(h):
    return (h[::2, ::2] + h[::2, 1::2] + h[1::2, ::2] + h[1::2, 1::2] + 2) // 4


def png(height):
    rgb = np.zeros((SIZE, SIZE, 3), dtype=np.uint8)
    rgb[:, :, 0] = (height + 32768) >> 8
    rgb[:, :, 1] = height & 255
    data = io.BytesIO()
    Image.fromarray(rgb).save(data, "PNG", compress_level=9)
    return data.getvalue()


def prepare():
    keys = source_keys()
    # z7 覆盖 XYZ 104..106 / 47..50。z9 边沿缺少对应 z10 子块处，保留 z7 同位置的双线性插值。
    z7 = np.fromfile(OUT.parent / "jjj-z7.bin", dtype="<u2").reshape(1024, 768)
    z9 = np.array(Image.fromarray(z7.astype(np.int32)).resize((3072, 4096), Image.Resampling.BILINEAR))
    tiles = {}

    def encode(key):
        z, x, y = key
        if z >= 10:
            h, missing = read_tile(key)
            if z == 10:
                i, j = (y - 47 * 8) * 128, (x - 104 * 8) * 128
                z9[i:i+128, j:j+128] = half(h)
        else:
            i, j = (y - 47 * 2**(z-7)) * SIZE, (x - 104 * 2**(z-7)) * SIZE
            h = (z9 if z == 9 else z8)[i:i+SIZE, j:j+SIZE]
            missing = 0
        return png(h), missing

    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUT) as tmp, ThreadPoolExecutor(max_workers=8) as pool:
        folder = Path(tmp)
        for z in (10, 11, 12, 13, 14, 9, 8):
            if z == 8:
                z8 = half(z9)
            if z >= 10:
                level = [key for key in keys if key[0] == z]
            else:
                level = sorted({(z, x >> (10-z), y >> (10-z)) for k, x, y in keys if k == 10})
            with (folder / f"{z}.bin").open("wb") as output:
                repaired = 0
                for (_, x, y), (block, missing) in zip(level, pool.map(encode, level)):
                    tiles[f"{z}/{x}/{y}"] = [output.tell(), len(block)]
                    output.write(block)
                    repaired += missing
                print(f"z{z}: {len(level)} tiles, {output.tell():,} bytes, {repaired} repaired", flush=True)
        index = {
            "source": "Mapzen Terrain Tiles · Terrarium · AWS Open Data",
            "attribution": "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
            "format": "XYZ, 256x256 PNG, 256*R+G-32768 m, B=0, display only",
            "tiles": tiles,
        }
        (folder / "index.json").write_text(json.dumps(index, separators=(",", ":")), encoding="utf-8")
        size = sum(file.stat().st_size for file in folder.iterdir())
        print(f"{len(tiles)} tiles, {size:,} bytes")
        for file in sorted(folder.iterdir()):
            file.replace(OUT / file.name)


if __name__ == "__main__":
    prepare()
