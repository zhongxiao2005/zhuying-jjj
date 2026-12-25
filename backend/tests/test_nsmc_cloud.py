"""卫星云图的时次、边界和异常占位图，全部使用离线响应。"""

import json
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from io import BytesIO

import httpx
import pytest
from PIL import Image

from app import nsmc_cloud as sat


T = int(datetime(2026, 12, 23, tzinfo=UTC).timestamp() * 1000)
HOUR = 3_600_000


def mock_response(monkeypatch, body, status=200):
    calls = []

    @contextmanager
    def stream(method, url, **kwargs):
        assert method == "GET"
        calls.append(url)
        # 卫星服务即使返回 PNG 也可能标注 JPEG。
        response = httpx.Response(status, request=httpx.Request(method, url),
                                  headers={"Content-Type": "image/jpeg"},
                                  stream=httpx.ByteStream(body))
        with closing(response):
            yield response

    monkeypatch.setattr(sat.httpx, "stream", stream)
    return calls


def frame_image(alpha=None, size=96, mode="RGBA"):
    image = Image.new(mode, (size, size), "white")
    if mode == "RGBA":
        if alpha is None:
            image.putpixel((0, 0), (255, 255, 255, 17))
            image.putpixel((1, 0), (255, 255, 255, 37))
            image.putpixel((0, size-1), (255, 255, 255, 87))
        else:
            image.putalpha(alpha)
    buf = BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def test_times_sorted_utc_distinct_skip_missing_and_future(monkeypatch):
    rows = [{"dataDate": date, "dataTime": clock} for date, clock in [
        ("20261223", "000000"), ("20261222", "220000"), ("20261222", "220000"),
        ("20261223", "010000"), ("20261222", "000000"), ("20261222", "231500"),
        ("20260230", "230000"), ("20261222", "0000"), ("20261222", None),
    ]]
    calls = mock_response(monkeypatch, json.dumps({"returnCode": 0, "ds": [None, *rows]}).encode())
    assert sat.satellite_plan(T + HOUR // 2) == [{"t": T - 2 * HOUR}, {"t": T}]
    assert len(calls) == 1 and "GGM_IRX" in calls[0] and "hourRange=24" in calls[0]


@pytest.mark.parametrize("body", [
    b"<html></html>", b"[]", b'{"returnCode":0,"ds":[]}', b'{"returnCode":0,"ds":{}}',
    b'{"returnCode":1,"ds":[{"dataDate":"20261223","dataTime":"000000"}]}',
])
def test_invalid_catalog(monkeypatch, body):
    mock_response(monkeypatch, body)
    with pytest.raises(ValueError):
        sat.satellite_plan(T)


def test_time_bbox_pixel_centers_and_north_first_alpha(monkeypatch):
    calls = mock_response(monkeypatch, frame_image())
    result = sat.satellite_frame({"t": T})
    assert len(calls) == 1 and "datetime=202612230000" in calls[0]
    assert "bbox=112,35,121,44&width=96&height=96" in calls[0]
    assert result["t"] == T
    assert result["bounds"] == [112.046875, 35.046875, 120.953125, 43.953125]
    assert result["width"] == result["height"] == 96
    assert len(result["ir"]) == 96 * 96
    assert result["ir"][:3] == [17, 37, 255]
    assert result["ir"][-96] == 87


@pytest.mark.parametrize("body", [
    b"", b"<xml>error</xml>", frame_image(0), frame_image(255), frame_image(size=64),
    frame_image(mode="RGB"), frame_image()[:-16], b"x" * (256 * 1024 + 1),
], ids=["empty", "xml", "transparent", "opaque", "wrong-size", "no-alpha", "truncated", "large"])
def test_http_200_does_not_guarantee_usable_observation(monkeypatch, body):
    mock_response(monkeypatch, body)
    with pytest.raises(ValueError):
        sat.satellite_frame({"t": T})


def test_http_error_propagates(monkeypatch):
    mock_response(monkeypatch, b"", 503)
    with pytest.raises(httpx.HTTPStatusError):
        sat.satellite_frame({"t": T})


@pytest.mark.parametrize("stamp", [None, T + 1, str(T), False])
def test_invalid_time_not_sent(monkeypatch, stamp):
    calls = mock_response(monkeypatch, b"")
    with pytest.raises(ValueError):
        sat.satellite_frame({"t": stamp})
    assert not calls
