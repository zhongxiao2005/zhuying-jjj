"""从 Geofabrik 的京津冀 OSM 提取建筑外轮廓。仅离线复算需要 osmium 和 shapely。
用法：python scripts/prepare-buildings.py .tools/streets/hebei.osm.pbf
"""
from collections import Counter
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import osmium
from shapely import prepare
from shapely.geometry import Polygon, shape

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "https://download.geofabrik.de/asia/china/hebei.html"


def elevation(tags):
    # 仅处理明确米制的正数。缺测时允许用地上层数估算，明示依据。
    h = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(?:m|米)?", tags.get("height", "").strip())
    if h and 0 < float(h[1]) <= 700:
        return {"height": float(h[1]), "basis": "height"}
    levels = tags.get("building:levels", "").strip()
    if re.fullmatch(r"\d+", levels) and 0 < int(levels) <= 150:
        return {"height": 3 * int(levels), "basis": "levels"}
    return {}


def extract(path, output):
    regions = json.loads((ROOT / "frontend/src/preview/regions.json").read_text("utf-8"))
    region = shape(regions["features"][3]["geometry"]).buffer(0)
    prepare(region)
    stats = Counter()
    # 不把关系中的孔洞或未闭合的墙线当成建筑。保留面积关系的中庭。
    data = osmium.FileProcessor(os.path.relpath(path)).with_locations().with_areas().with_filter(
        osmium.filter.EntityFilter(osmium.osm.AREA)).with_filter(osmium.filter.KeyFilter("building"))
    with output.open("w", encoding="utf-8") as out:
        for area in data:
            tags = area.tags
            if (tags["building"] in {"no", "construction", "demolished", "ruins", "roof"}
                    or tags.get("location") == "underground" or tags.get("layer", "").startswith("-")):
                continue
            props = elevation(tags)
            for ring in area.outer_rings():
                shell = [(n.lon, n.lat) for n in ring]
                holes = [[(n.lon, n.lat) for n in h] for h in area.inner_rings(ring)]
                footprint = Polygon(shell, holes)
                if not footprint.is_valid or not region.covers(footprint):
                    continue
                record = [shell, *holes]
                out.write(json.dumps([record, props], separators=(",", ":")) + "\n")
                stats[props.get("basis", "footprint")] += 1
    print(stats)
    return stats


if __name__ == "__main__":
    src = Path(sys.argv[1]).resolve()
    with src.open('rb') as f:
        if file_digest(f, 'sha256').hexdigest() != 'd95b516c9731320a174920605eaacfc5ea609587930c2969c3ba38dbbbc5e6df':
            raise ValueError('请使用与普通地图相同的 2026-12-21 数据快照。')
    work = ROOT / ".tools/buildings"
    work.mkdir(parents=True, exist_ok=True)
    input_file = work / "footprints.ndjson"
    counts = extract(src, input_file)
    subprocess.run(["node", str(ROOT / "scripts/pack-buildings.mjs"), str(input_file),
                    json.dumps({"source": SOURCE, "extract": src.name, "counts": counts})], check=True)
