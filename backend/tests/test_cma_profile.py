"""离线构造等压面 GRIB2，核对时间、层序、区域截取和质量混合比单位。"""

import io
import struct

from PIL import Image
import pytest

from app import cma_profile as profile


RUN = 1797962400000
ITEM = {"run": RUN, "t": RUN + 24 * 3600_000}


def _section(number, size):
    return bytearray(struct.pack(">IB", size, number) + bytes(size - 5))


def _message(category, number, hpa, ref=0, decimal=0, stream=b"", lead=24, scan=0):
    meta = _section(1, 21)
    struct.pack_into(">H5B", meta, 12, 2026, 12, 22, 18, 0, 0)
    grid = _section(3, 72)
    struct.pack_into(">II", grid, 30, 2880, 1440)
    struct.pack_into(">IIBIIII", grid, 46, 89937500, 0, 48, 0x80000000 + 89937500,
                     359875000, 125000, 125000)
    grid[71] = scan
    field = _section(4, 34)
    field[9:11] = bytes((category, number))
    struct.pack_into(">BIBBIB", field, 17, 1, lead, 100, 0, hpa * 100, 255)
    packing = _section(5, 23)
    struct.pack_into(">IHfHHB", packing, 5, 2880 * 1440, 40, ref, 0, decimal, 8 if stream else 0)
    bitmap = _section(6, 6)
    bitmap[5] = 255
    payload = _section(7, len(stream) + 5)
    payload[5:] = stream
    body = meta + grid + field + packing + bitmap + payload + b"7777"
    return b"GRIB\xff\xff\0\x02" + struct.pack(">Q", len(body) + 16) + body


def _source(monkeypatch, blob, levels=(1000,)):
    reads = []
    identity = (str(len(blob)), "etag", "modified")

    def read(self, start, size):
        if size == profile._HEAD_SIZE:
            self.identity = identity
        else:
            # 并发读取的连接须沿用索引请求的文件版本。
            assert self.identity == identity
        reads.append((start, size))
        return blob[start:start + size]

    monkeypatch.setattr(profile, "LEVELS", levels)
    monkeypatch.setattr(profile.cma._Ranges, "read", read)
    return reads


def test_fetch_pairs_by_level_and_preserves_gaps(monkeypatch):
    with Image.new("L", (2880, 1440), 0) as image:
        for x, y, value in [(896, 367, 11), (968, 367, 22), (896, 440, 33), (968, 440, 44)]:
            image.putpixel((x, y), value)
        stream = io.BytesIO()
        image.save(stream, format="JPEG2000", no_jp2=True)
    # 有雨、无云水冰的中层应保持空白。不同变量顺序不同，不能按出现顺序配对。
    rain = _message(1, 24, 700, 80, 6)
    blob = b"".join([
        rain, _message(3, 5, 500, 5540), _message(3, 5, 700, 3050),
        _message(3, 5, 1000, -50, stream=stream.getvalue()),
        _message(1, 22, 1000, 4, 7), _message(1, 22, 700), _message(1, 22, 500),
        _message(1, 23, 500, 35, 6), _message(1, 23, 700), _message(1, 23, 1000, 4, 7),
    ])
    reads = _source(monkeypatch, blob, (1000, 700, 500))
    frame = profile.profile_frame(ITEM)
    assert frame["run"] == RUN and frame["t"] == ITEM["t"]
    assert (frame["width"], frame["height"]) == (73, 74)
    assert frame["bounds"] == [112.0, 34.9375, 121.0, 44.0625]
    assert [level["hpa"] for level in frame["levels"]] == [1000, 700, 500]
    low, mid, high = frame["levels"]
    assert [low["height"][i] for i in (0, 72, -73, -1)] == [-39, -28, -17, -6]
    assert low["water"] == [1] * (73 * 74)  # 0.4 + 0.4 mg/kg 相加后取整
    assert mid["water"] == [0] * (73 * 74)
    assert high["water"] == [35] * (73 * 74)
    assert len(reads) == 10 + 9 and (0, len(rain)) not in reads


@pytest.mark.parametrize("invalid", [
    b"", _message(1, 22, 1000), _message(1, 23, 950), _message(1, 23, 1000, lead=21),
    _message(1, 23, 1000, scan=64), _message(1, 23, 1000, ref=-1),
    _message(1, 23, 1000, ref=float("nan")), _message(1, 23, 1000)[:-4] + b"oops",
])
def test_missing_duplicate_wrong_level_or_corrupt_field_fails(monkeypatch, invalid):
    _source(monkeypatch, _message(3, 5, 1000, 200) + _message(1, 22, 1000) + invalid)
    with pytest.raises(ValueError):
        profile.profile_frame(ITEM)


def test_run_and_byte_budget_checked_before_reading_payload(monkeypatch):
    reads = _source(monkeypatch, _message(3, 5, 1000, 200))
    with pytest.raises(ValueError, match="起报时间"):
        profile.profile_frame({**ITEM, "run": RUN - 12 * 3600_000})
    monkeypatch.setattr(profile, "_MAX_BYTES", profile._HEAD_SIZE + 1)
    with pytest.raises(ValueError, match="流量超限"):
        profile.profile_frame(ITEM)
    assert reads == [(0, profile._HEAD_SIZE)] * 2


def test_inverted_height_is_rejected(monkeypatch):
    blob = b"".join(_message(c, n, hpa, ref)
                    for hpa in (1000, 950)
                    for c, n, ref in [(3, 5, hpa), (1, 22, 0), (1, 23, 0)])
    _source(monkeypatch, blob, (1000, 950))
    with pytest.raises(ValueError, match="层序"):
        profile.profile_frame(ITEM)


def test_reader_stops_on_timeout_before_http(monkeypatch):
    monkeypatch.setattr(profile, "_MAX_SECONDS", -1)

    def no_request(*args, **kwargs):
        pytest.fail("超时后不应发起网络请求")

    monkeypatch.setattr(profile.cma.http.client.HTTPConnection, "request", no_request)
    with pytest.raises(ValueError, match="分段读取超限"):
        profile.profile_frame(ITEM)


def test_full_message_must_still_match_index(monkeypatch):
    blob = _message(3, 5, 1000, 200) + _message(1, 22, 1000) + _message(1, 23, 1000)
    _source(monkeypatch, blob)
    original = profile.cma._Ranges.read

    def changed(self, start, size):
        data = original(self, start, size)
        if start == 0 and size > profile._HEAD_SIZE:
            return _message(3, 5, 950, 650)
        return data

    monkeypatch.setattr(profile.cma._Ranges, "read", changed)
    with pytest.raises(ValueError, match="字段已改变"):
        profile.profile_frame(ITEM)
