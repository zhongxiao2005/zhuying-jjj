"""提取京津冀普通地图本地数据。用法及 ODbL 来源见 frontend/public/streets/README.md。"""
from collections import Counter
from hashlib import file_digest
import json
import os
from pathlib import Path
import subprocess

import osmium
import shapely

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.tools/streets'
INPUT = CACHE / 'hebei.osm.pbf'
SHA256 = 'd95b516c9731320a174920605eaacfc5ea609587930c2969c3ba38dbbbc5e6df'
# 地图在 z11 以上继续使用 z11 数据。所有等级均为显示取舍，不代表通行能力。
ROADS = {
    'motorway': 5, 'trunk': 5, 'primary': 7, 'secondary': 8, 'tertiary': 9,
    'motorway_link': 8, 'trunk_link': 8, 'primary_link': 9, 'secondary_link': 9,
    'tertiary_link': 10, 'residential': 10, 'unclassified': 10, 'living_street': 10,
    'service': 11, 'pedestrian': 11, 'path': 11, 'track': 11, 'footway': 11,
    'cycleway': 11, 'steps': 11,
}
PLACES = {
    'city': 7, 'town': 8, 'suburb': 9, 'district': 9, 'quarter': 10,
    'village': 10, 'neighbourhood': 11, 'hamlet': 11,
}
WATERWAYS = {'river': 5, 'canal': 7, 'stream': 9}
AREA_KEYS = ('landuse', 'natural', 'waterway', 'leisure')


def line(tags):
    highway = tags.get('highway')
    if highway in ROADS and tags.get('area') != 'yes':
        return 'road', highway, ROADS[highway]
    waterway = tags.get('waterway')
    if waterway in WATERWAYS:
        return 'river', waterway, WATERWAYS[waterway]
    railway = tags.get('railway')
    if railway == 'rail':
        return 'rail', railway, 10 if tags.get('service') else 7
    if railway == 'subway':
        return 'rail', railway, 10
    return None


def area(tags):
    land, natural, leisure = tags.get('landuse'), tags.get('natural'), tags.get('leisure')
    if natural == 'water' or land in ('reservoir', 'basin') or tags.get('waterway') == 'riverbank':
        return 'water', tags.get('water') or land or 'water', 5
    if leisure in ('park', 'garden', 'golf_course', 'common') or land in ('grass', 'recreation_ground'):
        return 'park', leisure or land, 7
    if natural in ('wood', 'scrub', 'grassland') or land in ('forest', 'meadow', 'orchard'):
        return 'wood', natural or land, 5
    if land in ('residential', 'industrial', 'commercial', 'retail'):
        return 'urban', land, 7
    return None


def main():
    with INPUT.open('rb') as source:
        if file_digest(source, 'sha256').hexdigest() != SHA256:
            raise ValueError('OSM 快照与预期版本不同，请先核实来源、日期和文件完整性。')
    boundary = ROOT / 'frontend/src/preview/regions.json'
    region = shapely.geometry.shape(json.loads(boundary.read_text('utf8'))['features'][3]['geometry'])
    shapely.prepare(region)
    data = osmium.FileProcessor(os.path.relpath(INPUT)).with_locations()
    data.with_areas(osmium.filter.KeyFilter(*AREA_KEYS))
    data.with_filter(osmium.filter.KeyFilter('highway', 'place', 'railway', *AREA_KEYS))
    factory = osmium.geom.GeoJSONFactory()
    counts = Counter()
    skipped = []
    with (CACHE / 'base.ndjson').open('w', encoding='utf8', newline='\n') as dst:
        for obj in data:
            tags = obj.tags
            if obj.is_way():
                spec = line(tags)
                if not spec:
                    continue
                geom = factory.create_linestring(obj.nodes)
            elif obj.is_area():
                spec = area(tags)
                if not spec:
                    continue
                try:
                    geom = factory.create_multipolygon(obj)
                except RuntimeError as exc:
                    if 'invalid area' not in str(exc):
                        raise
                    skipped.append(obj.id)
                    continue
            elif obj.is_node():
                place = tags.get('place')
                if place not in PLACES:
                    continue
                # 地名符号的绘制顺序有别于贴地层，先排除项目省界裁切范围外的锚点。
                if not shapely.intersects_xy(region, obj.location.lon, obj.location.lat):
                    continue
                spec = 'place', place, PLACES[place]
                geom = factory.create_point(obj.location)
            else:
                continue
            kind, category, z = spec
            name = tags.get('name:zh-Hans') or tags.get('name:zh') or tags.get('name')
            if not name and kind == 'place':
                continue
            props = {'kind': kind, 'class': category}
            ref = tags.get('ref') if kind == 'road' else None
            # 名称按线排版，跨区道路仍然参与底图绘制，标签不得悬在遮罩外。
            if (name or ref) and kind in ('road', 'river'):
                if not region.covers(shapely.from_geojson(geom)):
                    name = ref = None
            if name:
                props['name'] = name
            if ref:
                props['ref'] = ref
            counts[kind] += 1
            dst.write(f'[{z},{json.dumps(props, ensure_ascii=False, separators=(",",":"))},{geom}]\n')
    meta = {
        'source': 'https://download.geofabrik.de/asia/china/hebei.html',
        'extract': 'hebei-261221.osm.pbf',
        'timestamp': data.header.get('osmosis_replication_timestamp'),
        'sourceSha256': SHA256,
        'counts': dict(counts),
        'skippedInvalidAreas': skipped,
        'attribution': '© OpenStreetMap contributors',
        'license': 'https://opendatacommons.org/licenses/odbl/1-0/',
    }
    print(meta, flush=True)
    subprocess.run(['node', '--max-old-space-size=6800', str(ROOT / 'scripts/prepare-streets.mjs'),
                    json.dumps(meta)], check=True)


if __name__ == '__main__':
    main()
