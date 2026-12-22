"""京津冀机位的天文时刻和逐小时拍摄条件。时间统一用北京时间。"""

from datetime import UTC, date, datetime, timedelta
from math import cos, floor, tau

from astral import Observer, moon, sun

from .horizons import get_horizon, visibility_at
from .lunar import build_lunar, lunar_direction
from .planning_time import BEIJING

HOUR = timedelta(hours=1)
MINUTE = timedelta(minutes=1)
PHASE_NAMES = ("新月", "娥眉月", "上弦月", "盈凸月", "满月", "亏凸月", "下弦月", "残月")
SCORE_VERSION = "v6.0"
_OPTIONAL_INPUTS = ("precipitation", "precipitation_probability", "wind_gusts")
SCORE_EXPLANATION = (
    "评分是拍摄条件参考。基础分扣除降水和阵风影响，星空另扣可见月光影响，再乘光照系数并四舍五入。"
    "日景系数在太阳高度 −12° 至 −6° 间由 0% 升至 100%，星空系数在 −18° 至 −6° 间由 100% 降至 0%。"
    "月心经站心视差修正后高于地平线时按月面照明最多扣 10 分。小时降水量每毫米扣 12 分，降水概率每个百分点扣 0.12 分，"
    "两者取较高值，最多扣 30 分。阵风超过 30 km/h 的部分每 2 km/h 扣 1 分，最多扣 20 分。"
    "缺测项不参与扣分，实际条件可能更差。时段标记汇总覆盖小时的缺项。"
    "逐小时分按整点计算，推荐分按每小时与实际拍摄时段交集的中点计算。"
    "连续无月窗口要求每分钟太阳高度不超过 −18°、月心低于地平线，按覆盖分钟加权平均各小时无月星空分。"
)


def _moon_info(day: date) -> dict:
    phase = moon.phase(day)
    # 交接文档中的月面照明估算，0 代表新月，1 代表满月。
    cycle = phase / 28.53
    return {
        "phase": round(phase, 2),
        "illumination": round((1 - cos(tau * cycle)) / 2, 4),
        "phase_name": PHASE_NAMES[round(cycle * 8) % 8],
    }


def _percent(value: float) -> int:
    # 四舍五入，与前端的离线示例一致。
    return max(0, min(100, floor(value + 0.5 + 1e-9)))


def _scores(weather: dict, bortle: int, illumination: float) -> tuple[int, int]:
    """输入的能见度和风速分别用 km、km/h，云量用 0～100。"""
    clear = max(0, min(1, weather["visibility"] / 20))
    wind = weather["wind_speed"]
    calm = 1 if wind <= 15 else 0.5 if wind <= 25 else 0

    # 低云容易遮挡地景，中高云均值约 40% 时霞光潜力加分最高。
    low = (100 - weather["cloud_low"]) * 0.45
    mid_high = (weather["cloud_mid"] + weather["cloud_high"]) / 2
    glow = max(0, 15 - abs(mid_high - 40) * 0.75)
    day = low + glow + 15 * clear + 10 * calm + 15

    darkness = (10 - bortle) / 9 * 40
    sky = (100 - weather["cloud_cover"]) * 0.4
    night = darkness + sky + 6 * clear + 4 * calm + (1 - illumination) * 10
    return _percent(day), _percent(night)


