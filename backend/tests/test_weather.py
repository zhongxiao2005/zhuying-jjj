"""离线验证天气来源标记、缓存有效期和自建机位隐私边界。"""

from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from threading import Event, local
from unittest.mock import Mock

import httpx
import pytest

from app import weather


SPOT = dict(id=1, lng=115.50, lat=39.98, elevation=2303, is_custom=False)
START = datetime(2026, 12, 31, 23, tzinfo=weather.BJ)


class Clock(datetime):
    @classmethod
    def now(cls, tz):
        return START.astimezone(tz)


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    monkeypatch.delenv("WEATHER_CUSTOM_SPOTS", raising=False)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    monkeypatch.setattr(weather, "datetime", Clock)
    monkeypatch.setattr(weather, "_retry_after", {})
    monkeypatch.setattr(weather, "_inflight", {})
    monkeypatch.setattr(weather, "_point_cache", OrderedDict())
    monkeypatch.setattr(weather, "cursor", Mock(side_effect=AssertionError("不应连接数据库")))
    monkeypatch.setattr(weather.httpx, "get", Mock(side_effect=AssertionError("不应联网")))


def response(count=61):
    times = [(START + i * weather.HOUR).strftime("%Y-%m-%dT%H:%M") for i in range(count)]
    return {
        "utc_offset_seconds": 28800,
        "longitude": 115.51676, "latitude": 39.964848,
        "hourly": {
            "time": times, "cloud_cover": [60] * count, "cloud_cover_low": [18] * count,
            "cloud_cover_mid": [40] * count, "cloud_cover_high": [7] * count,
            "visibility": [12600] * count, "wind_speed_10m": [8.5] * count,
            "temperature_2m": [-5.2] * count,
        },
    }


def test_open_meteo_mapping_and_cache(monkeypatch):
    # 只替换 HTTP 与游标边界，实际执行字段映射、缓存写入和命中判断。
    request = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    payload = response()
    payload["hourly"].update({
        "relative_humidity_2m": [90, 88],
        "precipitation_probability": [0, 80],
        "precipitation": [0, 4.1],
        "wind_gusts_10m": [9, 19.2],
    })
    get = Mock(return_value=httpx.Response(200, request=request, json=payload))
    monkeypatch.setattr(weather.httpx, "get", get)
    cur = Mock()
    cur.fetchone.return_value = None

    @contextmanager
    def cursor():
        yield cur

    monkeypatch.setattr(weather, "cursor", cursor)
    rows, source, meta = weather.forecast_details(SPOT, START)
    assert source == "open-meteo"
    assert meta["provider"] == "Open-Meteo" and meta["step_minutes"] == 60
    assert meta["grid_location"] == {"lat": 39.964848, "lng": 115.51676}
    assert meta["fetched_at"] == START.isoformat()
    assert meta["expires_at"] == (START + weather.HOUR).isoformat()
    assert get.call_args.kwargs["timeout"] == 8.0
    params = get.call_args.kwargs["params"]
    assert (params["timezone"], params["wind_speed_unit"]) == ("Asia/Shanghai", "kmh")
    assert (params["longitude"], params["latitude"]) == (SPOT["lng"], SPOT["lat"])
    assert params["precipitation_unit"] == "mm"
    assert set(weather.EXTRA_FIELDS.values()) <= set(params["hourly"].split(","))
    # 湿度对应所选整点，雨量、概率和阵风对应随后一小时。
    assert rows[0] == {
        "time": START.isoformat(), "cloud_cover": 60, "cloud_low": 18, "cloud_mid": 40,
        "cloud_high": 7, "visibility": 12.6, "wind_speed": 8.5, "temperature": -5.2,
        "relative_humidity": 90, "precipitation_probability": 80, "precipitation": 4.1,
        "wind_gusts": 19.2,
    }
    assert rows[1]["relative_humidity"] == 88 and rows[1]["precipitation"] is None
    assert all(rows[-1][name] is None for name in weather.EXTRA_FIELDS)
    assert len(rows) == 61
    assert rows[-1]["time"] == "2027-01-03T11:00:00+08:00"
    spot_id, payload, fetched = cur.execute.call_args.args[1]
    assert spot_id == SPOT["id"] and fetched == START
    original = START - timedelta(minutes=59)
    cur.fetchone.return_value = {"payload": payload.adapted, "updated_at": original.astimezone(UTC)}
    saved, source, saved_meta = weather.forecast_details(SPOT, START + weather.HOUR, count=48)
    assert (saved, source) == (rows[1:49], "cache")
    assert saved_meta["fetched_at"] == original.isoformat()
    assert saved_meta["expires_at"] == (START + timedelta(minutes=1)).isoformat()
    assert saved_meta["grid_location"] == meta["grid_location"]
    get.assert_called_once()
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    # 同 ID 换了坐标也不能复用原预报。
    assert weather.forecast({**SPOT, "lng": 116}, START)[1] == "sample"


