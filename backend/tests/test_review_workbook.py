"""回填表解析只依赖现场构造的工作簿，不连接数据库，不需要交接包。"""

from datetime import date, datetime, time
from io import BytesIO
from zipfile import ZipFile

import pytest
from openpyxl import Workbook

from app.review_workbook import HEADERS, read_workbook


@pytest.fixture
def book():
    wb = Workbook()
    wb.remove(wb.active)
    for name, titles in HEADERS.items():
        sheet = wb.create_sheet(name)
        sheet["A5"] = "x"
        for i, title in enumerate(titles, start=2):
            sheet.cell(5, i, title)
    return wb


@pytest.fixture
def path(tmp_path):
    return tmp_path / "机位与实景回填.xlsx"


def test_rows_normalized_with_original_cell_positions(book, path):
    site = book["A1站位"]
    site["B6"] = "  9　"
    site["C6"] = " 小五台山 "
    site["N6"] = 114.83
    site["Q6"] = " https://example.invalid/source "
    site["Q6"].hyperlink = "https://example.invalid/source"
    site["R6"] = datetime(2026, 12, 21, 17, 55)
    site["A7"] = "忽略"
    site["C8"] = "  "
    site["B10"] = 9
    site["O10"] = 0
    book["B1素材"]["N6"] = date(2019, 9, 14)
    book["B1素材"]["O6"] = time(8, 5)
    book["B2攻略"]["R12"] = "缺机位编号也交业务层核查"
    book.save(path)
    original = path.read_bytes()
    data = read_workbook(path)
    assert path.read_bytes() == original
    assert list(data) == ["A1站位", "A2目标", "B1素材", "B2攻略"]
    assert data["A2目标"] == []
    assert [n for n, _ in data["A1站位"]] == [6, 10]
    first, second = [row for _, row in data["A1站位"]]
    assert "".join(first) == "BCDEFGHIJKLMNOPQRST"
    assert (first["B"], first["C"], first["N"], first["T"]) == ("9", "小五台山", 114.83, None)
    assert (first["Q"], first["R"]) == ("https://example.invalid/source", "2026-12-21")
    assert (second["B"], second["O"]) == (9, 0)
    media = data["B1素材"][0][1]
    assert (media["N"], media["O"]) == ("2019-09-14", "08:05:00")
    assert data["B2攻略"][0][0] == 12


@pytest.mark.parametrize(("cell", "value", "reason"), [
    ("B5", "编号", "表头"),
    ("Q5", None, "表头"),
    ("Q6", "=1+1", "公式"),
    ("O8", "#DIV/0!", "错误单元格"),
    ("U9", "超出", "超出模板"),
])
def test_reject_bad_cell_with_location(book, path, cell, value, reason):
    book["A1站位"][cell] = value
    book.save(path)
    with pytest.raises(ValueError, match=f"A1站位!{cell}.*{reason}"):
        read_workbook(path)


def test_missing_or_extra_sheet_rejected(book, path):
    book["A2目标"].title = "A2目标旧"
    book.save(path)
    with pytest.raises(ValueError, match="工作表名称.*A2目标"):
        read_workbook(path)
    book.create_sheet("A2目标")
    book.save(path)
    with pytest.raises(ValueError, match="工作表名称"):
        read_workbook(path)


def test_oversized_sparse_rows_rejected_even_with_incorrect_dimension(book, path):
    book["A1站位"]["B1000000"] = "异常位置"
    book.save(path)
    with ZipFile(BytesIO(path.read_bytes())) as original, ZipFile(path, "w") as changed:
        for name in original.namelist():
            body = original.read(name)
            if name == "xl/worksheets/sheet1.xml":
                body = body.replace(b'A5:T1000000', b'A5:T5')
            changed.writestr(name, body)
    with pytest.raises(ValueError, match="A1站位.*2000"):
        read_workbook(path)


def test_file_and_package_errors_are_localized(path):
    with pytest.raises(ValueError, match="机位与实景回填.xlsx.*无法读取"):
        read_workbook(path)
    path.write_bytes(b"broken")
    with pytest.raises(ValueError, match="无法读取"):
        read_workbook(path)
    path.write_bytes(bytes(8 * 1024 * 1024 + 1))
    with pytest.raises(ValueError, match="8 MB"):
        read_workbook(path)
    with ZipFile(path, "w") as archive:
        for i in range(257):
            archive.writestr(str(i), b"")
    with pytest.raises(ValueError, match="内部文件"):
        read_workbook(path)


def test_reject_disguised_macro_and_entity_declaration(book, path):
    book.save(path)
    with ZipFile(path, "a") as archive:
        archive.writestr("xl/vbaProject.bin", b"")
    with pytest.raises(ValueError, match="含有宏"):
        read_workbook(path)
    with ZipFile(path, "w") as archive:
        archive.writestr("[Content_Types].xml", b'<!DOCTYPE doc [<!ENTITY a "test">]><doc>&a;</doc>')
    with pytest.raises(ValueError, match="无法读取"):
        read_workbook(path)
