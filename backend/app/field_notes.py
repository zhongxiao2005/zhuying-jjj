"""只读取人工复核后发布到工程的实景与攻略。运行时不访问回填表、外部链接或私有目录。"""

from collections import Counter
from datetime import date, datetime
from functools import lru_cache
from ipaddress import ip_address
import json
import logging
import math
from pathlib import Path
import re
import stat
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, HttpUrl, StringConstraints, model_validator

from .planning_time import BEIJING
from .profiles import MARGIN

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "data/field-notes.json"
PUBLIC = ROOT / "frontend/public"
LOG = logging.getLogger(__name__)

# V19 的 data/peaks.json 全部由站位固定偏移生成。须独立保留旧值，防止只改站位、
# 目标名称或编号后，原来的假坐标因偏移差已改变而被当作实测位置。
_DEMO_TARGETS = {
    (115.54, 40.005), (115.82, 40.605), (115.62, 39.865), (116.57, 40.495),
    (116.49, 40.645), (116.434, 39.95), (116.502, 39.934), (117.52, 40.615),
    (114.87, 40.005), (117.28, 40.705), (117.31, 42.425), (119.57, 39.855),
    (119.32, 39.725), (115.24, 39.125), (117.225, 39.179), (117.32, 40.125),
    (117.74, 39.025), (117.34, 40.275), (114.176556, 37.854428), (114.803833, 37.744833),
    (114.541961, 37.090831), (113.657222, 36.668333), (117.055889, 38.231056), (116.316, 40.0241),
    (116.437888, 39.925977), (116.61, 40.4579),
}


def _link(value: str) -> str:
    """只检查单个公开网址的写法，不解析 DNS，也不替用户打开链接。"""
    if not re.fullmatch(r"https?://[^/\\\s]+(?:/[^\\\s]*)?", value, re.I) or any(ord(c) < 32 for c in value):
        raise ValueError("来源须为单个 HTTP(S) 网址")
    parsed = HttpUrl(value)
    host = (parsed.host or "").strip("[]").rstrip(".")
    if parsed.username or parsed.password or parsed.port == 0 or "@" in value.split("/")[2]:
        raise ValueError("网址不能包含账号、密码或无效端口")
    try:
        ip = ip_address(host)
    except ValueError:
        if "." not in host or host.endswith((".local", ".localhost", ".internal", ".lan")):
            raise ValueError("不能使用本地地址") from None
    else:
        if not ip.is_global or ip.is_multicast:
            raise ValueError("不能使用非公开地址")
    return value


def _day(value: str) -> str:
    parsed = date.fromisoformat(value)
    if value != parsed.isoformat() or parsed > datetime.now(BEIJING).date():
        raise ValueError("日期应为不晚于今天的 YYYY-MM-DD")
    return value


_Text = Annotated[str, Field(min_length=1, max_length=4000)]
_URL = Annotated[_Text, AfterValidator(_link)]
_Date = Annotated[str, AfterValidator(_day)]


class _Record(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False, str_strip_whitespace=True)


class _Target(_Record):
    id: int = Field(gt=0)
    name: _Text
    lng: float = Field(ge=113, le=120)
    lat: float = Field(ge=36, le=43)
    station_source: _URL
    source: _URL
    checked: _Date

    def matches(self, spot):
        peak = spot.get("target_peak")
        return (isinstance(peak, dict) and type(peak.get("id")) is int
                and spot.get("target_peak_id", self.id) == self.id
                and (self.id, self.name, self.lng, self.lat)
                == (peak["id"], peak.get("name"), peak.get("lng"), peak.get("lat")))


class _Source(_Record):
    label: _Text
    url: _URL


class _Guide(_Record):
    themes: _Text
    seasons: _Text
    light: _Text
    composition: _Text
    lens: _Text
    exposure: _Text
    difficulty: Literal["轻松", "中等", "硬核", "未知"]
    # 仅有景观取景资料时显式传 null，不能据此评定站位通行条件。
    access: _Text | None
    precautions: _Text
    source: _URL
    source_label: _Text | None = None
    additional_sources: list[_Source] = Field(default_factory=list, max_length=12)
    checked: _Date
    note: _Text | None = None

    @model_validator(mode="after")
    def distinct_sources(self):
        if self.access is None and self.difficulty != "未知":
            raise ValueError("没有通行资料时不能给出抵达难度")
        links = [self.source, *(s.url for s in self.additional_sources)]
        if len(set(links)) != len(links):
            raise ValueError("同一篇攻略的来源不能重复")
        return self


class _Media(_Record):
    id: _Text
    author: _Text
    license: _Text
    licenseUrl: _URL
    date: _Date | None = None


class _Photo(_Media):
    src: _Text
    title: _Text
    scope: _Text
    relation: Literal["同站位", "同景区", "周边参考", "位置未知"]
    url: _URL
    settings: _Text | None = None
    scene: _Text | None = None
    group: _Text | None = None
    distance_km: float | None = Field(default=None, ge=0)


