"""离线验证 CMA 目录选择、GRIB2 按段读取和真实 JPEG2000 编解码。"""

from datetime import datetime, timezone
import io
import struct
from unittest.mock import Mock

from PIL import Image
import pytest

from app import cma_cloud as cma


RUN = int(datetime(2026, 12, 22, 18, tzinfo=timezone.utc).timestamp()*1000)
STEP = 3 * 3600_000


def _names(run):
    return {cma._path(run, run + i*STEP).rsplit("/", 1)[1] for i in range(41)}


def test_plan_spans_full_window_and_never_combines_runs(monkeypatch):
    # 第二天 01:10 UTC 尚无新版完整预报时，应完整回上一轮。
    current = _names(RUN)
    current.remove(cma._path(RUN, RUN + 8*STEP).rsplit("/", 1)[1])
    previous = RUN - 4*STEP
    monkeypatch.setattr(cma, "_directory_files", lambda h: current if h == 18 else _names(previous))
    plan = cma.cma_plan(RUN + 2*STEP + 70*60_000)
    assert {item["run"] for item in plan} == {previous}
    assert [item["t"] for item in plan] == [RUN + i*STEP for i in range(2, 20)]
    assert plan[0]["url"].endswith("20261222060000_P_NWPC-GRAPES-GFS-GLB-01800.grib2")
    monkeypatch.setattr(cma, "_directory_files", lambda h: _names(RUN))
    plan = cma.cma_plan(RUN + 3*STEP)
    assert len(plan) == 17 and plan[-1]["t"] == RUN + 19*STEP
    assert plan[0]["url"].endswith("20261222180000_P_NWPC-GRAPES-GFS-GLB-00900.grib2")
    monkeypatch.setattr(cma, "_directory_files", lambda h: set())
    with pytest.raises(ValueError):
        cma.cma_plan(RUN)
    monkeypatch.setattr(cma, "_directory_files", Mock(side_effect=TimeoutError()))
    with pytest.raises(ConnectionError):
        cma.cma_plan(RUN)


def test_ranges_reject_wrong_or_full_response_before_download():
    conn = Mock()
    response = conn.getresponse.return_value
    response.status = 200
    response.length = 256
    response.getheader.return_value = "bytes 7-262/9000"
    reader = cma._Ranges(conn, "/example")
    with pytest.raises(ValueError):
        reader.read(7, 256)
    response.status = 206
    with pytest.raises(ValueError):
        reader.read(8, 256)
    response.read.assert_not_called()
    response.read.return_value = bytes(256)
    assert len(reader.read(7, 256)) == 256
    response.getheader.return_value = "bytes 7-262/9001"
    with pytest.raises(ValueError):
        reader.read(7, 256)
    response.read.assert_called_once()


def _section(number, size):
    return bytearray(struct.pack(">IB", size, number) + bytes(size-5))


@pytest.fixture(scope="module")
def image_stream():
    # 本地生成与 CMA 相同尺寸的无损 JPEG2000，四角值用于验证扫描方向。
    image = Image.new("L", (2880, 1440), 47)
    for x, y, value in [(896, 367, 11), (968, 367, 22), (896, 440, 33), (968, 440, 44)]:
        image.putpixel((x, y), value)
    raw = io.BytesIO()
    image.save(raw, format="JPEG2000", no_jp2=True)
    return raw.getvalue()


def _message(stream, number, lead=9, ref=0.0, scan=0):
    meta = _section(1, 21)
    struct.pack_into(">H5B", meta, 12, 2026, 12, 22, 18, 0, 0)
    grid = _section(3, 72)
    struct.pack_into(">II", grid, 30, 2880, 1440)
    struct.pack_into(">IIBIIII", grid, 46, 89937500, 0, 48, 0x80000000 + 89937500,
                     359875000, 125000, 125000)
    grid[71] = scan
    field = _section(4, 34)
    field[9:11] = bytes((6, number))
    struct.pack_into(">BIB", field, 17, 1, lead, 1)
    packing = _section(5, 23)
    struct.pack_into(">IHfHHB", packing, 5, 2880*1440, 40, ref, 0, 0, 8)
    bitmap = _section(6, 6)
    bitmap[5] = 255
    payload = _section(7, len(stream)+5)
    payload[5:] = stream
    body = meta + grid + field + packing + bitmap + payload + b"7777"
    return b"GRIB\xff\xff\0\x02" + struct.pack(">Q", len(body)+16) + body


def test_fetch_skips_unrelated_fields_and_decodes_regional_rows(monkeypatch, image_stream):
    unrelated = _message(image_stream, 2)
    clouds = b"".join(_message(image_stream, n, ref=float(n)) for n in (1, 3, 4, 5))
    blob = unrelated + clouds
    requests = []

    def read(self, start, size):
        requests.append((start, size))
        return blob[start:start+size]

    monkeypatch.setattr(cma._Ranges, "read", read)
    result = cma.cma_frame({"run": RUN, "t": RUN + 3*STEP})
    assert requests[-1] == (len(unrelated), len(clouds))
    assert [size for _, size in requests[:-1]] == [256]*5
    assert result["bounds"] == [112.0, 34.9375, 121.0, 44.0625]
    assert (result["width"], result["height"]) == (73, 74)
    for name, n in [("total", 1), ("low", 3), ("mid", 4), ("high", 5)]:
        values = result[name]
        assert len(values) == 73*74
        assert [values[idx] for idx in (0, 72, -73, -1)] == [x+n for x in (11, 22, 33, 44)]


def test_invalid_grib_is_not_used_as_clear_sky(image_stream):
    message = _message(image_stream, 1)
    for bad in (b"<html>", message[:-1], message[:-4] + b"xxxx"):
        with pytest.raises(ValueError):
            cma._sections(bad)
    _, parts = cma._sections(message)
    for run, t in [(RUN-4*STEP, RUN-STEP), (RUN, RUN+STEP)]:
        with pytest.raises(ValueError):
            cma._variable(message, parts, run, t)
    for kw in ({"scan": 64}, {"ref": float("nan")}, {"ref": 100}):
        _, parts = cma._sections(_message(image_stream, 1, **kw))
        with pytest.raises(ValueError):
            cma._decode(parts)
