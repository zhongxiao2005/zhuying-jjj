"""统计 北京各示意区范围内可靠的 VIIRS 像元，独立于 Bortle。依赖 numpy、pyproj。"""
import gzip
import hashlib
import json
from pathlib import Path

import numpy as np
from pyproj import Geod

ROOT = Path(__file__).resolve().parents[1] / 'data'
DATA = ROOT / 'nightlights'
BASE = 'viirs-202512'


def main():
    info = json.loads((DATA / (BASE + '.json')).read_text('utf8'))
    packed = (DATA / (BASE + '.bin.gz')).read_bytes()
    digest = hashlib.sha256(packed).hexdigest()
    if digest != info['sha256'][BASE + '.bin.gz']:
        raise ValueError('VIIRS 数据与清单不符')
    raw = gzip.decompress(packed)
    h, w = info['height'], info['width']
    light = np.frombuffer(raw, dtype='<f4', count=h*w).reshape(h, w)
    nights = np.frombuffer(raw, dtype='uint8', offset=4*h*w).reshape(h, w)
    west, _, _, north = info['bounds_wsen']
    res = info['pixels_per_degree']
    xx = west + (np.arange(w)+0.5)/res
    yy = north - (np.arange(h)+0.5)/res
    geod = Geod(ellps='WGS84')
    stats = []
    for z in json.loads((ROOT / 'zones.json').read_text('utf8')):
        # 外接框留余量，再对像元中心做椭球距离判断，不依赖显示图层的多边形近似。
        rows, cols = np.where((np.abs(yy[:, None]-z['lat']) <= z['km']/100) &
                              (np.abs(xx[None, :]-z['lng']) <= z['km']/75) & (nights != 255))
        lng, lat = xx[cols], yy[rows]
        _, _, distance = geod.inv(lng, lat, np.full_like(lng, z['lng']), np.full_like(lat, z['lat']))
        inside = distance <= z['km'] * 1000
        valid = inside & (nights[rows, cols] >= 3) & np.isfinite(light[rows, cols])
        samples = light[rows[valid], cols[valid]]
        stats.append({**z, 'cells': int(inside.sum()), 'usable': int(samples.size),
                      'median': round(float(np.median(samples)), 3) if samples.size else None})
    out = dict(period=info['period'], units=info['units'], raster_sha256=digest, zones=stats)
    (DATA / (BASE+'-zones.json')).write_text(json.dumps(out, indent=2, ensure_ascii=False)+'\n',
                                             encoding='utf8', newline='\n')


if __name__ == '__main__':
    main()
