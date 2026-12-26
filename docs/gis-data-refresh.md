# 逐影北京 · 地图数据说明与复核方法

V54 以北京市为研究区。2026-12-25 核对的[公开机位目录](../data/spots.json)包含 30 个点，覆盖 16 个区。9 个旧机位保留编号和坐标，新增 21 个参考位置。停用编号不再分配给其他景点，以免旧计划指错地点。早期地图资料来自组员提交 `464bbbf`。

运行项目根目录的 `start.bat`，核对[本机健康检查](http://127.0.0.1:5173/api/health)与[接口主版本](../api-version.json)。下列统计只计算内置机位，不含个人导入资料。

## 现场演示

| 入口 | 可核对的内容 | 讲解要点 |
| --- | --- | --- |
| 机位筛选 → 行政区 | 北京全市 30 处，门头沟区 2 处，延庆区 3 处 | 按档案所属区筛选，区界只作示意 |
| 机位详情 → 地表与目标坐标来源 | 30 处地表对照、5 个目标参考点 | 百花山有参考点，箭扣长城的目标位置待核实 |
| 实景地图 | 本地全景 7 个，在线全景 6 个，参考照片 8 张 | [实景索引](panorama-index.md)区分本机位、独立街景和景区参考 |
| 三维地形 → 地图图层 → 单日真彩色 | NOAA-21 VIIRS，2026-12-23 | 能看到采集当天的云霾，拖动时间轴不会更换影像日期 |
| 三维地形 → 地图图层 → 仅用 2025 底图 | 2025 年度无云合成，与单日图互斥 | 两项都关闭时，近景可叠加不同时期的 Esri World Imagery |
| 地图图层 → 卫星夜光 | 2025 年 12 月 5–31 日有效夜中位数 | 不同位置的有效观测夜数会有差异 |
| 地图图层 → 光污染示意 → 分区夜光 | 3 个示意区的辐亮度中位数和可用像元占比 | 分区与等级属于示意，和夜光着色互斥 |

## 机位分布

使用 DataV GeoAtlas 的[北京市界](https://geo.datav.aliyun.com/areas_v3/bound/110000.json)和[区级示意边界](https://geo.datav.aliyun.com/areas_v3/bound/110000_full.json)进行点与多边形的包含判断。下表带链接的机位为新增参考位置，可直接查看对应地物。来源为 © [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，数据按 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。

|行政区|机位数|名称与编号|
|---|---:|---|
|门头沟区|2|东灵山 #1、百花山 #3|
|怀柔区|2|箭扣长城 #4、慕田峪长城敌楼 #29|
|延庆区|3|白河峡谷 #5、[八达岭长城北八楼观景点 #51](https://www.openstreetmap.org/node/666789413)、[龙庆峡 #52](https://www.openstreetmap.org/node/4921697221)|
|西城区|2|景山公园万春亭 #6、[北海公园五龙亭 #33](https://www.openstreetmap.org/node/6896751343)|
|朝阳区|2|国贸 CBD 观景位 #7、[北京奥林匹克公园 #34](https://www.openstreetmap.org/node/4807307421)|
|海淀区|2|颐和园谐趣园 #27、[圆明园大水法遗址 #35](https://www.openstreetmap.org/node/269720154)|
|东城区|2|正阳门广场 #28、[北京古观象台 #32](https://www.openstreetmap.org/node/269693885)|
|丰台区|2|[卢沟桥观景点 #36](https://www.openstreetmap.org/node/296346558)、[北京园博园 #37](https://www.openstreetmap.org/node/2748931963)|
|石景山区|2|[法海寺 #38](https://www.openstreetmap.org/node/271822412)、[首钢厂东门新址广场 #39](https://www.openstreetmap.org/way/997857698)|
|房山区|2|[云居寺北塔 #40](https://www.openstreetmap.org/node/4893017731)、[周口店坡峰岭 #41](https://www.openstreetmap.org/node/5181259641)|
|通州区|1|[大运河森林公园·运河清风 #42](https://www.openstreetmap.org/node/4418394148)|
|顺义区|2|[顺义潮白河森林公园 #43](https://www.openstreetmap.org/node/9705293957)、[汉石桥湿地公园 #44](https://www.openstreetmap.org/way/700757536)|
|昌平区|2|[明十三陵神道石像生 #45](https://www.openstreetmap.org/node/6344409523)、[盘龙松风景区 #46](https://www.openstreetmap.org/node/5956129100)|
|大兴区|2|[南海子公园 #47](https://www.openstreetmap.org/way/312174169)、[大兴近水台 #48](https://www.openstreetmap.org/node/8232916328)|
|密云区|1|[密云黑龙潭 #49](https://www.openstreetmap.org/node/694291031)|
|平谷区|1|[平谷石林峡 #50](https://www.openstreetmap.org/node/1707103890)|

[新增点来源表](../data/spot-sources.json)保留 WGS84 经纬度、原名称和来源链接。18 处使用兴趣点坐标，首钢厂东门新址广场、汉石桥湿地公园、南海子公园使用范围参考中心。园区中心未必能站人。上述 21 个点均未现场核查拍摄站位、通行条件、许可或视线，未绑定目标、专属实景或摄影攻略。海拔按 Mapzen 地形估高取整，暗夜等级为教学示意。

## 影像

二维模式使用普通地图。三维可切换年度无云合成与单日真彩色。地图按[北京市界](../frontend/src/preview/regions.json)显示。原始影像包保留较大的采集范围，清单中的瓦片数量和像元数仅反映源包规模。

- [NASA EOSDIS GIBS](https://nasa-gibs.github.io/gibs-api-docs/) 的 [NOAA-21 VIIRS 真彩色](https://worldview.earthdata.nasa.gov/?v=115.35,39.4,117.6,41.1&t=2026-12-23)按 GoogleMapsCompatible_Level9 读取，使用 EPSG:3857 拼接，保存为无损 WebP。来源、外框与摘要见 [daily.json](../frontend/src/preview/daily.json)。
- [EOxCloudless](https://cloudless.eox.at/) by [EOX IT Services GmbH](https://maps.eox.at/) (Contains modified Copernicus Sentinel data 2025)。查看[瓦片清单](../frontend/public/terrain/eox-2025.json)。按[提供方条款](https://cloudless.eox.at/pricing)及 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 用于非商业教学，保留署名和相同方式共享要求。

## 夜光与分区

[World Bank Light Every Night](https://registry.opendata.aws/wb-light-every-night/) / NOAA NCEI / University of Michigan。按[质量标记](https://worldbank.github.io/OpenNightLights/wb-light-every-night-readme.html)筛选晴空、无月光等条件。原合成选取北京时间 00:00–03:59 开始的夜轨切片，同一夜轨道重叠部分先取均值，再按像元取有效夜中位数。12 月 1–4 日缺轨道清单，未补旧月份数据。

本版按北京市界裁剪已有月合成，保留每个原始像元的读数和夜数。[分夜记录](../data/nightlights/viirs-202512-sources.json)描述裁剪前的上游合成范围，北京的覆盖率以[裁剪后核验表](../data/nightlights/viirs-202512-checks.json)为准。

- 北京范围内有 99,956 个像元，其中 99,582 个至少有 1 夜有效观测，覆盖率 99.63%。98,485 个像元至少有 3 夜有效观测。
- 30 个机位均有 9 至 13 夜有效观测，达到 3 夜入榜门槛。白河峡谷、密云黑龙潭的读数在本批机位中最低。卫星记录的是向上辐亮度，无法直接换算为人眼看到的天空亮度或当晚星空能见度。
- 统计[三个示意区](../data/nightlights/viirs-202512-zones.json)时，以像元中心到圆心的 WGS84 椭球距离判定是否在圈内。分母包含缺测像元，分子仅计至少 3 夜且有读数的像元。表中中位数取自有效样本，单位 nW cm⁻² sr⁻¹。

|示意区|半径|可用像元 / 圈内像元|中位数|
|---|---:|---:|---:|
|北京市中心|23 km|10,087 / 10,087|33.662|
|顺义城郊|10 km|1,912 / 1,912|10.633|
|怀柔北部|8 km|1,237 / 1,237|0.330|

## 坐标与高程

[目标档案](../data/peaks.json)保留 9 处演示目标。在正式站位和目标核实前，接口将演示坐标与高程置空，标为待核实。[目标参考表](../data/target-references.json)有 5 处可溯源参考点，百花山与谐趣园取自 OpenStreetMap，故宫、中国尊与正阳门来自 [Wikidata P625](https://www.wikidata.org/wiki/Wikidata:Licensing)（CC0）。这些参考值单列于 `properties.target_peak.reference`，不参与自动方向线或通视计算。东灵山候选主峰落在项目简化市界外，仅在核查资料中说明，未作为北京目标参考点发布。

[Copernicus DEM GLO-30](https://registry.opendata.aws/copernicus-dem/) 取自 AWS 2021 发布版。按 WGS84 网格节点就近取样，垂直基准 EGM2008。[取样记录](../data/surface.json)包含 30 个站位与 5 个目标的分块、行列及摘要。约 30 米的地表栅格可能含建筑或树木，不用于推算建筑顶部高度。

Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.

[地平线](../data/horizons.json)采用 Mapzen 地形，以真北为 0°，每隔 0.5° 取一个方向，计算方圆 50 公里内的最大地形仰角。观察高度 1.65 米。27 处获得全部 720 个方向的读数，密云黑龙潭、平谷石林峡、龙庆峡分别有 509、715、702 个方向有效。缺测方向保留未知状态。东灵山、百花山、白河峡谷的旧档案与地图点估高相差至少 100 米，详情中提示核对站位。

## 离线复算

如需复算，在独立预处理环境中安装 Python 3.13、numpy、Pillow、httpx、rasterio、tifffile、imagecodecs、pyproj。常规演示可直接读取随附数据。复算依赖额外的源数据缓存。缓存缺失时 `--offline` 会报错。以下命令可能改写相应的产物，建议在工作副本中执行。

```powershell
python scripts/prepare-horizons.py --offline
python scripts/prepare-surface.py --offline
python scripts/prepare-zone-light.py
```

夜光与影像重新生成时，`prepare-nightlights.py`、`prepare-daily-imagery.py` 和 `prepare-map-imagery.py` 使用当前区域或机位清单。直接从原始数据重新生成与裁剪既有栅格的范围、清单摘要可能不同。夜光合成先写入 `.tools/nightlights/`。核对 GeoTIFF、PNG、二进制与 JSON 后，将运行用 PNG 放在 `frontend/public/nightlights/`，JSON 与压缩栅格放在 `data/nightlights/`，再复算分区统计。替换地表、目标、分区或夜光资料时，须核对来源、坐标、单位及对应的后端校验摘要。校验失败时系统停用相关数据，防止资料串位。