def _adjusted_scores(weather: dict, bortle: int, solar: float, lunar: float,
                     illumination: float) -> tuple[int, int, dict]:
    """保留原有天气和暗夜评分。以下扣分与渐变是可解释的摄影经验规则。"""
    base_day, base_night = _scores(weather, bortle, 0)
    # 保留当天月面照明估算。仅月亮在地平线以上时才纳入原星空公式。
    moon_penalty = base_night - _scores(weather, bortle, illumination)[1] if lunar > 0 else 0
    day_light = _percent((solar + 12) * 100 / 6)
    night_dark = _percent((-6 - solar) * 100 / 12)

    # 零是有效预报。任一降水指标缺测时仍使用另一个，不补造气象读数。
    penalties = []
    if (amount := weather.get("precipitation")) is not None:
        penalties.append(amount * 12)
    if (probability := weather.get("precipitation_probability")) is not None:
        penalties.append(probability * 0.12)
    rain = _percent(min(30, max(penalties))) if penalties else 0
    gusts = weather.get("wind_gusts")
    gust = min(20, _percent((gusts - 30) / 2)) if gusts is not None else 0
    day = _percent((base_day - rain - gust) * day_light / 100)
    night = _percent((base_night - moon_penalty - rain - gust) * night_dark / 100)
    factors = {
        "base_day": base_day, "base_night": base_night,
        "day_light_pct": day_light, "night_dark_pct": night_dark,
        "moon_penalty": moon_penalty, "precipitation_penalty": rain, "gust_penalty": gust,
        "missing_inputs": [key for key in _OPTIONAL_INPUTS if weather.get(key) is None],
    }
    return day, night, factors


def _rating(score: int) -> str:
    if score >= 85:
        return "极佳"
    if score >= 70:
        return "良好"
    if score >= 50:
        return "一般"
    return "谨慎前往"


def _reason(row: dict, stars: bool, bortle: int) -> str:
    if stars and row["sun_elevation"] > -18:
        return "天空尚有日光，建议在天文暮光结束后拍摄星空。"
    if not stars and row["sun_elevation"] < -6:
        return "日光不足，拍日景可等待晨间蓝调或日出。"
    factors = row["score_factors"]
    if factors["precipitation_penalty"]:
        return f"本小时有降水风险，评分扣 {factors['precipitation_penalty']} 分。"
    if factors["gust_penalty"]:
        return f"阵风 {row['wind_gusts']:g} km/h，长曝光时相机可能抖动。"
    if stars:
        if row["cloud_cover"] > 40:
            return f"总云量 {row['cloud_cover']:g}%，云层可能遮挡星空。"
        if bortle >= 6:
            return f"暗夜等级 B{bortle}，建议避开城市灯光。"
        if row["moon_illumination"] >= 0.7 and row["moon_elevation"] > 0:
            return f"月面照明约 {row['moon_illumination']:.0%}，月光会影响暗星对比度。"
        return f"暗夜等级 B{bortle}，总云量 {row['cloud_cover']:g}%，可尝试拍摄星空。"
    if row["cloud_low"] > 35:
        return f"低云量 {row['cloud_low']:g}%，远处山脊可能被云层遮挡。"
    if row["wind_speed"] > 25:
        return f"风速 {row['wind_speed']:g} km/h，长曝光需注意稳定机身。"
    if row["visibility"] < 10:
        return f"能见度 {row['visibility']:g} km，建议以近景为主。"
    return f"低云量 {row['cloud_low']:g}%，能见度 {row['visibility']:g} km，可尝试远景。"


def _crossing(observer: Observer, noon: datetime, angle: float, rising: bool) -> datetime:
    """在北京时间当天内二分找太阳高度角。Astral 3.2 的 blue_hour 可能返回次日清晨。"""
    left, right = (noon - 12 * HOUR, noon) if rising else (noon, noon + 12 * HOUR)
    while (right - left).total_seconds() > 1:
        middle = left + (right - left) / 2
        if (sun.elevation(observer, middle) < angle) == rising:
            left = middle
        else:
            right = middle
    return right


def _golden(observer: Observer, noon: datetime, rising: bool) -> tuple[datetime, datetime]:
    """黄金时段取当地日出至太阳高度 6°、傍晚 6° 至日落。"""
    crossing = _crossing(observer, noon, 6, rising)
    if rising:
        return sun.sunrise(observer, noon.date(), BEIJING), crossing
    return crossing, sun.sunset(observer, noon.date(), BEIJING)


