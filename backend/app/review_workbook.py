"""只读校验组员回传的四张表，保留原始行号。机位和素材的业务审核由调用方处理。"""

from datetime import date, datetime, time
from io import BytesIO
from math import isfinite
from pathlib import Path
from zipfile import ZipFile

from defusedxml.ElementTree import fromstring
from openpyxl import DEFUSEDXML, load_workbook
from openpyxl.utils import get_column_letter


_BASE = ("机位 ID", "机位名称", "批次")
HEADERS = {
    "A1站位": _BASE + (
        "地区", "原经度 (°)", "原纬度 (°)", "档案海拔 (米)", "地形估高 (米)", "站位结论",
        "站位描述", "来源坐标系", "原始坐标或出处标注", "建议经度 WGS84 (°)", "建议纬度 WGS84 (°)",
        "建议海拔 (米)", "来源链接或证据文件", "查证日期", "置信度", "证据说明或待查问题",
    ),
    "A2目标": _BASE + (
        "档案目标（待核）", "原经度 (°)", "原纬度 (°)", "目标结论", "建议目标名称", "来源坐标系",
        "原始坐标或出处标注", "建议经度 WGS84 (°)", "建议纬度 WGS84 (°)", "来源链接或证据文件",
        "查证日期", "与站位的关系或疑点",
    ),
    "B1素材": _BASE + (
        "素材编号", "类型", "站位关系", "使用状态", "作品原始链接或检索记录", "作者及平台", "许可名称及版本",
        "许可链接或证据路径", "文件相对路径", "拍摄日期", "北京时间或时段", "场景与天气", "原拍摄位置和坐标系",
        "距站位约 (千米)", "同景组号", "相机参数及依据", "查证日期", "缺口或备注",
    ),
    "B2攻略": _BASE + (
        "原题材", "整理状态", "建议题材", "季节与理由", "建议时段与光线", "站位、朝向和构图", "推荐焦段和画幅",
        "曝光建议与依据", "抵达难度", "路线和开放限制", "天气与现场注意事项", "来源链接或证据文件",
        "查证日期", "待核实事项",
    ),
}
_MAX_BYTES = 8 * 1024 * 1024
_MAX_ROW = 2000


class _Invalid(ValueError):
    """区分已定位的模板问题与底层 ZIP、XML 或 Excel 解析错误。"""


def _check_package(data):
    with ZipFile(data) as archive:
        parts = archive.infolist()
        if len(parts) > 256 or sum(p.file_size for p in parts) > 32 * 1024 * 1024:
            raise _Invalid("工作簿解压后超过 32 MB 或内部文件超过 256 项")
        names = {p.filename.casefold() for p in parts}
        if len(names) != len(parts) or any(p.flag_bits & 1 for p in parts):
            raise _Invalid("工作簿包含重名或加密的内部文件")
        manifest = fromstring(archive.read("[Content_Types].xml"), forbid_dtd=True)
        if any(n.endswith("vbaproject.bin") for n in names) or any(
            "macro" in node.get("ContentType", "").lower() for node in manifest
        ):
            raise _Invalid("工作簿含有宏，请另存为无宏的 .xlsx")
    data.seek(0)


def _value(cell, location):
    if cell.data_type == "f":
        raise _Invalid(f"{location} 含公式，请粘贴为值")
    if cell.data_type == "e":
        raise _Invalid(f"{location} 为 Excel 错误单元格")
    value = cell.value
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, float) and not isfinite(value):
        raise _Invalid(f"{location} 数值无效")
    if value is not None and not isinstance(value, (int, float)):
        raise _Invalid(f"{location} 单元格类型不支持")
    return value


def _read_sheet(sheet):
    name = sheet.title
    columns = {get_column_letter(i): title for i, title in enumerate(HEADERS[name], 2)}
    # 原始模板没有 dimension，某些编辑器还会写入过小的范围，直接按实际行读取。
    sheet.reset_dimensions()
    rows = []
    header_seen = False
    for number, row in enumerate(sheet.iter_rows(min_row=5), 5):
        if number > _MAX_ROW:
            raise _Invalid(f"{name} 第 {number} 行超过上限 {_MAX_ROW} 行")
        values = dict.fromkeys(columns)
        for i, cell in enumerate(row[1:], 2):
            column = get_column_letter(i)
            location = f"{name}!{column}{number}"
            value = _value(cell, location)
            if value is not None:
                if column not in columns:
                    raise _Invalid(f"{location} 超出模板列范围")
                if cell.row != number:
                    raise _Invalid(f"{location} 单元格行号与实际行不一致")
                values[column] = value
        if number == 5:
            for column, title in columns.items():
                if values[column] != title:
                    raise _Invalid(f"{name}!{column}5 表头应为「{title}」")
            header_seen = True
        elif any(v is not None for v in values.values()):
            rows.append((number, values))
    if not header_seen:
        raise _Invalid(f"{name}!B5 缺少表头")
    return rows


def read_workbook(path: Path) -> dict[str, list[tuple[int, dict[str, object]]]]:
    """读取工作簿快照。禁止加载外部链接，保留公式类型以便拒绝公式的缓存值。"""
    path = Path(path)
    if path.suffix.lower() != ".xlsx":
        raise ValueError(f"{path.name} 仅支持 .xlsx 工作簿")
    if not DEFUSEDXML:
        raise ValueError("工作簿读取需要启用 defusedxml")
    location = path.name
    try:
        with path.open("rb") as source:
            raw = source.read(_MAX_BYTES + 1)
        if len(raw) > _MAX_BYTES:
            raise _Invalid(f"{path.name} 文件大小超过 8 MB")
        data = BytesIO(raw)
        _check_package(data)
        book = load_workbook(data, read_only=True, data_only=False, keep_links=False, keep_vba=False)
        try:
            if len(book.sheetnames) != len(HEADERS) or set(book.sheetnames) != set(HEADERS):
                raise _Invalid(f"{path.name} 工作表名称不匹配，应仅含 {'、'.join(HEADERS)}")
            result = {}
            for name in HEADERS:
                location = name
                result[name] = _read_sheet(book[name])
            return result
        finally:
            book.close()
    except _Invalid:
        raise
    except Exception as error:
        raise ValueError(f"{location} 无法读取，请检查文件是否完整、工作表格式是否有效") from error