def test_timeout_uses_matching_stale_hours_and_limits_retries(monkeypatch):
    old = [weather._sample(SPOT, START + i * weather.HOUR) for i in range(61)]
    monkeypatch.setattr(weather, "_read_cache", lambda spot: (old, START - weather.HOUR, None))
    get = Mock(side_effect=httpx.ReadTimeout("timeout"))
    monkeypatch.setattr(weather.httpx, "get", get)
    saved, source, meta = weather.forecast_details(SPOT, START)
    assert (saved, source) == (old, "stale")
    assert meta["fetched_at"] == (START - weather.HOUR).isoformat()
    assert meta["expires_at"] == START.isoformat()
    assert "过期" in meta["reason"] and "失败" in meta["reason"]
    assert weather.forecast(SPOT, START, count=48) == (old[:48], "stale")
    # 缓存尚缺最后一条时，不能拿旧日期的同一时刻冒充预报。
    rows, source = weather.forecast(SPOT, START + weather.HOUR)
    assert source == "sample"
    assert rows[0]["time"] == (START + weather.HOUR).isoformat()
    get.assert_called_once()


@pytest.mark.parametrize("issue", ["offset", "missing", "cloud", "null", "negative_speed", "short", "http"])
def test_bad_forecast_falls_back_without_cache_writes(monkeypatch, issue):
    payload = response()
    hourly = payload["hourly"]
    if issue == "offset":
        payload["utc_offset_seconds"] = 0
    if issue == "missing":
        del hourly["cloud_cover_mid"]
    if issue == "cloud":
        hourly["cloud_cover_high"][10] = 101
    if issue == "null":
        hourly["cloud_cover_low"][1] = None
    if issue == "negative_speed":
        hourly["wind_speed_10m"][7] = -5
    if issue == "short":
        hourly["visibility"].pop()
    request = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    result = httpx.Response(503 if issue == "http" else 200, request=request, json=payload)
    monkeypatch.setattr(weather.httpx, "get", Mock(return_value=result))
    monkeypatch.setattr(weather, "_read_cache", lambda spot: ([], None, None))
    rows, source = weather.forecast(SPOT, START)
    assert source == "sample"
    assert len(rows) == 61
    assert rows[0]["time"] == START.isoformat()
    assert rows == weather.forecast(SPOT, START)[0]


@pytest.mark.parametrize("temps", [None, [], [-6, 0], [-6, 0, None], [-6, 0, "8"], [-6, 0, float("nan")]])
def test_missing_temperature_preserves_the_whole_forecast(monkeypatch, temps):
    payload = response()
    if temps is None:
        del payload["hourly"]["temperature_2m"]
    else:
        payload["hourly"]["temperature_2m"] = temps
    request = Mock(return_value=payload)
    monkeypatch.setattr(weather, "_request", request)
    rows, source, _ = weather.point_forecast(SPOT, START, online=True)
    assert source == "open-meteo" and len(rows) == 61
    assert all(row["temperature"] is None for row in rows[2:])
    if temps:
        assert [r["temperature"] for r in rows[:2]] == [-6, 0]
    assert all(row["cloud_cover"] == 60 for row in rows)
    assert weather.point_forecast(SPOT, START, online=True)[:2] == (rows, "cache")
    request.assert_called_once()


