from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date as Date, datetime, time, timedelta
from functools import lru_cache
from typing import Annotated, Literal

from astral import Observer, sun
from fastapi import APIRouter, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator

from .. import field_notes, horizons, nightlights, profiles, spatial, weather
from ..astro import build_window, ranking_summary
from ..lunar import build_lunar
from ..weather import BJ, HOUR

router = APIRouter(prefix="/api/spots", tags=["摄影机位"])
SpotId = Annotated[int, Path(ge=1, le=2147483647)]


class Observation(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, allow_inf_nan=False)

    lng: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)
    elevation: float = Field(default=0, ge=-500, le=9000)
    bortle_level: int = Field(default=5, ge=1, le=9)
    themes: list[Annotated[str, Field(min_length=1, max_length=20, pattern=r"^[^\x00]*$")]] = Field(
        default_factory=lambda: ["日出"], max_length=20)

    @field_validator("themes", mode="before")
    @classmethod
    def split_themes(cls, value):
        if isinstance(value, str):
            return [s for s in value.replace(",", "、").replace("，", "、").split("、") if s.strip()]
        return value


class NewSpot(Observation):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[^\x00]*$")
    region: str | None = Field(default=None, max_length=20, description="以坐标判区为准")
    difficulty: Literal["轻松", "中等", "硬核"] = "中等"
    description: str = Field(default="", max_length=2000, pattern=r"^[^\x00]*$")
    target_peak_id: int | None = Field(default=None, gt=0, le=2147483647)


class Preview(Observation):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(default=-1, ge=-2147483648, le=2147483647, description="仅关联当前页面，不用于查库")
    at: datetime | None = None
    online: StrictBool = Field(default=False, description="仅本次允许使用保留两位小数的经纬度查询 Open-Meteo")


def _bounds(raw):
    try:
        west, south, east, north = map(float, raw.split(","))
        if -180 <= west < east <= 180 and -90 <= south < north <= 90:
            return west, south, east, north
    except ValueError:
        pass
    raise HTTPException(422, "bbox 应为西经度、南纬度、东经度、北纬度，按顺序用英文逗号分隔")


@router.get("", summary="按行政区、题材、暗夜等级和视口筛选机位")
def spots(region: str | None = Query(None, max_length=20, pattern=r"^[^\x00]*$"),
          theme: str | None = Query(None, max_length=20, pattern=r"^[^\x00]*$"),
          max_bortle: int = Query(9, ge=1, le=9),
          bbox: str | None = Query(None, max_length=120, description="minLng,minLat,maxLng,maxLat")):
    return spatial.list_spots(region, theme, max_bortle, _bounds(bbox) if bbox is not None else None)


@router.post("", status_code=201, summary="新增京津冀机位，地区按坐标自动判定")
def create_spot(spot: NewSpot):
    return spatial.insert_spot(spot.model_dump())


def _check_date(day):
    if not 1901 <= day.year <= 2099:
        raise HTTPException(422, "请选择 1901 至 2099 年之间的日期")


def _beijing(at):
    instant = at or datetime.now(BJ)
    if instant.tzinfo is None:
        instant = instant.replace(tzinfo=BJ)
    try:
        instant = instant.astimezone(BJ).replace(second=0, microsecond=0)
    except OverflowError:
        raise HTTPException(422, "无效的北京时间") from None
    _check_date(instant)
    return instant


@router.get("/nightlights", summary="京津冀 VIIRS 夜光月合成数据来源、范围和图例")
def nightlight_metadata():
    return nightlights.metadata()


def _solar_track(lat, lng, height, first):
    """按分钟给出太阳方位和视高度，避免在山脊边缘用整点插值误判。仅缓存公开机位。"""
    obs = Observer(lat, lng, height)
    # 首小时从整点起算，覆盖最多 59 分钟的起点偏移。
    points = []
    for offset in range(49 * 60):
        zenith, azimuth = sun.zenith_and_azimuth(obs, first + timedelta(minutes=offset))
        points.extend((round(azimuth * 1000), round((90 - zenith) * 1000)))
    return {"start": first.isoformat(), "step_seconds": 60, "scale": 1000,
            "fields": ["azimuth", "elevation"], "points": points}


_public_track = lru_cache(maxsize=48)(_solar_track)


def _lunar_plan(lat, lng, first):
    # 与太阳轨迹共用整点起点，留足起点向后跟随的 59 分钟。月心计算不依赖站位海拔。
    last = min(first + 49 * HOUR - timedelta(minutes=1), datetime(2099, 12, 31, 23, 59, tzinfo=BJ))
    return build_lunar(Observer(lat, lng), first, last)


_public_lunar = lru_cache(maxsize=48)(_lunar_plan)