def _day_info(observer: Observer, day: date, themes: set[str]) -> tuple[dict, dict]:
    """返回当天时刻和符合题材的时间段。日出落考虑海拔，未计入周围山脊遮挡。"""
    # 蓝调和黄金时刻的角度相对水平面计算。
    midnight = datetime.combine(day, datetime.min.time(), BEIJING)
    noon = midnight + 12 * HOUR
    golden_am = _golden(observer, noon, True)
    golden_pm = _golden(observer, noon, False)
    sunrise, sunset = golden_am[0], golden_pm[1]
    blue_am = _crossing(observer, noon, -6, True), _crossing(observer, noon, -4, True)
    blue_pm = _crossing(observer, noon, -4, False), _crossing(observer, noon, -6, False)

    def clock(period):
        return [value.strftime("%H:%M") for value in period]

    solar = {
        "sunrise": sunrise.isoformat(timespec="seconds"),
        "sunset": sunset.isoformat(timespec="seconds"),
        "sunrise_azimuth": round(sun.azimuth(observer, sunrise), 1),
        "sunset_azimuth": round(sun.azimuth(observer, sunset), 1),
        "golden_hour_morning": clock(golden_am),
        "golden_hour_evening": clock(golden_pm),
        "blue_hour_morning": clock(blue_am),
        "blue_hour_evening": clock(blue_pm),
    }

    periods = {}
    if "星空" in themes:
        periods["星空"] = [(midnight, _crossing(observer, noon, -18, True)),
                         (_crossing(observer, noon, -18, False), midnight + 24 * HOUR)]
    if "日出" in themes:
        periods["日出"] = [golden_am]
    if "日落" in themes:
        periods["日落"] = [golden_pm]
    if "蓝调" in themes:
        periods["蓝调"] = [blue_am, blue_pm]
    # 没有具体晨昏题材的城市、山水等机位，推荐白天时段。
    if "日景" in themes or (themes != {"星空"} and themes.isdisjoint({"日出", "日落", "蓝调"})):
        periods["日景"] = [(sunrise, sunset)]
    return {"date": day.isoformat(), "sun": solar, "moon": _moon_info(day)}, periods


def _first_minute(instant: datetime) -> datetime:
    minute = instant.replace(second=0, microsecond=0)
    return minute if minute == instant else minute + MINUTE


def _window_end(anchor):
    return min(anchor + 48 * HOUR, datetime(2100, 1, 1, tzinfo=BEIJING))


def _window_inputs(rows):
    """同分时段可合并跨小时，汇总整个时段的缺项，避免只看中点漏报。"""
    return [key for key in _OPTIONAL_INPUTS if any(row.get(key) is None for row in rows)]


def _best_windows(hours: list, periods: dict, anchor: datetime | None, observer: Observer,
                  bortle: int) -> tuple[dict | None, dict]:
    """逐题材裁切、评分。同分相邻时段合并，再优先取持续较久、较早的。"""
    # 例如 07:55 打开页面，不应推荐已经结束的 07:00–07:30。
    anchor = anchor or hours[0][0]
    limit = _window_end(anchor)

    def order(slot):
        left, right, score = slot
        return -score, left - right, left

    def selectable(slot):
        # 时间轴只能选到整分钟。窗口可能在整点后几秒已结束，只推荐能点到的片段。
        left, right, _ = slot
        return _first_minute(left) < right.replace(microsecond=0)

    best = {}
    for theme, intervals in periods.items():
        stars = theme == "星空"
        candidates = []
        for instant, row in hours:
            if instant >= limit:
                break
            for start, end in intervals:
                left, right = max(start, instant, anchor), min(end, instant + HOUR, limit)
                if left >= right:
                    continue
                # 例如日出 07:38，07:00 的太阳位置不能代表 07:38–08:00 的取景条件。
                middle = (left + (right - left) / 2).astimezone(UTC)
                solar = sun.elevation(observer, middle)
                lunar = lunar_direction(observer, middle)[1] if stars else 0
                day, night, _ = _adjusted_scores(row, bortle, solar, lunar, row["moon_illumination"])
                score = night if stars else day
                if candidates and candidates[-1][1:] == (left, score):
                    left = candidates.pop()[0]
                candidates.append((left, right, score))
        best[theme] = min(filter(selectable, candidates), key=order, default=None)

    def serialize(slot):
        if slot is None:
            return None
        left, right, score = slot
        # 左边界须向内取整。16:22:00.117 若截成 16:22:00，滑轨会多选一分钟。
        if left.microsecond:
            left = left.replace(microsecond=0) + timedelta(seconds=1)
        right = right.replace(microsecond=0)
        covered = [row for instant, row in hours if instant < right and instant + HOUR > left]
        return {"start": left.isoformat(timespec="seconds"), "end": right.isoformat(timespec="seconds"),
                "score": score, "missing_inputs": _window_inputs(covered)}

    default = best["星空"] if "星空" in best else min(filter(None, best.values()), key=order, default=None)
    return serialize(default), {theme: serialize(slot) for theme, slot in best.items()}


