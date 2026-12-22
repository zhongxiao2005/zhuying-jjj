"""从本地缓存重建京津冀全域高程数据，不联网。

图源为 Mapzen Terrain Tiles / Terrarium，全球高程数据来自 USGS
（GMTED2010、SRTM）和 NOAA（ETOPO1）。来源与署名说明见
https://registry.opendata.aws/terrain-tiles/
https://github.com/tilezen/joerd/blob/master/docs/attribution.md

缓存准备：依次取 XYZ 瓦片 x=104..106、y=47..50 的全部 12 个组合。
从 https://s3.amazonaws.com/elevation-tiles-prod/terrarium/7/{x}/{y}.png
下载原始 PNG，以 {x}_{y}.png 命名，放在同一个目录中。
在项目根目录用已装 NumPy 和 Pillow 的 Python 3 重建：
    python frontend/scripts/prepare-terrain.py <缓存目录>

输出 1024 行 × 768 列，自北向南、从西到东，单位为米，小端 uint16，无头。
"""

import argparse
from pathlib import Path

import numpy as np
from PIL import Image


OUTPUT = Path(__file__).resolve().parents[1] / "public" / "terrain" / "jjj-z7.bin"


def read_tile(path):
    with Image.open(path) as tile:
        if tile.format != "PNG" or tile.mode != "RGB" or tile.size != (256, 256):
            raise ValueError(f"{path} 应为 256×256 RGB PNG")
        red, green, blue = np.asarray(tile, dtype=np.float32).transpose(2, 0, 1)
        return red * 256 + green + blue / 256 - 32768


def clean(dem):
    # 在拼接后的原始数据上一次性判定，避免瓦片接缝或已修复的值影响邻域。
    # 最外围一圈没有完整八邻域，只参加最后的海拔下限处理。
    center = dem[1:-1, 1:-1]
    windows = np.lib.stride_tricks.sliding_window_view(dem, (3, 3))
    # 把每个 3×3 窗口排成一行，去掉中间的第 5 个值。
    neighbors = np.delete(windows.reshape(*center.shape, 9), 4, axis=-1)
    low = neighbors.min(axis=-1)
    high = neighbors.max(axis=-1)
    excess = np.maximum(center - high, low - center)
    extreme = excess > 250
    flat = (high - low < 80) & (excess > 100)
    isolated = extreme | flat
    center[isolated] = np.median(neighbors[isolated], axis=-1)
    print(f"极端孤点 {extreme.sum()}，平坦区孤点 {flat.sum()}，去重替换 {isolated.sum()}")
    print(f"归零的负海拔像元 {(dem < 0).sum()}")
    return np.rint(np.maximum(dem, 0)).astype("<u2")


def main():
    parser = argparse.ArgumentParser(description="从 Terrarium 瓦片重建京津冀高程数据")
    parser.add_argument("cache", type=Path, help="包含 12 张高程瓦片的本地目录")
    cache = parser.parse_args().cache
    dem = np.block([
        [read_tile(cache / f"{x}_{y}.png") for x in range(104, 107)]
        for y in range(47, 51)
    ])
    print(f"原始高程 {dem.min()} 至 {dem.max()} 米")
    result = clean(dem)
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    result.tofile(OUTPUT)
    print(f"{OUTPUT.name}，{result.nbytes} 字节，高程 {result.min()} 至 {result.max()} 米")


if __name__ == "__main__":
    main()
