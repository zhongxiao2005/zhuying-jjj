"""国家卫星气象中心 GEOS_IRX 小时红外拼图，时间使用 UTC 毫秒。

接口说明 https://www.nsmc.org.cn/nsmc/cn/image/wms.html
返回的 ir 是官方影像的透明度，只用于云影展示，不能参与云量或评分计算。
"""

import json
from datetime import UTC, datetime
from io import BytesIO

import httpx
from PIL import Image


_TIMES = ("https://data.nsmc.org.cn/nsmcapi/v1/nsmc/image/animation/datatime/mongodb"
          "?dataCode=GEO_MULT_GBAL_L2_GGM_IRX_GLL_YYYYMMDD_HHmm_4000M.PNG&hourRange=24")
_WMS = "https://data.nsmc.org.cn/NSMCAPI/v1/nsmc/image/wms/compose"
_HOUR = 3_600_000
# 这一区域在 108 或 128 像素时实测返回全透明 PNG。固定区域和尺寸，避免随视口请求。
_BBOX = (112, 35, 121, 44)
_SIZE = 96


def _fetch(url: str, limit: int) -> bytes:
    with httpx.stream("GET", url, timeout=8, headers={"Accept-Encoding": "identity"}) as response:
        response.raise_for_status()
        if response.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise ValueError("卫星服务响应编码异常")
        body = bytearray()
        for chunk in response.iter_raw():
            if len(body) + len(chunk) > limit:
                raise ValueError("卫星服务响应超出大小限制")
            body.extend(chunk)
        return bytes(body)


def satellite_plan(now_ms: int) -> list[dict]:
    """只使用近 24 小时已发布的整点观测，保留缺帧，不根据当前时间补造时次。"""
    data = json.loads(_fetch(_TIMES, 64 * 1024))
    if not isinstance(data, dict) or data.get("returnCode") != 0 or not isinstance(data.get("ds"), list):
        raise ValueError("卫星观测目录不可用")
    times = set()
    for entry in data["ds"]:
        if not isinstance(entry, dict):
            continue
        date, clock = entry.get("dataDate"), entry.get("dataTime")
        if not (isinstance(date, str) and len(date) == 8 and isinstance(clock, str)
                and len(clock) == 6 and clock.endswith("0000")):
            continue
        try:
            utc = datetime.strptime(date + clock, "%Y%m%d%H%M%S").replace(tzinfo=UTC)
        except ValueError:
            continue
        stamp = int(utc.timestamp()) * 1000
        if now_ms - 24 * _HOUR < stamp <= now_ms:
            times.add(stamp)
    if not times:
        raise ValueError("近 24 小时没有可用卫星观测")
    return [{"t": stamp} for stamp in sorted(times)]


def _infrared(body: bytes) -> list[int]:
    # 实际响应头常写 image/jpeg，按 PNG 内容及像元校验，不能把透明占位图当晴天。
    try:
        with Image.open(BytesIO(body), formats=["PNG"]) as image:
            if image.size != (_SIZE, _SIZE) or image.mode != "RGBA" or image.is_animated:
                raise ValueError("卫星影像规格不符")
            image.verify()
        with Image.open(BytesIO(body), formats=["PNG"]) as image:
            alpha = image.getchannel("A")
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("卫星影像无法解码") from exc
    low, high = alpha.getextrema()
    if low == high:
        raise ValueError("卫星影像缺少有效云影变化")
    return list(alpha.tobytes())


def satellite_frame(item: dict) -> dict:
    """经纬度边界指四边像元中心，按从北到南、每行从西到东的顺序输出。"""
    stamp = item.get("t")
    if type(stamp) is not int or stamp <= 0 or stamp % _HOUR:
        raise ValueError("卫星观测时间无效")
    utc = datetime.fromtimestamp(stamp // 1000, UTC).strftime("%Y%m%d%H%M")
    bbox = ",".join(map(str, _BBOX))
    url = (f"{_WMS}?layers=GEOS_IRX&datetime={utc}&request=GetMap&bbox={bbox}"
           f"&width={_SIZE}&height={_SIZE}&version=1.1.0&format=png")
    ir = _infrared(_fetch(url, 256 * 1024))
    west, south, east, north = _BBOX
    dx, dy = (east - west) / (2 * _SIZE), (north - south) / (2 * _SIZE)
    return {"t": stamp, "width": _SIZE, "height": _SIZE,
            "bounds": [west + dx, south + dy, east - dx, north - dy], "ir": ir}
