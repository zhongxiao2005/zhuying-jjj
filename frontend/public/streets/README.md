# 京津冀普通地图 · 本地矢量数据

本目录的地图数据 © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)，提取、筛选、合批、分级和切片后的数据库同样按 [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。地图保留署名和许可链接，分发本目录时请一并保留此说明和数据索引。

[Geofabrik 河北提取区](https://download.geofabrik.de/asia/china/hebei.html)包含北京和天津。源文件为 `hebei-261221.osm.pbf`，数据时间为 2026-12-21 21:22:51 UTC。该快照记录当时的社区制图结果，不含实时交通、道路通行许可或可通行性保证。地图直接读取本地文件，运行时无需请求 OpenStreetMap 地图瓦片。

## 读图与数据结构

- `index.json` 中的 `tiles` 按 XYZ 的 `z/x/y` 索引每块在 `tiles.bin` 中的起始字节和长度。每块单独 Gzip 压缩，解压后为 MVT v2，图层为 `base`，extent 为 8192。服务应支持 HTTP Range。浏览器一次只读取当前视野所需的块。
- `kind` 分为道路 road、铁路 rail、河渠 river、水面 water、林草地 wood、绿地 park、建成区 urban 和聚落 place。`class` 为细类，`name` 优先采用简体中文名，再用中文名或原名称，`ref` 为道路编号。未提供的名称保持缺失。
- z4–6 展示全域主干路、河流、水面与林地。z7–9 逐级加入铁路、其他干道、城镇和绿地。z10–11 包含城市街道和乡村路网。更高缩放继续使用 z11 矢量数据。建筑轮廓由独立数据包提供。
- 低缩放级别对要素做了简化和面积筛选。无名短路合批存储为多段折线，端点保持独立。沿用项目的京津冀轮廓限制地名锚点和跨区道路标注，实际绘图再按统一边界裁切。
- `counts` 记录按类别筛选后的原始数量，不等于切片后可见要素数。异常面标识见 `skippedInvalidAreas`。索引与分块需成对更新，不能混用不同版本。

## 验收

在已安装前端依赖的仓库根目录运行 `node.exe scripts/prepare-streets.mjs --check`，无需原始 PBF 或 Python。命令校验 SHA-256、索引连续性，逐块解压并检查 MVT 几何，同时确认每一级都含有覆盖预置机位的道路分块。分块内有路不代表可以沿路直达机位。

## 复算

仅更新数据包时需要此步骤。使用已安装前端锁定依赖的工作副本，在仓库根目录运行。Python 3.13、Node.js 24 已用于复算。

```powershell
New-Item -ItemType Directory -Force -Path .tools/streets | Out-Null
curl.exe -fSL https://download.geofabrik.de/asia/china/hebei/hebei-261221.osm.pbf -o .tools/streets/hebei.osm.pbf
.venv\Scripts\python.exe -m pip install --target .tools/streets/packages osmium==4.4.0 shapely==2.2.0
$env:PYTHONPATH = (Resolve-Path .tools/streets/packages).Path
.venv\Scripts\python.exe scripts/prepare-streets.py
$manifest = Get-Content -Raw -Encoding UTF8 frontend/public/streets/index.json | ConvertFrom-Json
(Get-FileHash -Algorithm SHA256 frontend/public/streets/tiles.bin).Hash -eq $manifest.sha256
```

原始 PBF 的 SHA-256 为 `d95b516c9731320a174920605eaacfc5ea609587930c2969c3ba38dbbbc5e6df`。脚本会先核对原文件，再调用同名的 MJS 切片程序。若上游已移除历史文件，请使用符合校验值的存档。切换到新快照需同步确认来源、时间、校验值和建筑提取版本。中间文件及提取工具保留在 `.tools/streets`，不随项目发布。
