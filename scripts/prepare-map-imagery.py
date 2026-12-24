"""为非商业教学地图准备 EOxCloudless 2025 的本地底图。

EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH
(Contains modified Copernicus Sentinel data 2025), CC BY-NC-SA 4.0.
https://cloudless.eox.at/documentation/license
只读取固定全域和公开机位附近的背景瓦片，保留 JPEG 原始字节。无数据库访问。
"""
import argparse
import hashlib
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from pathlib import Path
import runpy
import time
from urllib.request import urlopen

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "frontend/public/terrain"
CACHE = ROOT / ".tools/eox-2025"
URL = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/"


def read_tile(key, offline):
    z, x, y = key
    path = CACHE / f"{z}-{x}-{y}.jpg"
    for attempt in range(3):
        try:
            if path.exists() or offline:
                data = path.read_bytes()
            else:
                with urlopen(f"{URL}{z}/{y}/{x}.jpg", timeout=12) as response:
                    data = response.read(200_000)
            with Image.open(BytesIO(data)) as im:
                if im.size != (256, 256) or im.format != "JPEG":
                    raise ValueError(key)
                im.load()
            if not path.exists():
                path.write_bytes(data)
            return data
        except OSError as exc:
            if attempt == 2 or offline or getattr(exc, "code", None) in (403, 429):
                raise
            time.sleep(2 + attempt)


def pack(offline):
    shared = runpy.run_path(str(ROOT / "scripts/prepare-horizons.py"))
    spots = shared["public_spots"]()
    keys = {(8, x, y) for x in range(208, 214) for y in range(94, 101)}
    for spot in spots:
        x0, y0, x1, y1 = shared["bounds"](spot, 12, 2000)
        keys.update((12, x, y) for x in range(x0, x1+1) for y in range(y0, y1+1))
    CACHE.mkdir(parents=True, exist_ok=True)
    keys = sorted(keys)
    print(f"{len(keys)} background tiles", flush=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        images = list(pool.map(lambda k: read_tile(k, offline), keys))
    index = {}
    body = bytearray()
    for key, data in zip(keys, images):
        index["/".join(map(str, key))] = [len(body), len(data)]
        body.extend(data)
    header = json.dumps(index, separators=(",", ":")).encode()
    output = OUT / "eox-2025.bin"
    output.write_bytes(len(header).to_bytes(4, "little") + header + body)
    manifest = {
        "source": URL, "year": 2025, "license": "CC BY-NC-SA 4.0",
        "attribution": "EOxCloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)",
        "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
        "tiles": {key: hashlib.sha256(image).hexdigest() for key, image in zip(index, images)},
    }
    (OUT / "eox-2025.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8", newline="\n")
    print(output, output.stat().st_size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true")
    pack(parser.parse_args().offline)
