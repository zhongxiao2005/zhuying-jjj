"""从 World Bank Light Every Night 的开放栅格生成京津冀夜光月合成。

输入为 Suomi NPP VIIRS DNB 的每轨观测及 vflag。输出为有条件筛选的
月内逐夜辐亮度中位数，并非 EOG 官方月合成或地面 Bortle 等级。
只为区域选择相关过轨，仅读取覆盖研究区的数据块，不需要注册或密钥。

在项目根目录可用以下命令单独安装依赖、运行：
    uv venv .tools/nightlights/venv --python 3.13
    uv pip install --python .tools/nightlights/venv/Scripts/python.exe numpy httpx tifffile imagecodecs rasterio
    .tools/nightlights/venv/Scripts/python.exe scripts/prepare-nightlights.py
已缓存输入后加 --offline 可离线复算。
"""

import argparse
import calendar
import gzip
import hashlib
import io
import itertools
import json
import math
import re
import threading
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from xml.etree import ElementTree

import httpx
import numpy as np
import rasterio
import tifffile
from rasterio.features import geometry_mask
from rasterio.transform import from_origin

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".tools" / "nightlights"
BUCKET = "https://globalnightlight.s3.amazonaws.com/"
DOC = "https://worldbank.github.io/OpenNightLights/wb-light-every-night-readme.html"
REGISTRY = "https://registry.opendata.aws/wb-light-every-night/"
REGIONS = ROOT / "frontend/src/preview/regions.json"
BJ = timezone(timedelta(hours=8))
# COG 的栅格中心在经纬度 1/240° 的整数倍，边界则各扩半个像元。
RES = 240
DATA_LIMIT = 750_000_000  # 限制原始文件缓存总量，禁止读取整幅轨道影像。


def region_grid():
    features = json.loads(REGIONS.read_text(encoding="utf-8"))["features"]
    geom = next(f["geometry"] for f in features if f["properties"]["name"] == "京津冀")
    xy = np.array([xy for polygon in geom["coordinates"] for xy in polygon[0]])
    west, south = np.floor(xy.min(axis=0) * RES).astype(int).tolist()
    east, north = np.ceil(xy.max(axis=0) * RES).astype(int).tolist()
    transform = from_origin((west - 0.5) / RES, (north + 0.5) / RES, 1 / RES, 1 / RES)
    mask = geometry_mask([geom], (north - south + 1, east - west + 1), transform, invert=True)
    return west, north, transform, mask


WEST, NORTH, TRANSFORM, INSIDE = region_grid()
HEIGHT, WIDTH = INSIDE.shape