def _window(spot, anchor, result):
    hours, source, meta = result
    public = spot.get("is_custom") is False
    # 临时点的 ID 不作为公开机位凭证。私有查询只读本地地形，用户自填的站位高度保留。
    profile = horizons.get_horizon(spot) if public else horizons.local_horizon(spot)
    station = horizons.station(spot, profile)
    temporary = not public and spot["id"] <= 0
    if temporary and station["basis"] == "dem":
        spot = {**spot, "elevation": station["elevation_m"] + profiles.EYE}
    lunar = _public_lunar if public else _lunar_plan
    plan = lunar(spot["lat"], spot["lng"], anchor.replace(minute=0))
    window = build_window(spot, hours, anchor=anchor, profile=profile,
                          include_trip=source in ("cache", "open-meteo"), dark_windows=plan["dark_windows"])
    if temporary and station["basis"] == "dem":
        window["observer_basis"] = "terrain"
    window.update(plan)
    if profile:
        if not temporary and not public:
            profile.update(nominal_elevation=spot["elevation"],
                           delta_m=round(profile["dem_elevation"] - spot["elevation"], 1))
        window["terrain"] = profile
        track = _public_track if public else _solar_track
        window["solar_track"] = track(
            spot["lat"], spot["lng"], window["observer_elevation"], anchor.replace(minute=0).astimezone(UTC))
        for day in window["days"]:
            day["terrain"] = horizons.terrain_window(spot, Date.fromisoformat(day["date"]), profile)
    window["outlook"] = window["hourly"][48:]
    window["hourly"] = window["hourly"][:48]
    return {**window, "station": station, "source": source, "is_fallback": source in ("stale", "sample"),
            "weather_meta": meta, "start": anchor.isoformat(),
            "nightlight": nightlights.sample(spot["lng"], spot["lat"])}


@router.post("/preview", summary="预览任意京津冀取景点，不写入机位库")
def preview(point: Preview):
    """使用精确位置在本机计算天文时刻。仅在线查询时向天气服务提供约公里级位置。"""
    spot = point.model_dump(exclude={"at", "online"})
    spot["region"] = spatial.region_at(spot)
    anchor = _beijing(point.at)
    result = weather.point_forecast(spot, anchor.replace(minute=0), online=point.online)
    return {**_window(spot, anchor, result), "region": spot["region"]}


def _access(spot):
    """只用当前坐标的核查资料。站位存疑时，景区难度不能代表抵达拍摄点的难度。"""
    notes = field_notes.for_spot(spot) or {}
    scores = {"轻松": 90, "中等": 60, "硬核": 30}
    if notes.get("site_review"):
        difficulty, basis = "未知", "unknown"
    elif (guide := notes.get("guide")) and guide["access"] is not None:
        difficulty, basis = guide["difficulty"], "guide"
    elif spot.get("difficulty") in scores:
        difficulty = spot["difficulty"]
        basis = "custom" if spot.get("is_custom") else "archive"
    else:
        difficulty, basis = "未知", "unknown"
    return {"difficulty": difficulty, "basis": basis, "score": scores.get(difficulty)}


# 固定路径必须注册在 /{spot_id} 前面。
@router.get("/compare", summary="在同一个北京时间整点对比 2 至 3 个机位")
def compare(ids: str = Query(max_length=50, description="例如 1,2,3"), at: datetime | None = None,
            start: datetime | None = None):
    """start 与详情的 at 同为时间轴起点。at 选择其后 48 小时内的整点，省略时取起点。

    access 标明抵达难度、依据及分值。站位存疑或难度未知时，access.score 与 metrics[4]
    均为 null。分值仅反映难度，不能据此认定当日开放。
    missing_inputs 列出本小时未参与评分的降水和阵风字段，空列表表示这三项齐全。
    """
    parts = [i.strip() for i in ids.split(",")]
    if (len(parts) not in (2, 3) or not all(i.isdecimal() and 0 < int(i) <= 2147483647 for i in parts)
            or len(set(map(int, parts))) != len(parts)):
        raise HTTPException(422, "请选择 2 至 3 个不同的机位编号")
    anchor = _beijing(start or at)
    first = anchor.replace(minute=0)
    selected_hour = (_beijing(at) if at else anchor).replace(minute=0)
    index = (selected_hour - first) // HOUR
    if not 0 <= index <= 48:
        raise HTTPException(422, "对比时刻须在时间轴起点至其后 48 小时内")
    selected = [spatial.get_spot(int(sid)) for sid in parts]

    def metric(spot):
        # 先按详情相同的 61 小时检查覆盖，再只对所选整点计算天文和评分。
        # 自建机位单次授权的预报由前端复用，对比接口不能再发起坐标查询。
        if spot["is_custom"] is False:
            hours, source, meta = weather.forecast_details(spot, first)
        else:
            hours, source, meta = weather.point_forecast(spot, first, online=False)
        profile = horizons.get_horizon(spot) if spot["is_custom"] is False else None
        station = horizons.station(spot, profile)
        row = build_window(spot, [hours[index]], profile=profile)["hourly"][0]
        access = _access(spot)
        metrics = [(10 - spot["bortle_level"]) / 9 * 100, 100 - row["cloud_cover"],
                   max(0, min(100, station["elevation_m"] / 30)), row["score"]]
        return {"id": spot["id"], "name": spot["name"], "source": source, "station": station,
                "is_fallback": source in ("stale", "sample"), "fetched_at": meta["fetched_at"],
                "access": access, "metrics": [round(n, 1) for n in metrics] + [access["score"]],
                "missing_inputs": row["score_factors"]["missing_inputs"],
                "score_day": row["score_day"], "score_night": row["score_night"]}

    # 不把最多三个外部气象请求串行累加。map 按用户选择的顺序返回。
    with ThreadPoolExecutor(max_workers=len(selected)) as pool:
        items = list(pool.map(metric, selected))
    sources = {"forecast" if item["source"] in ("cache", "open-meteo") else item["source"] for item in items}
    return {"start": anchor.isoformat(), "time": selected_hour.isoformat(), "items": items,
            "mixed_sources": len(sources) > 1,
            "dimensions": ["暗夜纯净度", "晴朗度", "海拔", "出片指数", "抵达友好度"]}