def test_private_spots_and_out_of_range_dates_stay_local(monkeypatch):
    private = {**SPOT, "is_custom": True}
    _, source, meta = weather.forecast_details(private, START)
    assert source == "sample" and "未开启" in meta["reason"]
    assert meta["retryable"] is False
    assert meta["grid_location"] is meta["fetched_at"] is meta["expires_at"] is None
    assert weather.point_forecast(private, START)[2]["retryable"] is False
    for day in (-2, 4):
        _, source, meta = weather.forecast_details(SPOT, START + timedelta(days=day))
        assert source == "sample" and meta["retryable"] is False
    monkeypatch.setenv("WEATHER_CUSTOM_SPOTS", "1")
    monkeypatch.setattr(weather.httpx, "get", Mock(side_effect=httpx.ReadTimeout("timeout")))
    _, source, meta = weather.forecast_details(private, START)
    assert source == "sample" and "retryable" not in meta
    weather.httpx.get.assert_called_once()


def test_offline_switch_allows_cache_but_skips_network(monkeypatch):
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    monkeypatch.setattr(weather, "_read_cache", lambda spot: ([], None, None))
    assert weather.forecast(SPOT, START)[1] == "sample"
    cached = [weather._sample(SPOT, START)]
    monkeypatch.setattr(weather, "_read_cache", lambda spot: (cached, START, None))
    assert weather.forecast(SPOT, START, count=1) == (cached, "cache")


def test_v1_cache_returns_unknowns_without_claiming_a_new_fetch(monkeypatch):
    row = weather._sample(SPOT, START)
    legacy = {k: v for k, v in row.items() if k not in weather.EXTRA_FIELDS}
    cur = Mock()
    timestamp = START - timedelta(minutes=40)
    cur.fetchone.return_value = {
        "payload": {"lng": SPOT["lng"], "lat": SPOT["lat"], "hours": [legacy]},
        "updated_at": timestamp,
    }

    @contextmanager
    def cursor():
        yield cur

    monkeypatch.setattr(weather, "cursor", cursor)
    rows, source, meta = weather.forecast_details(SPOT, START, 1)
    assert source == "cache" and rows == [row]
    assert meta["grid_location"] is None and meta["fetched_at"] == timestamp.isoformat()
    assert cur.execute.call_count == 1


def test_optional_measurements_never_replace_valid_core_with_demo(monkeypatch):
    payload = response(3)
    del payload["latitude"]
    payload["hourly"].update({"relative_humidity_2m": [101, 0, 35],
                              "precipitation_probability": [0, -1, 0],
                              "precipitation": [0, None, 0],
                              "wind_gusts_10m": [0, "12", 0]})
    req = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    get = Mock(return_value=httpx.Response(200, request=req, json=payload))
    monkeypatch.setattr(weather.httpx, "get", get)
    rows, source, meta = weather.point_forecast(SPOT, START, 3, online=True)
    assert source == "open-meteo" and meta["grid_location"] is None
    assert all(rows[0][name] is None for name in weather.EXTRA_FIELDS)
    assert all(rows[1][name] == 0 for name in weather.EXTRA_FIELDS)
    assert rows[2]["relative_humidity"] == 35 and rows[2]["wind_gusts"] is None


def test_private_point_consent_rounding_cache_and_retry(monkeypatch):
    spot = {"name": "未公开机位", "id": 1001, "lat": 39.99236, "lng": 115.1264, "is_custom": True}
    req = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    get = Mock(return_value=httpx.Response(200, request=req, json=response()))
    monkeypatch.setattr(weather.httpx, "get", get)
    monkeypatch.setenv("WEATHER_CUSTOM_SPOTS", "1")
    # 临时点每次都需要显式允许，配置文件不能越过该开关。
    assert weather.point_forecast(spot, START)[1] == "sample"
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert weather.point_forecast(spot, START, online=True)[1] == "sample"
    get.assert_not_called()
    monkeypatch.delenv("WEATHER_OFFLINE")
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: weather.point_forecast(spot, START, online=True), range(4)))
    assert sorted(r[1] for r in results) == ["cache"] * 3 + ["open-meteo"]
    get.assert_called_once()
    params = get.call_args.kwargs["params"]
    assert (params["longitude"], params["latitude"]) == (115.13, 39.99)
    assert list(weather._point_cache) == [(115.13, 39.99)]
    assert spot["name"] not in str(params) + str(weather._point_cache)
    assert weather.point_forecast(spot, START, online=False)[1] == "sample"
    # 另一个网格不应命中首个缓存。超时后同网格在一分钟内不重复发请求。
    get.side_effect = httpx.ReadTimeout("timeout")
    other = dict(spot, lng=115.15)
    for _ in range(2):
        assert weather.point_forecast(other, START, online=True)[1] == "sample"
    assert get.call_count == 2