class PublicArchive:
    """以 Range 读取已公开的 COG，并缓存原始字节供复核。"""

    def __init__(self, client, offline):
        self.client = client
        self.offline = offline
        self.cache = WORK / "ranges"
        self.cache.mkdir(exist_ok=True, parents=True)
        self.lock = threading.Lock()
        self.bytes = sum(p.stat().st_size for p in self.cache.iterdir())
        self.used = {}

    def read(self, key, start=0, length=0):
        if length:
            file = self.cache / f"{key.rsplit('/', 1)[1]}.{start}-{length}"
            url = BUCKET + key
            headers = {"Range": f"bytes={start}-{start + length - 1}"}
        else:
            file = self.cache / f"{key.rsplit('/', 1)[1]}.xml"
            url = BUCKET + "?prefix=" + key
            headers = {}
        if not file.is_file():
            if self.offline:
                raise FileNotFoundError(f"本地未缓存 {file.name}")
            with self.lock:
                self.bytes += length or 65536
                if self.bytes > DATA_LIMIT:
                    raise RuntimeError("原始数据缓存达到上限")
            for attempt in range(4):
                try:
                    with self.client.stream("GET", url, headers=headers) as response:
                        response.raise_for_status()
                        if length:
                            interval = f"bytes {start}-{start + length - 1}/"
                            if response.status_code != 206 or not response.headers.get("content-range", "").startswith(interval):
                                raise ValueError("未返回所需的字节范围，拒绝下载整幅影像")
                        if int(response.headers.get("content-length", 0)) > (length or 500_000):
                            raise ValueError("响应大小超过预期")
                        data = response.read()
                    if not length or len(data) == length:
                        break
                except httpx.HTTPError:
                    if attempt == 3:
                        raise
                time.sleep(1 + attempt * 2)
            else:
                raise ValueError("无法取得完整数据块")
            partial = file.with_suffix(file.suffix + ".tmp")
            partial.write_bytes(data)
            partial.replace(file)
        data = file.read_bytes()
        if length and len(data) != length:
            raise ValueError(f"缓存长度异常 {file.name}")
        with self.lock:
            self.used[file.name] = hashlib.sha256(data).hexdigest()
        return data

    def swaths(self, local_date):
        # 京津冀凌晨过境对应 UTC 前一天。筛选北京时间 00:00–03:59 起始的夜轨分段。
        utc = local_date - timedelta(days=1)
        prefix = f"npp_{utc:%Y%m}/SVDNB_npp_d{utc:%Y%m%d}_t1"
        listing = ElementTree.fromstring(self.read(prefix))
        if listing.findtext("{*}IsTruncated") != "false":
            raise ValueError("轨道清单不完整")
        result = []
        for item in listing.findall("{*}Contents"):
            key = item.findtext("{*}Key")
            if re.fullmatch(prefix + r"[6-9]\d{5}_e\d{7}_b\d+_c\d+_\w+\.rade9\.co\.tif", key):
                result.append(key)
        return result


def flag_key(key):
    return key.replace("SVDNB_", "").split("_c", 1)[0] + ".vflag.co.tif"


def valid_observation(flags):
    # World Bank 数据手册表 3。高位 31 无数据，24 高能粒子，22–23 闪电，
    # 14–15 杂散光，6–7 要求夜间，5 要求无月光，2–4 要求晴空和云掩膜质量良好。
    reject = (1 << 31) | (1 << 24) | (3 << 22) | (3 << 14) | (7 << 2)
    required = (2 << 6) | (1 << 5)
    return (flags & (reject | (7 << 5))) == required


