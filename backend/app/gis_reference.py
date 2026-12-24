"""只读辅助数据。没有完整匹配的身份和坐标时不返回参考值。"""
from functools import lru_cache
import json
from pathlib import Path

from . import nightlights

DATA = Path(__file__).resolve().parents[2] / 'data'


@lru_cache(maxsize=8)
def _load(path, stamp):
    return json.loads(path.read_text(encoding='utf8'))


def _read(path, default):
    try:
        return _load(path, path.stat().st_mtime_ns)
    except (OSError, ValueError):
        return default


def _match(rows, point):
    return next((row for row in rows if all(row[k] == point.get(k) for k in ('id', 'lng', 'lat'))), None)


def add_references(properties):
    surface = _read(DATA / 'surface.json', {})
    sample = _match(surface.get('samples', []), properties)
    if sample and sample['surface_m'] is not None and not (properties.get('is_custom') or properties.get('temporary')):
        properties['surface_reference'] = {
            'meters': sample['surface_m'], 'product': surface['product'],
            'vertical': surface['vertical'], 'source': surface['source'],
            'attribution': surface['attribution'],
        }
    peak = properties.get('target_peak')
    if not peak or not peak.get('approximate'):
        return
    target = _match(_read(DATA / 'target-references.json', []), peak)
    if target and target['name'] == peak['name'] and target.get('reference'):
        peak['reference'] = dict(target['reference'])
        peak['elevation_basis'] = 'GLO-30 DSM'
    elif _match(_read(DATA / 'peaks.json', []), peak):
        # 保留原表和外键，但不对外发布固定偏移坐标。
        peak.update(lng=None, lat=None, elevation=None, status='待核实')


def zone_stats():
    info = nightlights.metadata()
    if not info.get('available'):
        return {}
    summary = _read(nightlights.DATA / (nightlights.NAME + '-zones.json'), {})
    if (summary.get('period') != info['period'] or
            summary.get('raster_sha256') != info['sha256'][nightlights.RASTER.name]):
        return {}
    definitions = _read(DATA / 'zones.json', [])
    return {z['id']: dict(period=info['period'], units=info['units'], median=z['median'],
                          cells=z['cells'], usable=z['usable'])
            for z in summary['zones'] if any(all(z[k] == v for k, v in d.items()) for d in definitions)}