def test_public_spot_concurrent_calls_share_download(monkeypatch):
    req = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    get = Mock(return_value=httpx.Response(200, request=req, json=response()))
    monkeypatch.setattr(weather.httpx, "get", get)
    saved = []
    monkeypatch.setattr(weather, "_read_cache", lambda spot: saved[0] if saved else ([], None, None))
    monkeypatch.setattr(weather, "_save_cache", lambda spot, rows, grid, dt: saved.append((rows, dt, grid)))
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda n: weather.forecast(SPOT, START, n), [1, 48, 61, 24]))
    assert [len(r[0]) for r in results] == [1, 48, 61, 24]
    assert sorted(r[1] for r in results) == ["cache"] * 3 + ["open-meteo"]
    assert len(saved) == 1
    get.assert_called_once()


def test_private_cache_eviction_does_not_create_a_database_entry(monkeypatch):
    request = httpx.Request("GET", "https://api.open-meteo.com/v1/forecast")
    # 33 个测试点位于 116.20–116.52°E，模拟网格应在这些点附近。
    get = Mock(return_value=httpx.Response(200, request=request, json={**response(2), "longitude": 116.35}))
    monkeypatch.setattr(weather.httpx, "get", get)
    for i in range(33):
        point = {"lat": 39.92, "lng": 116.2 + i / 100}
        assert weather.point_forecast(point, START, count=1, online=True)[1] == "open-meteo"
    assert len(weather._point_cache) == 32 and (116.2, 39.92) not in weather._point_cache
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert weather.point_forecast(point, START, count=1, online=True)[1] == "cache"
    assert weather.point_forecast({**point, "lng": 116.2}, START, 1, online=True)[1] == "sample"
    assert get.call_count == 33
    weather.cursor.assert_not_called()


OTHER = {**SPOT, "id": 2, "lat": 40.42, "lng": 116.07}


@pytest.fixture
def cache(monkeypatch):
    """只模拟游标和提交边界，批量及单点仍经过实际的预报解析和缓存函数。"""
    saved, state = {}, local()

    @contextmanager
    def cursor():
        cur, writes = Mock(), {}

        def execute(sql, params):
            if "INSERT INTO weather_cache" in sql:
                sid, payload, updated = params
                writes[sid] = {"spot_id": sid, "payload": payload.adapted, "updated_at": updated}
            elif "ANY" in sql:
                ids, after, now = params
                cur.fetchall.return_value = [saved[sid] for sid in ids
                                             if sid in saved and after < saved[sid]["updated_at"] <= now]
            else:
                cur.fetchone.return_value = saved.get(params[0])

        cur.execute.side_effect = execute
        state.transaction = True
        try:
            yield cur
            saved.update(writes)
        finally:
            state.transaction = False

    def check_request(lat, lng):
        assert not getattr(state, "transaction", False), "外部请求不能占用数据库事务"
        return request(lat, lng)

    request = Mock(return_value=response())
    monkeypatch.setattr(weather, "_request", check_request)
    monkeypatch.setattr(weather, "cursor", cursor)
    yield saved, request
    assert not weather._inflight