class Swath:
    """每幅云优化 GeoTIFF 的中心坐标先对齐到 15 角秒格网，再读相交的块。"""

    def __init__(self, archive, key):
        self.archive = archive
        self.key = key
        self.file = tifffile.TiffFile(io.BytesIO(archive.read(key, 0, 16384)))
        self.page = page = self.file.pages[0]
        tags = page.geotiff_tags
        if not page.is_tiled or page.samplesperpixel != 1 or tags["GeographicTypeGeoKey"] != 4326:
            raise ValueError(f"非预期地理栅格 {key}")
        _, _, _, lon, lat, _ = tags["ModelTiepoint"]
        dx, dy, _ = tags["ModelPixelScale"]
        if abs(dx * RES - 1) > 1e-5 or abs(dy * RES - 1) > 1e-5:
            raise ValueError(f"分辨率有变 {key}")
        x, y = (lon + dx / 2) * RES, (lat - dy / 2) * RES
        if abs(round(x) - x) > .01 or abs(round(y) - y) > .01:
            raise ValueError(f"像元中心没有与 15 角秒网格对齐 {key}")
        self.x0, self.y0 = round(x) - WEST, NORTH - round(y)
        self.cols = math.ceil(page.imagewidth / page.tilewidth)

    def intersects(self):
        return (-self.page.imagewidth < self.x0 < WIDTH and -self.page.imagelength < self.y0 < HEIGHT)

    def blocks(self, keep):
        """仅读取与范围相交且含有目标像元的块，同一行的相邻块尽量合并。"""
        page = self.page
        entries = []
        for row in range(max(0, -self.y0 // page.tilelength),
                         math.ceil(min(page.imagelength, HEIGHT - self.y0) / page.tilelength)):
            for col in range(max(0, -self.x0 // page.tilewidth),
                             math.ceil(min(page.imagewidth, WIDTH - self.x0) / page.tilewidth)):
                x = self.x0 + col * page.tilewidth
                y = self.y0 + row * page.tilelength
                left, top = max(0, x), max(0, y)
                right = min(x + page.tilewidth, self.x0 + page.imagewidth, WIDTH)
                bottom = min(y + page.tilelength, self.y0 + page.imagelength, HEIGHT)
                destination = np.s_[top:bottom, left:right]
                if not keep[destination].any():
                    continue
                source = np.s_[top-y:bottom-y, left-x:right-x]
                i = row * self.cols + col
                if page.databytecounts[i]:
                    entries.append((i, source, destination))

        for _, items in itertools.groupby(enumerate(entries), key=lambda x: x[1][0] - x[0]):
            run = [item[1] for item in items]
            start = page.dataoffsets[run[0][0]]
            last = run[-1][0]
            length = page.dataoffsets[last] + page.databytecounts[last] - start
            if not 0 < length < 8_000_000:
                raise ValueError(f"块范围异常 {self.key}")
            data = self.archive.read(self.key, start, length)
            for i, source, destination in run:
                pos = page.dataoffsets[i] - start
                decoded = page.decode(data[pos:pos + page.databytecounts[i]], i)[0]
                yield destination, decoded[0, :, :, 0][source]

def accumulate(archive, day, names):
    # 同一夜有多轨覆盖时先求夜内均值，避免轨道重叠区域拥有偏大的权重。
    values = np.zeros(INSIDE.shape, np.float32)
    counts = np.zeros(INSIDE.shape, np.uint8)
    sources = []
    for name in names:
        flags = Swath(archive, flag_key(name))
        if not flags.intersects():
            continue
        valid = np.zeros_like(INSIDE)
        for region, data in flags.blocks(INSIDE):
            valid[region] = INSIDE[region] & valid_observation(data)
        item = {"flags": flags.key, "pixels": 0}
        sources.append(item)
        if not valid.any():
            continue
        light = Swath(archive, name)
        item["radiance"] = name
        if (flags.x0, flags.y0, flags.page.shape) != (light.x0, light.y0, light.page.shape):
            raise ValueError(f"辐亮度和质量标记没有对齐 {name}")
        for region, data in light.blocks(valid):
            ok = valid[region] & np.isfinite(data) & (data > -1.5)
            values[region][ok] += data[ok]
            counts[region][ok] += 1
            item["pixels"] += int(ok.sum())
    total = int(np.count_nonzero(counts))
    np.divide(values, counts, out=values, where=counts > 0)
    values[counts == 0] = np.nan
    print(f"{day}: {len(names)} granules, {len(sources)} intersect, {total} valid pixels, "
          f"{archive.bytes / 1e6:.1f} MB input cache", flush=True)
    return values, {"date": day.isoformat(), "files": sources, "valid_pixels": total}


def month(archive, workers):
    days = [date(2025, 12, i) for i in range(1, calendar.monthrange(2025, 12)[1] + 1)]
    with ThreadPoolExecutor(max_workers=workers) as pool:
        runs = list(pool.map(archive.swaths, days))
        print(f"Starting {len(days)} nights with {sum(map(len, runs))} candidate granules", flush=True)
        samples = list(pool.map(lambda d, keys: accumulate(archive, d, keys), days, runs))
    stack = np.stack([v for v, _ in samples])
    counts = np.sum(np.isfinite(stack), axis=0, dtype=np.uint8)
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="All-NaN slice encountered")
        light = np.nanmedian(stack, axis=0, overwrite_input=True)
    return light, counts, [item for _, item in samples]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--workers", default=5, type=int, choices=range(1, 9))
    args = parser.parse_args()
    with httpx.Client(timeout=25) as client:
        archive = PublicArchive(client, args.offline)
        light, counts, records = month(archive, args.workers)
    save(light, counts, records, archive)


PREFIX = "viirs-202512"
CREDIT = "World Bank – Light Every Night / NOAA NCEI / University of Michigan"
UNITS = "nW cm⁻² sr⁻¹"


def artifact(suffix):
    return WORK / (PREFIX + suffix)


def write_tif(path, data, nodata, band):
    with rasterio.open(path, "w", driver="GTiff", width=WIDTH, height=HEIGHT, count=1,
                       dtype=data.dtype, transform=TRANSFORM, crs="EPSG:4326",
                       nodata=nodata, tiled=True, compress="DEFLATE",
                       predictor=3 if data.dtype.kind == "f" else 2) as dst:
        dst.write(data, 1)
        dst.set_band_description(1, band)
        dst.update_tags(source=CREDIT, source_url=REGISTRY, period="2025-12 Asia/Shanghai",
                        method="Median of eligible nightly means, masked to Jing-Jin-Ji")


def write_overlay(light, counts, bounds):
    """为 MapLibre image source 等距采样墨卡托纵轴。统计数据始终用原始经纬网。"""
    west, south, east, north = bounds
    mercator = np.arcsinh(np.tan(np.radians([north, south])))
    midpoints = np.linspace(*mercator, HEIGHT, endpoint=False) + (mercator[1] - mercator[0]) / (2 * HEIGHT)
    lats = np.degrees(np.arctan(np.sinh(midpoints)))
    rows = np.clip(np.rint(NORTH - lats * RES).astype(int), 0, HEIGHT - 1)
    values = np.maximum(0, np.nan_to_num(light[rows]))
    thresholds = [0, 0.5, 2, 5, 15, 50, 100]
    colors = np.array([[29, 52, 107, 28], [50, 117, 180, 58], [136, 124, 166, 98],
                       [231, 109, 67, 139], [255, 155, 57, 172], [255, 218, 113, 204],
                       [255, 250, 221, 230]], np.uint8)
    rgba = np.stack([np.interp(np.log1p(values), np.log1p(thresholds), channel)
                     for channel in colors.T]).astype("uint8")
    coverage = counts[rows]
    rgba[3][coverage < 3] //= 2
    rgba[:, (coverage == 0) | (coverage == 255)] = 0
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", rasterio.errors.NotGeoreferencedWarning)
        with rasterio.open(artifact(".png"), "w", driver="PNG", width=WIDTH, height=HEIGHT,
                           count=4, dtype="uint8") as layer:
            layer.write(rgba)
    return {"coordinates": [[west, north], [east, north], [east, south], [west, south]],
            "crs": "EPSG:3857", "ramp": dict(zip(thresholds, colors.tolist())),
            "notes": "色标仅作对数亮度显示，负辐亮度按零着色，有效观测少于 3 夜时透明度减半。无观测或界外完全透明。"}


def summarize(light, counts):
    # 只取项目内置的公开测试点做空间核验，不读数据库和用户自建位置。
    examples = {}
    for point in json.loads((ROOT / "data/spots.json").read_text(encoding="utf-8")):
        col = math.floor(point["lng"] * RES - WEST + .5)
        row = math.floor(NORTH - point["lat"] * RES + .5)
        n = int(counts[row, col]) if 0 <= row < HEIGHT and 0 <= col < WIDTH else 255
        examples[point["name"]] = {
            "column": col, "row": row,
            "nights": n if n != 255 else None,
            "radiance": round(float(light[row, col]), 5) if 0 < n < 255 else None,
        }
    finite = np.isfinite(light)
    if not np.array_equal(finite, (counts > 0) & INSIDE) or not np.array_equal(counts == 255, ~INSIDE):
        raise ValueError("辐亮度与有效夜数掩膜不一致")
    return {
        "pixels_inside": int(INSIDE.sum()), "pixels_valid": int(finite.sum()),
        "valid_fraction": float(finite.sum() / INSIDE.sum()),
        "pixels_with_at_least_3_nights": int(np.count_nonzero((counts >= 3) & INSIDE)),
        "night_histogram": np.bincount(counts[INSIDE], minlength=32).tolist(),
        "radiance_percentiles": dict(zip([0, 5, 50, 95, 99, 100],
                                         np.percentile(light[finite], [0, 5, 50, 95, 99, 100]).tolist())),
        "spot_checks": examples,
    }


def write_json(path, obj):
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8", newline="\n")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save(light, counts, records, archive):
    counts[~INSIDE] = 255
    summary = summarize(light, counts)
    bounds = list(rasterio.transform.array_bounds(HEIGHT, WIDTH, TRANSFORM))
    write_tif(artifact(".tif"), light, np.nan, "Median nighttime radiance, nW/cm^2/sr")
    write_tif(artifact("-nights.tif"), counts, 255, "Count of usable nights")
    overlay = write_overlay(light, counts, bounds)
    raw = light.astype("<f4").tobytes() + counts.tobytes()
    artifact(".bin.gz").write_bytes(gzip.compress(raw, compresslevel=6, mtime=0))
    # 用另一套读取流程核对输出是否逐像元一致。
    with rasterio.open(artifact(".tif")) as a, rasterio.open(artifact("-nights.tif")) as b:
        if a.crs.to_epsg() != 4326 or b.crs != a.crs or a.transform != TRANSFORM or b.transform != TRANSFORM:
            raise ValueError("地理参考写出错误")
        if not np.array_equal(a.read(1), light, equal_nan=True) or not np.array_equal(b.read(1), counts):
            raise ValueError("GeoTIFF 回读数据不一致")
    if gzip.decompress(artifact(".bin.gz").read_bytes()) != raw:
        raise ValueError("二进制压缩包校验不通过")
    write_json(artifact("-sources.json"), {
        "bucket": BUCKET, "days": records, "sha256_of_http_ranges": dict(sorted(archive.used.items())),
        "bytes_read": sum((archive.cache / name).stat().st_size for name in archive.used),
    })
    write_json(artifact("-checks.json"), summary)
    downloaded = datetime.fromtimestamp((archive.cache / next(iter(archive.used))).stat().st_mtime, BJ)
    metadata = {
        "title": "京津冀 VIIRS 逐夜辐亮度中位数（12 月 5–31 日）", "period": "2025-12",
        "timezone": "Asia/Shanghai", "satellite": "Suomi NPP VIIRS DNB", "units": UNITS,
        "attribution": CREDIT, "source": REGISTRY, "quality_reference": DOC,
        "license_as_listed": "World Bank Open Database License (ODbL)",
        "license_link_as_listed": "https://creativecommons.org/licenses/by/4.0/",
        "archive_accessed": downloaded.date().isoformat(),
        "method": "选取北京时间 2025 年 12 月 5–31 日每天 00:00–03:59 开始的夜轨切片，仅保留晴空、无月光、夜间、无杂散光且没有闪电或高能粒子标记的可用观测。重叠轨道先按夜取均值，再对当月有效夜取中位数。",
        "limitations": "北京时间 12 月 1–4 日无轨道清单，未补值。单月历史卫星向上辐亮度，非地面天空亮度或 Bortle 实测，非实时。未校正雪、气溶胶、火点、临时照明或视角影响。低值可能受噪声影响。少于 3 个有效夜的像元需谨慎使用。",
        "mask": "项目 DataV 京津冀外轮廓，按像元中心裁剪",
        "mask_file_sha256": digest(REGIONS), "width": WIDTH, "height": HEIGHT,
        "crs": "EPSG:4326", "bounds_wsen": bounds, "pixels_per_degree": RES,
        "binary": {"order": "row-major north to south, west to east",
                   "bands": ["float32 little-endian radiance, NaN if missing",
                             "uint8 number of valid nights, 0 if missing, 255 outside region"]},
        "overlay": overlay, "valid_fraction": summary["valid_fraction"],
        "sha256": {artifact(s).name: digest(artifact(s)) for s in (".bin.gz", ".png", ".tif", "-nights.tif", "-sources.json", "-checks.json")},
    }
    write_json(artifact(".json"), metadata)
    print(f"{WIDTH} × {HEIGHT}, valid {summary['valid_fraction']:.2%}; saved to {WORK}")


if __name__ == "__main__":
    main()
