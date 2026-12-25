# 京津冀建筑轮廓与楼体

© [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)。本目录的派生数据按 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。与相邻的 [streets 路网](../streets/README.md) 使用同一份 [Geofabrik 河北提取区](https://download.geofabrik.de/asia/china/hebei.html) 2026-12-21 快照。分发时请保留数据、许可、索引及署名。

## 读图

仅保留项目边界内的有效建筑多边形，包括内院孔洞。排除单独屋顶、地下、在建、拆除等条目。共 395,216 个轮廓，按多边形外环计数，不能据此推算全域真实建筑总数。

| 依据 | 数量 | 展示方式 |
| --- | ---: | --- |
| 标注高度 height | 3,578 | 使用有效的米制高度值，三维呈蓝灰色 |
| 层数 building:levels | 22,840 | 缺少可用高度时，按每层 3 米估算，三维呈米灰色 |
| 仅有轮廓 | 368,798 | 只在二维地图显示，缺失高度保持未知 |

楼体只表达轮廓和高度，未还原立面、屋顶形状或建筑分部。实际层高有差异，标注高度也未经现场核实，模型不参与地形遮挡、日照或测量计算。

## 复算

按[路网准备步骤](../streets/README.md)准备同一份 PBF、Python 工具和前端依赖。在项目根目录执行以下命令，生成脚本会重建本目录的数据文件。

```powershell
$env:PYTHONPATH = (Resolve-Path .tools/streets/packages).Path
.venv\Scripts\python.exe scripts/prepare-buildings.py .tools/streets/hebei.osm.pbf
$manifest = Get-Content -Raw -Encoding UTF8 frontend/public/buildings/index.json | ConvertFrom-Json
(Get-FileHash -Algorithm SHA256 frontend/public/buildings/tiles.bin).Hash -eq $manifest.sha256
```

脚本核对输入 SHA-256 后，提取轮廓并调用 scripts/pack-buildings.mjs。index.json 记录分组计数、压缩包校验值和每个 z12 瓦片的字节偏移与长度。瓦片按 Gzip 压缩，解压后为 MVT 的 building 图层。浏览器按视野和缩放级别用 HTTP Range 读取，避免首屏加载整个数据包。