@pytest.mark.parametrize("rank_first", [True, False])
def test_overlap_shares_one_fetch_in_either_order(cache, monkeypatch, rank_first):
    saved, request = cache
    entered, joined, release = Event(), Event(), Event()
    original = weather._reserve

    @contextmanager
    def reserve(keys):
        with original(keys) as pair:
            if SPOT["id"] in pair[1]:
                joined.set()
            yield pair

    def blocked(lat, lng):
        entered.set()
        assert release.wait(3)
        return response()

    monkeypatch.setattr(weather, "_reserve", reserve)
    request.side_effect = blocked
    with ThreadPoolExecutor(max_workers=3) as pool:
        try:
            if rank_first:
                leader = pool.submit(weather.ranking_forecasts, [SPOT], START)
            else:
                leader = pool.submit(weather.forecast_details, SPOT, START)
            assert entered.wait(2)
            if rank_first:
                other = pool.submit(weather.forecast_details, SPOT, START)
            else:
                other = pool.submit(weather.ranking_forecasts, [SPOT], START)
            duplicate = pool.submit(weather.ranking_forecasts, [SPOT], START)
            assert joined.wait(2)
        finally:
            release.set()
        rank, detail = (leader, other) if rank_first else (other, leader)
        rows, source, meta = detail.result(timeout=2)
        assert source == ("cache" if rank_first else "open-meteo")
        assert meta["fetched_at"] == START.isoformat()
        assert rank.result(timeout=2) == duplicate.result(timeout=2) == {1: (rows, START)}
    assert list(saved) == [1]
    request.assert_called_once()


def test_slow_batch_does_not_hold_fresh_or_private_spots(cache, monkeypatch):
    saved, request = cache
    request.return_value = {**response(), "longitude": OTHER["lng"], "latitude": OTHER["lat"]}
    weather.forecast_details(OTHER, START)
    entered, release = Event(), Event()
    monkeypatch.setattr(weather, "_WAIT_SECONDS", 0.02)

    def blocked(lat, lng):
        if isinstance(lat, str):
            assert (lat, lng) == (str(SPOT["lat"]), str(SPOT["lng"]))
            entered.set()
            assert release.wait(3)
        return response()

    request.side_effect = blocked
    private = {**SPOT, "name": "未公开测试", "id": 1001, "is_custom": True, "lng": 115.51234}
    with ThreadPoolExecutor(max_workers=2) as pool:
        batch = pool.submit(weather.ranking_forecasts, [SPOT, OTHER, private], START)
        try:
            assert entered.wait(2)
            assert list(weather._inflight) == [SPOT["id"]]
            assert weather.forecast_details(OTHER, START)[1] == "cache"
            assert weather.point_forecast(private, START)[1] == "sample"
            assert weather.point_forecast(private, START, online=True)[1] == "open-meteo"
            assert request.call_args.args == (39.98, 115.51)
            assert list(saved) == [2]
            detail = pool.submit(weather.forecast_details, SPOT, START)
            _, source, meta = detail.result(timeout=1)
            assert source == "sample" and "仍在更新" in meta["reason"]
            assert request.call_count == 3
        finally:
            release.set()
        assert set(batch.result(timeout=2)) == {1, 2}
    assert weather.forecast_details(SPOT, START)[1] == "cache"
    assert set(saved) == {1, 2} and request.call_count == 3


def test_partially_overlapping_batches_release_their_own_keys_before_waiting(cache):
    _, request = cache
    first, second, release = Event(), Event(), Event()

    def fetch(lat, lng):
        if lat == str(SPOT["lat"]):
            first.set()
            assert release.wait(3)
            return response()
        # 第二批同时需要这两个机位，只允许下载尚未认领的一个。
        assert (lat, lng) == (str(OTHER["lat"]), str(OTHER["lng"]))
        second.set()
        return {**response(), "longitude": OTHER["lng"], "latitude": OTHER["lat"]}

    request.side_effect = fetch
    with ThreadPoolExecutor(max_workers=3) as pool:
        batch = pool.submit(weather.ranking_forecasts, [SPOT], START)
        try:
            assert first.wait(2)
            overlap = pool.submit(weather.ranking_forecasts, [SPOT, OTHER], START)
            assert second.wait(2)
            detail = pool.submit(weather.forecast_details, OTHER, START)
            assert detail.result(timeout=1)[1] == "cache"
            assert not batch.done()
        finally:
            release.set()
        assert list(batch.result(timeout=2)) == [1]
        assert set(overlap.result(timeout=2)) == {1, 2}
    assert request.call_count == 2


def test_wait_timeout_keeps_matching_stale_forecast(cache, monkeypatch):
    saved, request = cache
    rows, _, _ = weather.forecast_details(SPOT, START)
    saved[1]["updated_at"] -= weather.HOUR
    monkeypatch.setattr(weather, "_WAIT_SECONDS", 0)
    with weather._reserve([1]):
        current, source, meta = weather.forecast_details(SPOT, START)
        assert (current, source) == (rows, "stale")
        assert meta["expires_at"] == START.isoformat()
        assert weather.ranking_forecasts([SPOT], START) == {}
    request.assert_called_once()


