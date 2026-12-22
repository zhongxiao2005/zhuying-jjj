# 逐影京津冀 · 空间分析工具箱

基于 V38 的独立 Vue 组件。使用仓库已有的 Vue、MapLibre GL、Lucide 和本机 API，未增加依赖。

## 运行与复现

在 Windows 仓库根目录运行 `start.bat`（Python 3.13、Node 24）。检查
[健康接口](http://127.0.0.1:5173/api/health) 返回 zhuying、ok、38.0.0、PostGIS。
用支持 WebGL 2 的 Chrome 或 Edge 打开 [调试页](http://127.0.0.1:5173/spatial-lab.html)。
默认首页构建不含该页。页面先展示示例，再用本机目录整体替换。连接失败可以重试。
全量基准只用 29 个内置点。自建机位也会参与页面筛选，核验时注意数量。

1. 选 #7 国贸，点 20 公里。按未舍入距离、ID 排序得到 #28、#6、#27。点击名称定位，结果仍标明本次中心。手输半径后点“检索周边”。地图选中心只消费下一次区内单击。
2. 选“矩形”，点两个对角或展开坐标录入，输入 `116.25,39.89;116.50,40.05`，点“替换草稿”，再点“完成”。命中 4 个。多边形同理，支持凹形、撤销和 Esc 取消。完成前保留上次结果。清除会同时删除草稿与已完成分析。
3. 测距输入 `116,39;116.01,39`。球面约 864.15 m，椭球 866.3 m，高差 −1.7 m。折线只对首末点取地面高程和椭球直达距离。测面会自动闭环。测量替换当前分析。
4. 对周边、圈选或全部可见结果打开“统计与导出”。地区、题材与 B1–B9 图按机位统计。点击 CSV 或 GeoJSON 下载，文件含坐标。离线外站标志在 CSV 留空，在 GeoJSON 为 null。

## 主图接入

```vue
<script setup>
import { ref } from 'vue'
import SpatialToolbox from './components/spatial/SpatialToolbox.vue'
// 由父页提供已 load 的浅引用 map、过滤后机位及已有选择和对比逻辑。
const analyzing = ref(false)
</script>
<template>
  <SpatialToolbox v-if="map" :map="map" :spots="visible" :selected-spot="selectedSpot"
    :compared-ids="comparedIds" :offline="offline"
    @select="select" @toggle-compare="toggleCompare" @busy="analyzing = $event" />
</template>
```

- `spots` 传过滤后的完整扁平对象，按数字 ID 去重，保留坐标、题材、档案海拔和审核素材。WGS84 经度在前。当前机位可为 null。示例目录设 offline 为 true。
- `select(spot)` 由父页定位并更新选中项。`toggle-compare(spot)` 由父页增删 ID，上限 3，满额允许移除，临时点禁入。参考同目录 SpatialLab.vue。
- `busy(boolean)` 为 true 时，父页暂停机位点击、探查和其他拾点。开启其他绘图工具前先退出本组件。保留拖动和缩放。无效草稿可继续修正，完成、取消、关闭或卸载时释放手势。
- 每张地图挂载一个实例。先建立 region-mask，再传入地图。spatial- 线面在遮罩前，点在遮罩后。销毁旧地图或整体换样式前先卸载组件，待清理监听、请求、图层和数据源后再 remove。替换实例时传新的已就绪对象。
- 组件只管理自己的分析、地图视野和绘制手势。主图三维、计划、时间轴和目标取景的接线与联调留给主页面。

## 答辩要点与限制

周边以 PostGIS 椭球结果为准。离线或任意中心用半径 6371000 m 的 Haversine 公式。缓冲圈每 5° 采样球面终点，视觉边缘和椭球筛选可能有细微差异。点在多边形内先查外接矩形，再查边界，最后用半开区间射线奇偶判定。边和顶点算命中，拒绝自交。适用京津冀局部范围，不处理跨日期变更线、多环和孔洞。

方位角真北为零、顺时针增加。球面面积用各边经差乘两端纬度正弦之和，累加后取绝对值再乘 R²/2。未使用三维夸张倍率。地面高程缺测时保留球面结果，档案海拔只参与统计。暗夜为示意。省界与本地影像为辅助定位，局部近景分辨率有限。

高亮、清单、统计、导出共享同一组可见结果。多题材可跨组，公开素材使用 publishedMedia 判定。文件只写约定字段，CSV 对文本公式前缀加单引号，GeoJSON 保留原始名称。

## 回归

在仓库根目录运行。live.js 单独依赖运行中的 V38 接口。

```powershell
node.exe --test frontend/tests/spatial/*.test.js
node.exe --test frontend/tests/*.test.js
node.exe frontend/tests/spatial/live.js
npm.cmd --prefix frontend run build
git diff --check
git diff --cached --check
```

本机工具箱测试 24 项、原顶层 196 项通过。16 组固定输入见 frontend/tests/spatial/cases.json。另核对了本机椭球和高程、公开素材数，以及北京矩形两种导出文件的 4 条记录。生产构建有既有大分块提示。
