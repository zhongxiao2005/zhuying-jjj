# 京津冀地图数据更新记录 · V52–V53

2026-12-24 核查。日期分别标明卫星观测日、年度产品或发布版本。以下为本次可直接获取、可复算且适用于教学项目的数据。运行根目录 `start.bat`，确认[本机接口](http://127.0.0.1:5173/api/health)的主版本与 [api-version.json](../api-version.json) 一致。V52 更新的数据在 V53 继续使用。V52 基础资料来自组员提交 `464bbbf`，目标参考资料在本地接口读取，数据库结构与初始化逻辑保持原样。无需手工下载图层或配置外部密钥。

## 在页面上复核

| 入口 | 应看到的内容 | 使用限制 |
| --- | --- | --- |
| 三维地形 → 地图图层 → 单日真彩色 | NOAA-21 VIIRS，2026-12-23 | 保留云、霾与光照，适合区域概览。时间轴只控制模拟时间 |
| 三维地形 → 地图图层 → 仅用 2025 底图 | 2025 年度无云影像，与单日图互斥 | 两项都关闭时，近景仍可叠加采集日期各异的 Esri World Imagery |
| 地图图层 → 卫星夜光 | 2025 年 12 月 5–31 日中位数 | 有效夜数随地点变化。不能换算地面天空亮度 |
| 地图图层 → 光污染示意 → 分区夜光 | 7 个圆形示意区的辐亮度中位数及可用像元占比 | 范围与等级仍属示意，和夜光着色互斥 |
| 机位详情 → 地表与目标坐标来源 | 31 处地表对照，19 处目标参考及其来源 | 展开东灵山核对峰顶，展开箭扣长城核对待核实提示 |

二维模式不加载卫星影像。三维切回二维时隐藏单日图，返回三维恢复此前的选择。单日影像损坏时沿用年度底图，取消勾选再打开可重试。

## 机位分布

2026-12-25 将公开机位与北京、天津及[河北 11 市的示意边界](https://geo.datav.aliyun.com/areas_v3/bound/130000_full.json)叠加。地图标注的 13 座城市各有至少一个机位。按档案统计为北京 10、天津 4、河北 17。原机位 #2 和 #20 有跨界疑点，保留原坐标，复核覆盖时不依赖这两个点。

按城市可逐一点选北京 #6、天津 #17、石家庄 #22、唐山 #30、秦皇岛 #13、邯郸 #24、邢台 #23、保定 #16、张家口 #9、承德 #10、沧州 #26、廊坊 #31、衡水 #25。

| 新增机位 | WGS84 经度、纬度 | 来源与取景参考 |
| --- | --- | --- |
| [唐山南湖·丹凤朝阳广场 #30](http://127.0.0.1:5173/?spot=30&mode=2d) | 118.1516075, 39.6017022 | [北侧步道节点](https://www.openstreetmap.org/node/8443062223) · [河北省文化和旅游厅](https://whly.hebei.gov.cn/c/2025-07-14/581553.html) |
| [廊坊隆福寺广场 #31](http://127.0.0.1:5173/?spot=31&mode=2d) | 116.634261, 39.5340509 | [步行区边缘节点](https://www.openstreetmap.org/node/11246127218) · [北京旅游网](https://www.visitbeijing.com.cn/article/4N9tBNln2co?device=amp) |

坐标来自 © [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)（ODbL，使用项目已有的 [Geofabrik 河北提取数据](https://download.geofabrik.de/asia/china/hebei.html)）。档案海拔按 Mapzen 地形估高取整，暗夜等级为示意。两处均未现场核实通行、拍摄许可与视线，未绑定目标。南湖与隆福寺的[航拍作品](panorama-index.md)计入在线全景覆盖，不计入本地全景或参考照统计。未将航拍位置用作地面机位坐标。

## 影像

- [NASA EOSDIS GIBS](https://nasa-gibs.github.io/gibs-api-docs/) 的 [NOAA-21 VIIRS 真彩色](https://worldview.earthdata.nasa.gov/?v=113.4,36,120,42.7&t=2026-12-23)。核查时 12 月 24 日京津冀中心测试瓦片为空黑，采用 23 日。按 [WMTS](https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/1.0.0/WMTSCapabilities.xml) 的 GoogleMapsCompatible_Level9 读取 85 张 JPEG，在 EPSG:3857 中拼接并按研究区外轮廓裁剪，保存为无损 WebP。区内 3,918,676 个像元均通过空黑筛查。最大颜色分量 ≤ 8 视为空黑，此检查无法判断云量。来源、外框、逐块摘要在 [daily.json](../frontend/src/preview/daily.json)。
- [EOxCloudless](https://cloudless.eox.at/) by [EOX IT Services GmbH](https://maps.eox.at/) (Contains modified Copernicus Sentinel data 2025)。从 [WMTS 目录](https://tiles.maps.eox.at/wmts/1.0.0/WMTSCapabilities.xml) 选用 2025 年度产品替换 2020 底图。全域 z8 共 42 张，31 个机位附近 z12 去重后 69 张，见[清单](../frontend/public/terrain/eox-2025.json)。按[提供方条款](https://cloudless.eox.at/pricing)及 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 用于非商业教学，保留署名和相同方式共享要求。

## 夜光与分区

[World Bank Light Every Night](https://registry.opendata.aws/wb-light-every-night/) / NOAA NCEI / University of Michigan。按[源数据质量标记](https://worldbank.github.io/OpenNightLights/wb-light-every-night-readme.html)筛选。归档的 [NPP 年月目录](https://globalnightlight.s3.amazonaws.com/?list-type=2&delimiter=/&prefix=npp_202) 核查到 2025 年 12 月。仅比较同源可用观测，不将其他产品的不同合成算法混入排序。授权描述及原站链接原样记录在[元数据](../data/nightlights/viirs-202512.json)。

从 543 个候选轨道片段中读取区域所需块，按北京时间 00:00–03:59 的轨道起始时刻分夜。筛选晴空、无月光等条件，重叠轨道先求每夜均值，再按像元取有效夜中位数。1–4 日缺轨道清单，5–31 日中 18 夜有合格像元。无观测处留空，未用旧月份填补。有效覆盖低于旧版 10 月，跨季节差异还可能受积雪及临时照明影响。

- 研究区 1,311,269 个像元，1,278,565 个至少有 1 夜（97.51%），1,218,708 个至少有 3 夜。31 处内置机位中 30 处满足 3 夜门槛。阿那亚礼堂仅 1 夜，排除出排名。
- 统计各示意区半径内、研究区内的像元，以像元中心到圆心的 WGS84 椭球距离判定。分母包含缺测像元，分子仅计至少 3 夜且有读数的像元。中位数按分子对应的像元计算，单位 nW cm⁻² sr⁻¹。显示多边形是圆形的近似。
- [分夜记录](../data/nightlights/viirs-202512-sources.json) · [机位和区域核验](../data/nightlights/viirs-202512-checks.json) · [分区读数](../data/nightlights/viirs-202512-zones.json)

## 坐标与高程

[目标参考表](../data/target-references.json)保留逐条来源和点位含义。10 处取自 [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)，对应地点数据按 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供，含节点及部分建筑、园区外接框中心。另 9 处使用 [Wikidata](https://www.wikidata.org/wiki/Wikidata:Licensing) 的 P625 坐标（CC0），保留版本和原始精度。代表点可能对应建筑群、山体，不能当作具体楼顶或峰顶。

共有 31 个拍摄站位，保留 26 个原目标及既有外键。`data/peaks.json` 中的演示坐标不能作为实测值。接口将未核实目标的经纬度和高程置空，并标明“待核实”。19 个有公开来源的参考点单列于 `properties.target_peak.reference`，与正式坐标隔离。箭扣长城敌楼、白河峡谷山脊、金山岭敌楼、鹰角亭、黄崖关敌楼、补天谷山脊、敌楼窗洞没有足够依据，均不提供参考点。另有 5 个站位未关联目标。双重核实通过后以正式记录为准。

- 狼牙山的 734 米是山体代表点处的地表取样，不能覆盖主峰档案的 1105 米。天津之眼的地表取样为 0 米，不能表示轮顶高度。
- 东灵山、海陀山的参考点落在本项目河北示意边界内，与原目标档案地区存在差异。示意边界不能裁定行政归属，保留原档案待核查。
- 地表取样、目标与分区资料仅供展示。缺失或校验失败时撤下相关参考，不用于自动方向线、通视、地形剖面和日照计算。

[Copernicus DEM GLO-30](https://registry.opendata.aws/copernicus-dem/) 取自 AWS 2021 发布版，访问日期 2026-12-24，另于 12 月 25 日补取唐山和廊坊。按 WGS84 网格节点就近取样，垂直基准 EGM2008。[取样记录](../data/surface.json)包含 31 个站位与 19 个目标的分块、行列及摘要。约 30 米地表可能含建筑或树木。Mapzen 地形、地平线、地面剖面和日照估算沿用原算法，补充两处近景。未据此改写档案海拔或建筑高度。

Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.

另比对 DataV GeoAtlas [北京](https://geo.datav.aliyun.com/areas_v3/bound/110000.json)、[天津](https://geo.datav.aliyun.com/areas_v3/bound/120000.json)、[河北](https://geo.datav.aliyun.com/areas_v3/bound/130000.json) 同源省级示意边界。北京和河北坐标序列一致，天津环顺序有差异但拓扑相等，保留现有裁剪及判区数据。天气沿用按需获取的 [Open-Meteo](https://open-meteo.com/en/docs) 小时预报。实拍、全景、交通与 Bortle 经验值没有新增实测依据。

## 复算

在独立预处理环境安装 Python 3.13、numpy、Pillow、httpx、rasterio、tifffile、imagecodecs、pyproj。常规运行无需额外安装。以下命令假定已有源数据缓存，首次取数去掉 `--offline`。只使用公开区域和预置坐标。

```powershell
python scripts/prepare-daily-imagery.py 2026-12-23 --satellite 21 --offline
python scripts/prepare-map-imagery.py --offline
python scripts/prepare-surface.py --offline
python scripts/prepare-nightlights.py --offline --workers 2
```

夜光先写入 `.tools/nightlights/`。核对 GeoTIFF、PNG、二进制和 JSON 摘要后，将运行用的 PNG 放在 `frontend/public/nightlights/`，其余 JSON 和压缩栅格放在 `data/nightlights/`，同步后端清单摘要。再执行 `python scripts/prepare-zone-light.py`。替换地表、目标或分区资料时需核对坐标、来源与单位，并同步 `backend/app/gis_reference.py` 中按 LF 换行计算的三项 SHA-256。更换卫星日期时同步核对新影像覆盖、清单、说明和浏览器断言。