def test_failed_batch_rate_limits_detail_and_rank_then_recovers(cache, monkeypatch):
    saved, request = cache
    weather.forecast_details(SPOT, START)
    request.side_effect = httpx.ReadTimeout("模拟超时")
    for _ in range(3):
        assert set(weather.ranking_forecasts([SPOT, OTHER], START)) == {1}
        assert weather.forecast_details(OTHER, START)[1] == "sample"
    assert request.call_count == 2 and set(weather._retry_after) == {2}
    assert list(saved) == [1]

    class Later(Clock):
        @classmethod
        def now(cls, tz):
            return super().now(tz) + timedelta(minutes=1)

    monkeypatch.setattr(weather, "datetime", Later)
    request.side_effect = None
    request.return_value = {**response(), "longitude": OTHER["lng"], "latitude": OTHER["lat"]}
    assert set(weather.ranking_forecasts([SPOT, OTHER], START)) == {1, 2}
    assert not weather._retry_after and request.call_count == 3


def test_partial_batch_failures_only_delay_bad_grid(cache):
    saved, request = cache
    valid = response()
    valid["hourly"]["temperature_2m"][-1] = None
    request.return_value = [valid, {**response(), "latitude": 45}]
    result = weather.ranking_forecasts([SPOT, OTHER], START)
    assert list(result) == [1] and list(saved) == [1]
    assert result[1][0][-1]["temperature"] is None
    assert set(weather._retry_after) == {2}
    assert weather.forecast_details(SPOT, START)[1] == "cache"
    assert weather.forecast_details(OTHER, START)[1] == "sample"
    assert weather.ranking_forecasts([SPOT, OTHER], START) == result
    request.assert_called_once()


def test_unexpected_exception_releases_all_reservations(cache):
    _, request = cache
    request.side_effect = RuntimeError("模拟异常退出")
    with pytest.raises(RuntimeError):
        weather.ranking_forecasts([SPOT, OTHER], START)
    assert not weather._inflight
    request.side_effect = None
    assert weather.forecast_details(SPOT, START)[1] == "open-meteo"


def test_future_retry_at_first_beijing_midnight_with_complete_coverage(cache, monkeypatch):
    _, request = cache
    # 12 月 31 日只能获取至 1 月 4 日。1 月 2 日 12 时开始的第 61 行在 1 月 5 日零点。
    start = datetime(2027, 1, 2, 12, tzinfo=weather.BJ)
    expected = "2027-01-01T00:00:00+08:00"
    assert weather.next_available(start.astimezone(UTC)) == datetime.fromisoformat(expected)
    assert weather.next_available(start, count=60) is None
    assert weather.next_available(start - weather.HOUR) is None
    assert weather.next_available(START - timedelta(days=2)) is None
    for offset in (0, 1, 5):
        _, source, meta = weather.forecast_details(SPOT, start + timedelta(days=offset))
        assert source == "sample" and meta["retryable"] is False
        assert meta["retry_at"] == (datetime.fromisoformat(expected) + timedelta(days=offset)).isoformat()
    assert "retry_at" not in weather.forecast_details(SPOT, START - timedelta(days=2))[2]
    assert "retry_at" not in weather.point_forecast(SPOT, start, online=False)[2]
    request.assert_not_called()

    class Midnight(Clock):
        @classmethod
        def now(cls, tz):
            return datetime.fromisoformat(expected).astimezone(tz)

    monkeypatch.setattr(weather, "datetime", Midnight)
    assert weather.next_available(start) is None
    request.return_value = response(98)
    rows, source, meta = weather.forecast_details(SPOT, start)
    assert source == "open-meteo" and "retry_at" not in meta
    assert len(rows) == 61 and rows[-1]["time"] == "2027-01-05T00:00:00+08:00"
    request.assert_called_once()


@pytest.mark.parametrize("invalid", [{"latitude": 22, "longitude": 113}, {"longitude": 116.001},
                                     {"latitude": None, "longitude": 118.5},
                                     {"latitude": "错误"}, {"latitude": float("nan")}])
