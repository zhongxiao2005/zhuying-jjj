"""公开机位的 GLO-30 地表高程对照。使用 prepare-nightlights 的预处理依赖及 Pillow。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
import math
from pathlib import Path
import runpy
from threading import Lock
import time

import httpx
import tifffile

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.tools/copernicus'
CACHE_LOCK = Lock()
OUT = ROOT / 'data/surface.json'
BUCKET = 'https://copernicus-dem-30m.s3.amazonaws.com/'
CREDIT = ('Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence '
          'and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.')


def read_range(client, tile, start, size):
    path = CACHE / f'{tile}.{start}-{size}'
    if not 0 < size <= 6_000_000:
        raise ValueError('异常分块大小')
    if not path.exists() and client:
        end = start + size - 1
        for attempt in range(3):
            try:
                with client.stream('GET', BUCKET + tile + '/' + tile + '.tif',
                                   headers={'Range': f'bytes={start}-{end}'}) as r:
                    r.raise_for_status()
                    if r.status_code != 206 or not r.headers['content-range'].startswith(f'bytes {start}-{end}/'):
                        raise ValueError('需要分块读取')
                    data = r.read()
                    if len(data) != size:
                        raise ValueError('响应不完整')
                    with CACHE_LOCK:
                        if not path.exists():
                            temp = path.with_suffix(path.suffix + '.part')
                            temp.write_bytes(data)
                            temp.replace(path)
                    break
            except httpx.TransportError:
                if attempt == 2:
                    raise
                time.sleep(2)
    data = path.read_bytes()
    if len(data) != size:
        raise ValueError(path.name)
    return data


def sample(client, spot):
    x, y = spot['lng'], spot['lat']
    # GLO-30 以西北网格节点定位，包含北边、不包含南边。
    tile = f'Copernicus_DSM_COG_10_N{math.ceil(y)-1:02}_00_E{math.floor(x):03}_00_DEM'
    header = read_range(client, tile, 0, 32768)
    with tifffile.TiffFile(BytesIO(header)) as f:
        page = f.pages[0]
        meta = f.geotiff_metadata
        if meta['GeographicTypeGeoKey'] != 4326 or meta['GTRasterTypeGeoKey'] != 2:
            raise ValueError('预期 WGS84 PixelIsPoint')
        _, _, _, west, north, _ = page.tags['ModelTiepointTag'].value
        dx, dy, _ = page.tags['ModelPixelScaleTag'].value
        col = min(page.imagewidth-1, round((x-west)/dx))
        row = min(page.imagelength-1, round((north-y)/dy))
        if abs(west + col*dx - x) > dx or abs(north - row*dy - y) > dy:
            raise ValueError('取样超出分块')
        i = (row // page.tilelength) * math.ceil(page.imagewidth/page.tilewidth) + col // page.tilewidth
        start, size = page.dataoffsets[i], page.databytecounts[i]
        block = read_range(client, tile, start, size)
        pixels = page.decode(block, i)[0]
        z = float(pixels[0, row % page.tilelength, col % page.tilewidth, 0])
        # tifffile 在文件没有显式 NoData 标签时也会给出默认值 0。
        if not math.isfinite(z) or (42113 in page.tags and z == page.nodata):
            z = None
        return dict(id=spot['id'], lng=x, lat=y, surface_m=round(z, 1) if z is not None else None,
                    tile=tile, row=row, col=col, start=start, size=size,
                    sha256=hashlib.sha256(block).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--offline', action='store_true')
    args = parser.parse_args()
    spots = runpy.run_path(str(ROOT / 'scripts/prepare-horizons.py'))['public_spots']()
    CACHE.mkdir(parents=True, exist_ok=True)
    targets = [p for p in json.loads((ROOT / 'data/target-references.json').read_text('utf8')) if 'reference' in p]
    coords = [(p['id'], p['lng'], p['lat']) for p in targets]
    if hashlib.sha256(json.dumps(coords).encode()).hexdigest() != '4797a710a67dd81b968eec70a24e2c7764ffcedb2d6ce31afadc7b9ae659080f':
        raise ValueError('公开目标坐标发生变化，请先复核')
    with httpx.Client(timeout=45) as client, ThreadPoolExecutor(3) as pool:
        samples = list(pool.map(lambda spot: sample(None if args.offline else client, spot), spots + targets))
    result = dict(source='https://registry.opendata.aws/copernicus-dem/', bucket=BUCKET,
                  product='Copernicus DEM GLO-30 (AWS 2021 release)', vertical='EGM2008',
                  attribution=CREDIT, samples=samples[:len(spots)], targets=samples[len(spots):])
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)+'\n', encoding='utf8', newline='\n')


if __name__ == '__main__':
    main()