class _Panorama(_Media):
    url: _Text
    source: _URL
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    relation: Literal["同站位"]
    u: float = Field(ge=0, le=1)
    pitch: float = Field(ge=-90, le=90)
    heading: None = None


# 与前端使用相同的作品页范围。只接受已核对的平台、路径和场景参数。
_PANORAMA_PAGE = (
    r"^https://(?:"
    r"www\.720yun\.com/(?:vr|t)/[a-zA-Z0-9]+(?:\?scene_id=[0-9]+)?"
    r"|www\.skypixel\.com/photo360s/[a-z0-9]+(?:-[a-z0-9]+)*"
    r"|f683ew1y5\.wasee\.com/wt/f683ew1y5"
    r"|9kvr\.cn/tour/index\?id=[0-9a-f]{15}"
    r"|www\.qkk\.cn/vr/101/[0-9]+/(?:\?startscene=scene[0-9]+)?"
    r")$"
)


class _OnlinePanorama(_Record):
    """第三方作品仅作景区参考，保留原站地址，不登记为同站位全景。"""
    title: _Text
    url: Annotated[str, StringConstraints(strip_whitespace=False, max_length=4000, pattern=_PANORAMA_PAGE),
                   AfterValidator(_link)]
    author: _Text
    relation: Literal["同景区", "周边参考", "位置未知"]
    checked: _Date
    note: _Text


class _TerrainWarning(_Record):
    """仅保存已筛出的遮挡风险。没有候选坐标，不能直接参与地图和日月计算。"""
    candidate_name: _Text
    distance_m: float = Field(gt=0)
    azimuth_deg: float = Field(ge=0, lt=360)
    min_clearance_m: float = Field(lt=-MARGIN)
    obstruction_distance_m: float = Field(gt=0)

    @model_validator(mode="after")
    def validate_obstruction(self):
        if self.obstruction_distance_m >= self.distance_m:
            raise ValueError("最小净空点必须在观察点和目标之间")
        return self


class _SiteReview(_Record):
    status: Literal["待核实", "有冲突"]
    station_note: _Text
    target_note: _Text
    access_note: _Text
    checked: _Date
    sources: list[_Source] = Field(min_length=1, max_length=12)
    terrain: _TerrainWarning | None = None


class _Notes(_Record):
    spot_id: int = Field(gt=0, lt=1000)
    lng: float = Field(ge=113, le=120)
    lat: float = Field(ge=36, le=43)
    reviewed_on: _Date
    target: _Target | None = None
    guide: _Guide | None = None
    photos: list[_Photo] = Field(default_factory=list, max_length=99)
    panorama: _Panorama | None = None
    online_panorama: _OnlinePanorama | None = None
    site_review: _SiteReview | None = None

    @model_validator(mode="after")
    def check_sources(self):
        if self.target:
            if self.target.checked > self.reviewed_on:
                raise ValueError("目标查证日期晚于复核日期")
            if (round(self.target.lng, 6), round(self.target.lat, 6)) in _DEMO_TARGETS:
                raise ValueError("不能沿用旧版演示目标坐标")
            # 与回填审核的两端距离及旧演示偏移判据保持一致。
            dx, dy = self.target.lng - self.lng, self.target.lat - self.lat
            if math.hypot(dx, dy) < 1e-6 or (abs(dx-.04) < 1e-7 and abs(dy-.025) < 1e-7):
                raise ValueError("站位与目标重合或仍在使用演示偏移")
        if self.guide and self.guide.checked > self.reviewed_on:
            raise ValueError("攻略查证日期晚于复核日期")
        if self.online_panorama and self.online_panorama.checked > self.reviewed_on:
            raise ValueError("在线全景查证日期晚于复核日期")
        if self.site_review and (self.site_review.checked > self.reviewed_on or self.target):
            raise ValueError("站位存疑时不能启用核实目标，查证日期须在复核日或之前")
        pano = self.panorama
        if not any((self.target, self.guide, self.photos, pano, self.online_panorama, self.site_review)):
            raise ValueError("没有已复核的内容")
        if pano:
            if self.spot_id in (27, 28, 29):
                raise ValueError("不能覆盖内置同站位全景")
            if pano.width != 2*pano.height or pano.width*pano.height > 72_000_000:
                raise ValueError("全景必须符合 2:1 比例和像素上限")
        if len({p.id for p in self.photos}) != len(self.photos):
            raise ValueError("同一机位照片编号重复")
        if any(p.relation == "同站位" and p.distance_km not in (None, 0) for p in self.photos):
            raise ValueError("同站位照片不应标注非零距离")
        for item in (*self.photos, pano):
            if item is None:
                continue
            if item.date and item.date > self.reviewed_on:
                raise ValueError("拍摄日期晚于复核日期")
            if any(v in ("未知", "待授权") for v in (item.author, item.license)):
                raise ValueError("缺少署名或授权")
            kind, folder, path = ("V", "panoramas", item.url) if item is pano else ("P", "photos", item.src)
            if not re.fullmatch(rf"{self.spot_id:02d}_{kind}(?!00)[0-9]{{2}}", item.id):
                raise ValueError("素材编号与机位或类型不符")
            if not re.fullmatch(rf"/{folder}/{item.id}\.(jpg|jpeg|png|webp)", path):
                raise ValueError("素材路径与编号不符")
        return self