def test_wrong_grid_never_reaches_public_or_private_cache(cache, invalid):
    saved, request = cache
    request.return_value = {**response(), **invalid}
    assert weather.forecast_details(SPOT, START)[1] == "sample"
    assert weather.ranking_forecasts([SPOT], START) == {}
    assert weather.point_forecast(SPOT, START, online=True)[1] == "sample"
    assert not saved and request.call_count == 2
    assert all(not item[0] and item[1] is None for item in weather._point_cache.values())


@pytest.mark.parametrize("grid", [
    {"lng": 113.0, "lat": 22.0}, {}, {"lat": 39.98}, {"lng": 115.5}, {"lat": None, "lng": 115.5},
])
def test_legacy_mismatched_grid_ignored_even_for_stale_cache(cache, monkeypatch, grid):
    saved, request = cache
    weather.forecast_details(SPOT, START)
    saved[1]["payload"]["grid_location"] = grid
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert weather.ranking_forecasts([SPOT], START) == {}
    assert weather.forecast_details(SPOT, START)[1] == "sample"
    saved[1]["updated_at"] -= weather.HOUR
    assert weather.forecast_details(SPOT, START)[1] == "sample"
    request.assert_called_once()


@pytest.mark.parametrize("rank_first", [True, False])
@pytest.mark.parametrize("gap", ["tail", "measurement", "short"])
def test_incomplete_range_does_not_block_another_complete_range(cache, rank_first, gap):
    saved, request = cache
    entry = response(64 if gap == "tail" else 65)
    if gap == "measurement":
        entry["hourly"]["cloud_cover_low"][-1] = None
    if gap == "short":
        entry["hourly"]["visibility"].pop()
    request.return_value = entry
    later = START + 4 * weather.HOUR
    if rank_first:
        assert weather.ranking_forecasts([SPOT], later) == {}
    missing, source, _ = weather.forecast_details(SPOT, later)
    assert source == "sample"
    # 此处为东灵山的实际内置坐标，示例天气取坐标处地面估高。
    station = {**SPOT, "elevation": 1161.4}
    assert missing == [weather._sample(station, later + i * weather.HOUR) for i in range(61)]
    assert weather.ranking_forecasts([SPOT], later) == {}
    rows, source, meta = weather.forecast_details(SPOT, START)
    assert source == "cache" and meta["fetched_at"] == START.isoformat()
    assert len(rows) == 61 and all(r["cloud_cover"] == 60 for r in rows)
    assert weather.ranking_forecasts([SPOT], START) == {1: (rows, START)}
    assert not saved  # 缺测的批次不覆盖数据库中既有的预报。
    request.assert_called_once()


def test_private_incomplete_response_respects_consent_and_expiry(cache, monkeypatch):
    saved, request = cache
    request.return_value = response(64)
    spot = {**SPOT, "lat": 39.98123, "is_custom": True, "name": "本机名称"}
    assert weather.point_forecast(spot, START + 4 * weather.HOUR, online=True)[1] == "sample"
    assert weather.point_forecast(spot, START, online=False)[1] == "sample"
    rows, source, _ = weather.point_forecast(spot, START, online=True)
    assert source == "cache" and all(r["cloud_cover"] == 60 for r in rows)
    assert request.call_args.args == (39.98, 115.5)
    assert "本机名称" not in str(weather._point_cache) and "39.98123" not in str(weather._point_cache)
    assert not saved and not weather._retry_after

    class Expired(Clock):
        @classmethod
        def now(cls, tz):
            return START + weather.HOUR

    monkeypatch.setattr(weather, "datetime", Expired)
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    assert weather.point_forecast(spot, START, online=True)[1] == "sample"
    request.assert_called_once()


def test_incomplete_range_keeps_previous_stale_batch_intact(cache):
    saved, request = cache
    request.return_value = response(65)
    later = START + 4 * weather.HOUR
    old, _, _ = weather.forecast_details(SPOT, later)
    saved[1]["updated_at"] -= weather.HOUR
    request.return_value = response(64)
    request.return_value["hourly"]["cloud_cover"] = [25] * 64
    assert weather.forecast(SPOT, later) == (old, "stale")
    assert weather.ranking_forecasts([SPOT], later) == {}
    rows, source, meta = weather.forecast_details(SPOT, START)
    assert source == "cache" and all(row["cloud_cover"] == 25 for row in rows)
    assert meta["fetched_at"] == START.isoformat() and saved[1]["updated_at"] == START - weather.HOUR
    assert request.call_count == 2