def _track_angles(azimuth, elevation):
    # 与前端 solar_track 相同的千分之一度量化。山脊临界点若用未量化角度会出现状态分歧。
    return (round(azimuth * 1000) / 1000) % 360, round(elevation * 1000) / 1000


def _visible_intervals(observer, profile, period, anchor):
    """仅扫描黄金段内可点击的整分钟。地形缺测、遮挡或太阳已落均中断连续时段。"""
    left, right = period
    minute = _first_minute(max(left, anchor))
    # 与 _best_windows 的 ISO 秒精度和排他右端一致。只剩不足一秒时不虚构下一分钟。
    limit = min(right, _window_end(anchor)).replace(microsecond=0)
    intervals = []
    start = None
    while minute < limit:
        zenith, azimuth = sun.zenith_and_azimuth(observer, minute.astimezone(UTC))
        terrain = visibility_at(profile, *_track_angles(azimuth, 90 - zenith))
        if terrain and terrain["visible"] is True:
            if start is None:
                start = minute
        elif start is not None:
            intervals.append((start, minute))
            start = None
        minute += MINUTE
    if start is not None:
        intervals.append((start, limit))
    return intervals


def _trip_details(slot, observer, profile, *, night=False, visible=False):
    # 对齐前端 bestWindow，先向上取整起点，再向下取整中点。
    left = _first_minute(datetime.fromisoformat(slot["start"]))
    right = datetime.fromisoformat(slot["end"])
    middle = (left + (right - left) / 2).replace(second=0, microsecond=0)
    utc = middle.astimezone(UTC)
    zenith, azimuth = sun.zenith_and_azimuth(observer, utc)
    elevation = 90 - zenith
    if visible:
        slot["visible_minutes"] = (_first_minute(right) - left) // MINUTE
    terrain = visibility_at(profile, azimuth, elevation) if not night else None
    if terrain:
        track = _track_angles(azimuth, elevation)
        rendered = visibility_at(profile, *track)
        # 普通推荐保留既有的山脊角精度。临界处以跳转后时间轴实际判定为准。
        if visible or rendered["status"] != terrain["status"]:
            terrain = rendered
            azimuth, elevation = track
    moon_azimuth, moon_elevation = lunar_direction(observer, utc)
    slot.update(
        midpoint=middle.isoformat(),
        sun_azimuth=azimuth if visible else round(azimuth, 2),
        sun_elevation=elevation if visible else round(elevation, 2),
        moon_azimuth=round(moon_azimuth, 2) % 360,
        moon_elevation=round(moon_elevation, 2),
        moon_illumination=_moon_info(middle.date())["illumination"],
        terrain_status=terrain["status"] if terrain else (None if night else "unknown"),
        terrain_blocked=terrain["blocked"] if terrain else None,
        horizon_deg=terrain["horizon_deg"] if terrain else None,
    )