def _recover_optional(raw, index):
    """运行时逐段校验。站位身份、日期和未知字段仍须通过整条校验。"""
    base = {key: raw.get(key) for key in ("spot_id", "lng", "lat", "reviewed_on")}
    clean = dict(raw)

    def valid(key, value):
        try:
            _Notes.model_validate({**base, key: value})
        except ValueError:
            LOG.warning("实景与攻略目录第 %d 项 %s 资料无效，已忽略", index, key)
            return False
        return True

    # 有站位疑点时即使复核信息本身不完整，也不启用目标。
    if raw.get("site_review") is not None:
        clean.pop("target", None)
    for key in ("target", "online_panorama", "guide", "site_review", "panorama"):
        if clean.get(key) is not None and not valid(key, clean[key]):
            # 剖面不合法不应吞掉通行提醒。缺失 terrain 与明确的 null（目标冲突）含义不同。
            if key == "site_review" and isinstance(clean[key], dict) and "terrain" in clean[key]:
                text_only = {k: v for k, v in clean[key].items() if k != "terrain"}
                if valid(key, text_only):
                    clean[key] = text_only
                    continue
            clean.pop(key)
    photos = raw.get("photos", [])
    if not isinstance(photos, list) or len(photos) > 99:
        clean.pop("photos", None)
    else:
        # 同一编号有多份资料时无法判定署名归属，两份均撤下。
        counts = Counter(p["id"].strip() for p in photos if isinstance(p, dict) and isinstance(p.get("id"), str))
        clean["photos"] = [p for p in photos if valid("photos", [p]) and counts[p["id"].strip()] == 1]
    return _Notes.model_validate(clean)


def index_notes(rows, *, strict=True):
    """开发验收时直接报错。运行时隔离坏条目，重复编号不以文件顺序决定取舍。"""
    if not isinstance(rows, list):
        raise ValueError("实景与攻略目录须为数组")
    entries, seen = {}, set()
    for i, raw in enumerate(rows, 1):
        try:
            sid = raw.get("spot_id") if isinstance(raw, dict) else None
            if type(sid) is int:
                if sid in seen:
                    entries.pop(sid, None)
                    raise ValueError("机位编号重复")
                seen.add(sid)
            try:
                entry = _Notes.model_validate(raw)
            except (ValueError, OverflowError):
                if strict or not isinstance(raw, dict):
                    raise
                entry = _recover_optional(raw, i)
            entries[entry.spot_id] = entry
        except (ValueError, OverflowError) as error:
            if strict:
                raise ValueError(f"实景与攻略目录第 {i} 项无效") from error
            LOG.warning("忽略实景与攻略目录第 %d 项，请检查编号和来源", i)
    return entries


# 快速覆写或保留时间戳的替换可能连文件大小也相同。按目录原文复用解析和校验结果。
@lru_cache(maxsize=2)
def _read(content: bytes):
    try:
        return index_notes(json.loads(content.decode("utf-8")), strict=False)
    except (OSError, ValueError, RecursionError):
        LOG.warning("实景与攻略目录读取失败，保留原有机位信息")
        return {}


def _exists(url):
    # 地址已按编号和扩展名验证。额外拒绝符号链接和 Windows 目录联接。
    folder, filename = url[1:].split("/")
    try:
        for path in (PUBLIC, PUBLIC / folder, PUBLIC / folder / filename):
            info = path.lstat()
            if (stat.S_ISLNK(info.st_mode)
                    or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                return False
        return stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 40 * 1024 * 1024
    except OSError:
        return False


def for_spot(spot: dict) -> dict | None:
    sid = spot.get("id")
    if type(sid) is not int or not 0 < sid < 1000 or spot.get("is_custom") or spot.get("temporary"):
        return None
    try:
        entry = _read(DATA.read_bytes()).get(sid)
    except OSError:
        return None
    if entry is None or (entry.lng, entry.lat) != (spot.get("lng"), spot.get("lat")):
        return None
    # 缓存只保存目录。附件移走后立即撤下入口，不影响同一机位的其他可用资料。
    data = entry.model_dump()
    if entry.site_review and "terrain" not in entry.site_review.model_fields_set:
        data["site_review"].pop("terrain", None)
    if not entry.target or not entry.target.matches(spot):
        data.pop("target")
    data["photos"] = [p for p in data["photos"] if _exists(p["src"])]
    if entry.panorama and not _exists(entry.panorama.url):
        data["panorama"] = None
    visible = ("target", "guide", "photos", "panorama", "online_panorama", "site_review")
    return data if any(data.get(k) for k in visible) else None