def test_manual_refresh_only_sends_unique_public_stations(cache, monkeypatch):
    saved, request = cache
    monkeypatch.setenv("WEATHER_CUSTOM_SPOTS", "1")
    private = {**SPOT, "lng": 114.123456, "lat": 38.123456}
    excluded = [{**private, "is_custom": marker} for marker in (True, 0, None)]
    excluded += [{**private, "id": sid} for sid in (0, -1, 1000, True)]
    excluded += [{**private, "temporary": True}, {"id": 3, "lng": 115, "lat": 37}]
    assert weather.refresh_public(excluded)["expected"] == 0
    request.assert_not_called()
    result = weather.refresh_public([SPOT, SPOT, *excluded])
    assert result == {"ready": 1, "expected": 1, "offline": False,
                      "latest": int(START.timestamp() * 1000), "issue": False}
    request.assert_called_once_with(str(SPOT["lat"]), str(SPOT["lng"]))
    assert list(saved) == [SPOT["id"]]


def test_manual_refresh_bypasses_warm_cache_and_keeps_invalid_grids(cache, monkeypatch):
    saved, request = cache
    good = {**response(), "longitude": OTHER["lng"], "latitude": OTHER["lat"]}
    request.return_value = [response(), good]
    assert len(weather.ranking_forecasts([SPOT, OTHER], START)) == 2
    previous = saved[2]
    updated = response()
    updated["hourly"]["cloud_cover"] = [27] * 61
    request.return_value = [updated, {**good, "latitude": 45}]

    class MidHour(Clock):
        @classmethod
        def now(cls, tz):
            return super().now(tz) + timedelta(minutes=32, seconds=5, milliseconds=123)

    monkeypatch.setattr(weather, "datetime", MidHour)
    result = weather.refresh_public([SPOT, OTHER])
    assert result == {"ready": 1, "expected": 2, "offline": False, "issue": True,
                      "latest": int(MidHour.now(weather.BJ).timestamp() * 1000)}
    assert saved[1]["payload"]["hours"][0]["cloud_cover"] == 27
    assert saved[2] is previous
    assert weather.refresh_public([OTHER])["ready"] == 0
    assert request.call_count == 2


def test_manual_refresh_offline_and_failure_do_not_count_old_cache(cache, monkeypatch):
    saved, request = cache
    weather.forecast_details(SPOT, START)
    previous = saved[1]
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    result = {"ready": 0, "expected": 1, "offline": True, "latest": 0, "issue": True}
    assert weather.refresh_public([SPOT]) == result
    request.assert_called_once()
    monkeypatch.delenv("WEATHER_OFFLINE")
    request.side_effect = httpx.ReadTimeout("模拟超时")
    for _ in range(2):
        assert weather.refresh_public([SPOT]) == {**result, "offline": False}
    assert saved[1] is previous and request.call_count == 2
    assert weather.forecast_details(SPOT, START)[1] == "cache"


def test_manual_refresh_shares_inflight_and_does_not_count_timeout(cache, monkeypatch):
    saved, request = cache
    weather.forecast_details(SPOT, START)
    pending = Event()
    original = weather._reserve

    @contextmanager
    def reserve(keys):
        with original(keys) as pair:
            if pair[1]:
                pending.set()
            yield pair

    monkeypatch.setattr(weather, "_reserve", reserve)
    with original([1]):
        with monkeypatch.context() as local_patch:
            local_patch.setattr(weather, "_WAIT_SECONDS", 0)
            assert weather.refresh_public([SPOT])["ready"] == 0
    pending.clear()
    with ThreadPoolExecutor(max_workers=1) as pool:
        with original([1]):
            follower = pool.submit(weather.refresh_public, [SPOT])
            assert pending.wait(2)
            weather._fetch_batch([SPOT], [START + i * weather.HOUR for i in range(61)])
        assert follower.result(timeout=2)["ready"] == 1
    assert list(saved) == [1] and request.call_count == 2