def _moonless_windows(hours, anchor, observer, bortle, period, dark_windows=None):
    """只比较当晚、天气连续覆盖的固定时长。天文事件含末分钟，推荐窗口不含右端。"""
    # 二分求出的暮光边界有亚秒误差，向外扩一分钟后由月球模块逐分钟判定。
    first = max(_first_minute(anchor), _first_minute(period[0]) - MINUTE)
    last = min(_window_end(anchor) - MINUTE, _first_minute(period[1]))
    best = {30: None, 60: None, 90: None}
    if dark_windows is None and first <= last:
        dark_windows = build_lunar(observer, first, last)["dark_windows"]
    # 无月黑夜的光照系数恒为 100%，月光扣分为 0，不能复用月亮尚未落下的整点评分。
    weather = {t: (row, _adjusted_scores(row, bortle, -18, 0, 0)[1])
               for t, row in hours if t <= last and t + HOUR > first}
    for window in dark_windows or []:
        left = max(first, datetime.fromisoformat(window["start"]))
        right = min(last, datetime.fromisoformat(window["end"])) + MINUTE
        for minutes in best:
            duration = minutes * MINUTE
            if right - left < duration:
                continue
            # 小时预报为分段常量，滑动总分仅在起止端越过整点时改变斜率。
            # 枚举区间两端和这些拐点即可覆盖最优值，不用逐分钟重算每段。
            starts = {left, right - duration}
            for hour in weather:
                starts.update((hour, hour - duration, hour + HOUR - duration))
            for start in starts:
                end = start + duration
                if start < left or end > right:
                    continue
                instant, total, rows = start, 0, []
                while instant < end:
                    hour = instant.replace(minute=0)
                    if hour not in weather:
                        break
                    row, score = weather[hour]
                    stop = min(hour + HOUR, end)
                    total += score * ((stop - instant) // MINUTE)
                    rows.append(row)
                    instant = stop
                if instant < end:
                    continue
                missing = _window_inputs(rows)
                order = (-total, len(missing), start)
                if best[minutes] is None or order < best[minutes][0]:
                    best[minutes] = order, {
                        "start": start.isoformat(), "end": end.isoformat(),
                        "moonless_minutes": minutes, "score": _percent(total / minutes),
                        "missing_inputs": missing, "max_cloud_cover": max(r["cloud_cover"] for r in rows),
                        "max_wind_speed": max(r["wind_speed"] for r in rows),
                    }
    result = {}
    for minutes, candidate in best.items():
        slot = candidate[1] if candidate else None
        if slot:
            _trip_details(slot, observer, None, night=True)
        result[str(minutes)] = slot
    return result


def _trip_windows(hours, anchor, observer, bortle, profile, dark_windows=None):
    """按时间轴起点的北京日期固定本次出行，不将错过的日落替换为次日日落。"""
    noon = anchor.astimezone(BEIJING).replace(hour=12, minute=0, second=0, microsecond=0)
    tomorrow = noon + timedelta(days=1)
    periods = {
        "日落": [_golden(observer, noon, False)],
        "日出": [_golden(observer, tomorrow, True)],
        "星空": [(_crossing(observer, noon, -18, False), _crossing(observer, tomorrow, -18, True))],
    }
    _, by_theme = _best_windows(hours, periods, anchor, observer, bortle)
    # 从整个黄金段取可见区间，再与逐小时天气求交评分。最优时段被挡时仍可能有次高分机会。
    visible_periods = {
        theme: _visible_intervals(observer, profile, periods[theme][0], anchor)
        for theme in ("日出", "日落") if profile and by_theme[theme]
    }
    _, visible = _best_windows(hours, visible_periods, anchor, observer, bortle)
    for theme, slot in by_theme.items():
        if not slot:
            continue
        _trip_details(slot, observer, profile, night=theme == "星空")
        if theme == "星空":
            slot["moonless_windows"] = _moonless_windows(
                hours, anchor, observer, bortle, periods[theme][0], dark_windows)
        else:
            candidate = visible.get(theme)
            if candidate:
                _trip_details(candidate, observer, profile, visible=True)
            slot["visible_window"] = candidate
    return {"sunset": by_theme["日落"], "sunrise": by_theme["日出"], "night": by_theme["星空"]}


def _observer(spot, profile):
    # 内置机位的档案海拔可能是目标山峰高度，统一采用地形处视高。自建机位保留自填海拔。
    terrain = profile if spot.get("is_custom") is False else None
    height = terrain["dem_elevation"] + terrain["eye_height_m"] if terrain else spot["elevation"]
    return Observer(spot["lat"], spot["lng"], height)


def _hour_scores(observer, utc, weather, bortle, illumination):
    """榜单与详情复用同一套整点评分和精度。Astral 月球位置需要传入 UTC。"""
    solar = round(sun.elevation(observer, utc), 2)
    moon_azimuth, lunar = lunar_direction(observer, utc)
    day, night, factors = _adjusted_scores(weather, bortle, solar, lunar, illumination)
    return {
        "sun_elevation": solar, "moon_azimuth": round(moon_azimuth, 2) % 360,
        "moon_elevation": round(lunar, 2), "moon_illumination": illumination,
        "score_day": day, "score_night": night, "score_factors": factors,
    }


def ranking_summary(spot: dict, hourly: list[dict], anchor: datetime) -> dict:
    """每个公开机位只扫一次 49 个整点，另算当晚无月段，不生成整份详情。"""
    profile = get_horizon(spot)
    observer = _observer(spot, profile)
    bortle = spot["bortle_level"]
    illuminations, hours = {}, []
    for weather in hourly[:49]:
        instant = datetime.fromisoformat(weather["time"]).astimezone(BEIJING)
        day = instant.date()
        if day not in illuminations:
            illuminations[day] = _moon_info(day)["illumination"]
        scores = _hour_scores(observer, instant.astimezone(UTC), weather, bortle, illuminations[day])
        hours.append((instant, {**weather, **scores}))
    return {
        "day": [row["score_day"] for _, row in hours],
        "night": [row["score_night"] for _, row in hours],
        "missing_inputs": [row["score_factors"]["missing_inputs"] for _, row in hours],
        "windows": _trip_windows(hours, anchor, observer, bortle, profile),
    }


def build_window(spot: dict, hourly: list[dict], anchor: datetime | None = None, *,
                 profile: dict | None = None, include_trip: bool = False, dark_windows: list | None = None) -> dict:
    """为已按时间排序的小时预报附加天文信息。顶层评分对应首小时，推荐仅看前 48 小时。"""
    if not hourly:
        raise ValueError("至少需要一条小时预报")
    if profile is None and spot.get("is_custom") is False:
        profile = get_horizon(spot)
    observer = _observer(spot, profile)
    themes = set(spot["themes"])
    stars = "星空" in themes
    bortle = spot["bortle_level"]
    days, periods, hours = {}, {}, []
    for weather in hourly:
        instant = datetime.fromisoformat(weather["time"]).astimezone(BEIJING)
        day = instant.date()
        if day not in days:
            days[day], intervals = _day_info(observer, day, themes)
            for theme, slots in intervals.items():
                periods.setdefault(theme, []).extend(slots)
        illumination = days[day]["moon"]["illumination"]
        utc = instant.astimezone(UTC)
        scores = _hour_scores(observer, utc, weather, bortle, illumination)
        score = scores["score_night"] if stars else scores["score_day"]
        row = {
            **weather, **scores,
            "time": instant.isoformat(),
            "sun_azimuth": round(sun.azimuth(observer, utc), 2),
            "score": score,
            "rating": _rating(score),
        }
        row["day_reason"] = _reason(row, False, bortle)
        row["night_reason"] = _reason(row, True, bortle)
        row["day_rating"] = _rating(row["score_day"])
        row["night_rating"] = _rating(row["score_night"])
        row["reason"] = row["night_reason"] if stars else row["day_reason"]
        hours.append((instant, row))

    first, current = hours[0]
    best, by_theme = _best_windows(hours, periods, anchor, observer, bortle)
    return {
        "spot_id": spot["id"],
        "timezone": BEIJING.tzname(None),
        "observer_elevation": observer.elevation,
        "observer_basis": "terrain" if profile and spot.get("is_custom") is False else "spot",
        **days[first.date()],
        "days": list(days.values()),
        **{key: current[key] for key in ("score", "score_day", "score_night", "rating", "reason", "score_factors")},
        "score_version": SCORE_VERSION,
        "score_explanation": SCORE_EXPLANATION,
        "best_window": best,
        "best_windows": by_theme,
        "trip_windows": _trip_windows(hours, anchor or first, observer, bortle, profile, dark_windows)
                        if include_trip else {"sunset": None, "sunrise": None, "night": None},
        "hourly": [row for _, row in hours],
    }