@router.get("/ranking", summary="公开机位逐小时评分与当次出行的三个推荐时段")
def ranking(at: datetime | None = None):
    """按 at 的北京日期计算当日日落、次日日出黄金时段及当晚天文黑夜。

    日出、日落的 terrain_status 为原推荐窗口中点状态。visible_window 在整段黄金时段中
    逐分钟筛选地形未挡住太阳上缘的连续片段，重新评分择优。缺测或无可用片段时为 null。
    时段为左闭右开，visible_minutes 计入可选的整分钟数。地形判断不含云、楼宇与树木。
    missing_inputs 与整点评分按相同索引排列。窗口中的 missing_inputs 汇总覆盖小时的缺项。
    night.moonless_windows 按 30、60、90 分钟分别给出当晚连续无月黑夜的最高加权分时段。
    无满足时长的窗口时对应项为 null。max_cloud_cover 为百分比，max_wind_speed 单位 km/h。
    """
    anchor = _beijing(at)
    start = anchor.replace(minute=0)
    public = [f["properties"] for f in spatial.list_spots(None, None, 9, None)["features"]
              if f["properties"]["is_custom"] is False]
    reports = weather.ranking_forecasts(public, start)
    items = []
    for spot in public:
        if spot["id"] not in reports:
            continue
        hourly, fetched = reports[spot["id"]]
        # 一次返回时间轴可访问的 49 个整点，拖动时在前端排序，不重复请求。
        items.append({"id": spot["id"], "station": spot["station"], "fetched_at": fetched.isoformat(),
                      "expires_at": (fetched + HOUR).isoformat(),
                      **ranking_summary(spot, hourly, anchor)})
    result = {"start": start.isoformat(), "anchor": anchor.isoformat(), "items": items, "total": len(public)}
    if not items and (retry_at := weather.next_available(start)):
        result["retry_at"] = retry_at.isoformat()
    return result


@router.get("/{spot_id}", summary="机位详情与所在光污染示意区")
def detail(spot_id: SpotId):
    return spatial.feature(spatial.get_spot(spot_id, with_zones=True))


@router.get("/{spot_id}/nearby", summary="按地表距离查询周边机位")
def nearby(spot_id: SpotId, radius_km: float = Query(80, gt=0, le=1500)):
    return spatial.nearby(spot_id, radius_km)


@router.get("/{spot_id}/astro-window", summary="48 小时拍摄窗口、日月方位、分层云量与评分")
def astro_window(spot_id: SpotId, date: Date | None = None, at: datetime | None = None):
    """默认取当前北京时间。date 指定当天零时，at 指定时间轴起点，二者选一。

    dark_windows 只判断天文条件、包含末分钟。有效预报下，trip_windows.night.moonless_windows
    进一步按连续时长和逐小时天气择优，推荐窗口左闭右开，与排名接口相同。
    """
    if date and at:
        raise HTTPException(422, "date 和 at 只需传一个")
    if date:
        _check_date(date)
        start = datetime.combine(date, time.min, BJ)
    else:
        start = _beijing(at)
    spot = spatial.get_spot(spot_id)
    return _window(spot, start, weather.forecast_details(spot, start.replace(minute=0)))
