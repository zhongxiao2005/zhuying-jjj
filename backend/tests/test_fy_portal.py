"""离线模拟。在设置 FY4B_HEADLESS_TEST=1 时另跑隔离浏览器测试，不访问真实风云站。"""

import asyncio
from datetime import UTC, datetime, timedelta
import os
from unittest.mock import AsyncMock, MagicMock, Mock, PropertyMock

import pytest

from app import fy_portal as portal


T = int(datetime(2026, 12, 23, 7, tzinfo=UTC).timestamp()) * 1000
STEP = 900_000


@pytest.fixture(autouse=True)
def isolate_authorization(monkeypatch):
    # 登录入口的请求独立于页面路由，离线测试不能命中真实登录服务或凭据管理器。
    monkeypatch.setattr(portal, "_login_entry", AsyncMock(side_effect=portal.LoginRequired("离线测试")))
    monkeypatch.setattr(portal.fy_credentials, "read", Mock(side_effect=AssertionError("禁用正式凭据")))


def fetch_latest(profile, inbox, newest, now):
    async def check():
        async with portal.session(profile) as (fetch, alive):
            return await fetch(inbox, newest, now)
    return asyncio.run(check())


def name(kind, stamp=T):
    start = datetime.fromtimestamp(stamp // 1000, UTC)
    stop = start + timedelta(seconds=899)
    return (f"FY4B-_AGRI--_N_DISK_1050E_L2-_{kind}-_MULT_NOM_"
            f"{start:%Y%m%d%H%M%S}_{stop:%Y%m%d%H%M%S}_4000M_V0001.NC")


@pytest.fixture
def browser(monkeypatch):
    pw = MagicMock()
    monkeypatch.setattr(portal, "async_playwright", pw)
    context = MagicMock(pages=[], new_page=AsyncMock(), close=AsyncMock())
    launch = AsyncMock(return_value=context)
    pw.return_value.__aenter__.return_value.chromium.launch_persistent_context = launch
    return launch


def fake_page(kind):
    page = MagicMock(url="about:blank", goto=AsyncMock(), wait_for_url=AsyncMock())
    page.goto.side_effect = lambda url, **kw: setattr(page, "url", url)
    page.get_by_role.return_value = MagicMock(wait_for=AsyncMock(), is_visible=AsyncMock(),
                                             is_checked=AsyncMock(return_value=True), click=AsyncMock())
    row = page.get_by_role.return_value.filter.return_value
    row.filter.return_value = row
    row.get_by_title.return_value.click = AsyncMock(side_effect=lambda: setattr(
        page, "url", "https://satellite.nsmc.org.cn/DataPortal/cn/data/detail.html"))
    row.first.wait_for = AsyncMock()
    cells = row.locator.return_value = MagicMock(count=AsyncMock(return_value=1),
                                                all_inner_texts=AsyncMock(), click=AsyncMock())
    # 两张目录只在当前及过去时次配齐，另有未来时次、异星、异常路径及无关列。
    cells.all_inner_texts.return_value = [
        "2026-12-23 07:00:02 (UTC)", name(kind, T - STEP), name(kind), name(kind, T + 2 * STEP),
        name(kind, T + STEP).replace("1050E", "1330E"), "../" + name(kind, T + STEP),
    ]
    if kind == "CLM":
        cells.all_inner_texts.return_value.append(name(kind, T + STEP))
    download = MagicMock(save_as=AsyncMock(), cancel=AsyncMock(), delete=AsyncMock())
    event = page.expect_download.return_value.__aenter__.return_value
    type(event).value = PropertyMock(side_effect=AsyncMock(return_value=download))
    download.suggested_filename = name(kind)
    download.save_as.side_effect = lambda path: path.write_bytes(kind.encode())
    return page, cells, download


@pytest.fixture
def job(browser, tmp_path, monkeypatch):
    profile, inbox = tmp_path / "profile", tmp_path / "inbox"
    profile.mkdir()
    (profile / portal._MARKER).touch()
    first, second = fake_page("CLM"), fake_page("CTH")
    first[0].context = second[0].context = browser.return_value
    browser.return_value.pages = [first[0]]
    browser.return_value.new_page.side_effect = [second[0]]

    def check(clm, cth):
        assert (clm.name, cth.name) == (name("CLM"), name("CTH"))
        assert (clm.read_bytes(), cth.read_bytes()) == (b"CLM", b"CTH")
        assert not (inbox / str(T)).exists()
        return {"t": T}

    monkeypatch.setattr(portal, "parse_pair", Mock(side_effect=check))
    return profile, inbox, first, second


def test_latest_common_scan_only_after_validation(job, browser):
    profile, inbox, first, second = job
    saved = []
    for kind, (_, _, download) in zip(("CLM", "CTH"), (first, second)):
        def save(path, k=kind):
            assert not (inbox / str(T)).exists()
            saved.append(k)
            path.write_bytes(k.encode())
        download.save_as.side_effect = save
    assert fetch_latest(profile, inbox, T - STEP, T + STEP) == T
    assert saved == ["CLM", "CTH"]
    assert {p.name for p in (inbox / str(T)).iterdir()} == {name("CLM"), name("CTH")}
    portal.parse_pair.assert_called_once()
    assert browser.call_args.kwargs["headless"] is True
    assert browser.call_args.kwargs["user_data_dir"] == profile
    browser.return_value.close.assert_called_once()
    for page, cells, _ in (first, second):
        assert page.goto.call_args_list[0].args[0].startswith("https://satellite.nsmc.org.cn/")
        cells.click.assert_called_once()
        assert page.get_by_role.return_value.filter.return_value.locator.call_args.args == (
            "td:last-child a",)


@pytest.mark.parametrize("newest", [T, T + STEP])
def test_unchanged_or_older_result_never_redownloads(job, newest):
    profile, inbox, first, second = job
    assert fetch_latest(profile, inbox, newest, T + STEP) == newest
    for page, _, _ in (first, second):
        page.expect_download.assert_not_called()
    assert not inbox.exists()


@pytest.mark.parametrize("stale", [True, False])
def test_no_valid_pair_not_mistaken_for_success(job, stale):
    profile, inbox, first, second = job
    now = T + 2 * STEP + portal._DAY
    if not stale:
        second[1].all_inner_texts.return_value = [name("CTH", T - 2 * STEP)]
        now = T + STEP
    with pytest.raises(RuntimeError):
        fetch_latest(profile, inbox, T - STEP, now)
    for page, _, _ in (first, second):
        page.expect_download.assert_not_called()
    assert not inbox.exists()


def test_unselected_product_does_not_fetch_entire_catalog(job):
    profile, inbox, (page, _, _), _ = job
    page.get_by_role.return_value.is_checked.return_value = False
    with pytest.raises(RuntimeError):
        fetch_latest(profile, inbox, 0, T)
    page.get_by_role.assert_any_call("checkbox", name="AGRI云检测(全圆盘/标称)", exact=True)
    page.expect_download.assert_not_called()
    assert not inbox.exists()


def test_timeout_cancels_stalled_transfer_without_publishing(job, monkeypatch):
    profile, inbox, (_, _, file), second = job
    monkeypatch.setattr(portal, "_SAVE_SECONDS", 0.03)

    async def stalled(path):
        path.write_bytes(b"partial")
        await asyncio.Event().wait()

    file.save_as.side_effect = stalled
    with pytest.raises(RuntimeError):
        fetch_latest(profile, inbox, 0, T)
    file.cancel.assert_awaited_once()
    file.save_as.assert_awaited_once()
    second[0].expect_download.assert_not_called()
    assert not list(inbox.iterdir())


def test_existing_pair_is_checked_without_changing_files(job):
    profile, inbox, first, second = job
    target = inbox / str(T)
    target.mkdir(parents=True)
    for kind in ("CLM", "CTH"):
        (target / name(kind)).write_bytes(b"previous")
    portal.parse_pair.side_effect = lambda *files: {"t": T}
    assert fetch_latest(profile, inbox, 0, T) == T
    portal.parse_pair.assert_called_once_with(target / name("CLM"), target / name("CTH"))
    assert [p.read_bytes() for p in target.iterdir()] == [b"previous", b"previous"]
    for page, _, _ in (first, second):
        page.expect_download.assert_not_called()


@pytest.mark.parametrize("reason", ["wrong-name", "partial", "invalid", "duplicate", "mismatch"])
def test_partial_or_wrong_pair_not_published(job, browser, reason):
    profile, inbox, _, (_, cells, download) = job
    if reason == "wrong-name":
        download.suggested_filename = name("CTH", T - STEP)
    elif reason == "partial":
        download.save_as.side_effect = portal.PlaywrightError("private query details")
    elif reason == "invalid":
        portal.parse_pair.side_effect = ValueError("private query details")
    elif reason == "duplicate":
        cells.count.return_value = 2
    else:
        portal.parse_pair.side_effect = lambda *args: {"t": T + STEP}
    with pytest.raises(RuntimeError) as error:
        fetch_latest(profile, inbox, 0, T)
    assert "private query details" not in str(error.value)
    assert not list(inbox.iterdir())
    browser.return_value.close.assert_called_once()


def test_missing_or_ordinary_profile_never_launched(tmp_path, browser):
    with pytest.raises(portal.LoginRequired):
        fetch_latest(tmp_path / "missing", tmp_path / "inbox", 0, T)
    (tmp_path / "unrelated").touch()
    with pytest.raises(portal.LoginRequired):
        asyncio.run(portal.session(tmp_path, interactive=True).__aenter__())
    assert not (tmp_path / portal._MARKER).exists()
    browser.assert_not_called()


def test_expired_session_stops_before_download(job, browser):
    profile, inbox, (page, _, _), _ = job
    page.get_by_role.return_value.wait_for.side_effect = portal.PlaywrightError("login")
    page.get_by_role.return_value.is_visible.return_value = True
    with pytest.raises(portal.LoginRequired):
        fetch_latest(profile, inbox, 0, T)
    page.expect_download.assert_not_called()
    assert browser.call_args.kwargs["headless"] is True
    browser.return_value.close.assert_called_once()


def test_refresh_signin_once_only_before_download(job, monkeypatch):
    profile, inbox, (first, _, _), second = job
    sign_in = AsyncMock()
    monkeypatch.setattr(portal, "_login", sign_in)
    files = portal._files
    failed = False

    async def once(page, kind):
        nonlocal failed
        if kind == "CTH" and not failed:
            failed = True
            raise portal.LoginRequired()
        return await files(page, kind)

    monkeypatch.setattr(portal, "_files", once)
    assert fetch_latest(profile, inbox, 0, T) == T
    sign_in.assert_awaited_once_with(first.context, interactive=False)
    for page in [first, second[0]]:
        page.expect_download.assert_called_once()


def test_no_second_attempt_after_failed_signin(job, monkeypatch):
    profile, inbox, (page, _, _), _ = job
    sign_in = AsyncMock()
    monkeypatch.setattr(portal, "_login", sign_in)
    monkeypatch.setattr(portal, "_files", AsyncMock(side_effect=portal.LoginRequired()))
    with pytest.raises(portal.LoginRequired):
        fetch_latest(profile, inbox, 0, T)
    sign_in.assert_awaited_once()
    assert portal._files.await_count == 2
    page.expect_download.assert_not_called()


def test_mid_transfer_login_does_not_replay_download(job, monkeypatch):
    profile, inbox, (page, _, first), _ = job
    sign_in = AsyncMock()
    monkeypatch.setattr(portal, "_login", sign_in)
    original = portal._download

    async def download(tab, filename, directory):
        if tab is page:
            return await original(tab, filename, directory)
        raise portal.LoginRequired()

    monkeypatch.setattr(portal, "_download", download)
    with pytest.raises(portal.LoginRequired):
        fetch_latest(profile, inbox, 0, T)
    first.save_as.assert_awaited_once()
    sign_in.assert_not_awaited()
    assert not list(inbox.iterdir())


def test_manual_login_retains_original_context_and_verified_tab(tmp_path, browser, monkeypatch):
    page, _, _ = fake_page("CLM")
    home, _, _ = fake_page("CLM")
    home.url = "https://satellite.nsmc.org.cn/DataPortal/cn/home.html"
    page.close = AsyncMock()
    visible = browser.return_value
    visible.pages = [page, home]
    page.close.side_effect = lambda: visible.pages.remove(page)
    page.route, page.unroute = AsyncMock(), AsyncMock()
    monkeypatch.setattr(portal, "_login_entry", AsyncMock(return_value="https://data.nsmc.org.cn/authcenter/v1/user/login?lk=a&rd=b"))
    monkeypatch.setattr(portal, "_fill_login", AsyncMock())
    visible.new_page.return_value = fake_page("CTH")[0]
    visible.new_cdp_session = AsyncMock()
    agent = visible.new_cdp_session.return_value
    agent.send.return_value = {"windowId": 73}
    page.get_by_role.return_value.wait_for.side_effect = portal.PlaywrightError("signed out")
    page.get_by_role.return_value.is_visible.side_effect = [True, False]
    home.get_by_role.return_value.is_visible.return_value = True
    profile = tmp_path / "separate"

    async def check():
        async with portal.session(profile, interactive=True):
            visible.close.assert_not_called()
            assert [call.args[0] for call in home.goto.await_args_list] == [portal._catalog("CLM"), "about:blank"]
            assert (profile / portal._PARKED).is_file()
            visible.new_cdp_session.assert_awaited_once_with(home)
            agent.send.assert_any_await("Browser.setWindowBounds", {
                "windowId": 73, "bounds": {"windowState": "minimized"}})
            agent.detach.assert_awaited_once()
            page.close.assert_awaited_once()

    asyncio.run(check())
    assert [call.kwargs["headless"] for call in browser.call_args_list] == [False]
    assert browser.call_args.kwargs["user_data_dir"] == profile
    assert browser.call_args.kwargs["accept_downloads"] is True
    assert (profile / portal._MARKER).is_file()
    portal._fill_login.assert_awaited_once()
    home.get_by_role.return_value.is_visible.assert_awaited_once()
    visible.close.assert_awaited_once()


@pytest.mark.skipif(os.getenv("FY4B_HEADLESS_TEST") != "1", reason="按需运行专用无头浏览器测试")
def test_offline_headless_download_and_expiry(tmp_path, monkeypatch):
    """本地生成页面和两份合成 NetCDF。浏览器离线，所有请求均由内存路由截获。"""
    from base64 import b64encode
    from playwright.async_api import BrowserType
    from test_fy4b import make_product
    from app.routers import fy_clouds

    stamp = T - STEP  # 与 test_fy4b 的合成扫描对应
    profile, inbox = tmp_path / "isolated", tmp_path / "inbox"
    profile.mkdir()
    (profile / portal._MARKER).touch()
    products = {}
    for kind in ("CLM", "CTH"):
        path = tmp_path / name(kind, stamp)
        make_product(path, kind)
        products[kind] = b64encode(path.read_bytes()).decode("ascii")

    logged_in = True
    detail = "https://satellite.nsmc.org.cn/DataPortal/cn/data/detail.html"
    requested = []
    active = {}

    async def respond(route):
        url = route.request.url
        page = route.request.frame.page
        nav = '<a href="#">退出</a>' if logged_in else '<a href="#">登录</a>'
        if url in (portal._catalog("CLM"), portal._catalog("CTH")):
            kind = "CLM" if "dataTypeCode=CLM" in url else "CTH"
            active[page] = kind
            body = f"""<table><tr><td>{portal._PRODUCTS[kind]}</td><td>4000M</td>
                       <td><a title="检索" href="{detail}">查</a></td></tr></table>"""
        elif url == detail:
            kind = active[page]
            requested.append(kind)
            filename = name(kind, stamp)
            body = f"""
                <select hidden><option>{portal._PRODUCTS[kind]}</option></select>
                <input type="checkbox" aria-label="全部产品">
                <label><input type="checkbox" checked>{portal._PRODUCTS[kind]}</label>
                <button onclick="document.getElementById('files').hidden=false">查看文件列表</button>
                <table id="files" hidden>
                <tr><td>{name(kind,T+STEP)}</td><td>07:15:02 (UTC)</td><td></td></tr>
                <tr><td>{name(kind,T)}</td><td>07:00:02 (UTC)</td><td><a hidden>未开放下载</a></td></tr>
                <tr><td>{filename}</td>
                <td>2026-12-23 06:45:02 (UTC)</td>
                <td><a download="{filename}" href="data:application/octet-stream;base64,{products[kind]}">下载</a></td>
                </tr><tr><td>{filename}</td></tr></table>"""
        else:
            await route.abort()
            return
        await route.fulfill(content_type="text/html; charset=utf-8", body=nav + body)

    launch = BrowserType.launch_persistent_context

    launches = []
    async def offline(browser_type, **kwargs):
        assert kwargs["user_data_dir"] == profile and kwargs["headless"] is False
        launches.append(profile)
        kwargs["headless"] = True
        kwargs["args"].extend(["--disable-background-networking", "--disable-component-update",
                               "--host-resolver-rules=MAP * ~NOTFOUND"])
        context = await launch(browser_type, **kwargs, offline=True)
        context.set_default_timeout(5000)
        await context.route("**/*", respond)
        return context

    monkeypatch.setattr(BrowserType, "launch_persistent_context", offline)
    monkeypatch.setattr(portal, "_LOGIN_MS", 1500)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)
    monkeypatch.setattr(fy_clouds, "now_ms", lambda: T+STEP)
    cache = fy_clouds.FyCache(tmp_path, profile)
    (tmp_path / fy_clouds.fy_session.ENABLED).touch()
    monkeypatch.setattr(portal, "_minimize", AsyncMock())

    async def check():
        nonlocal logged_in
        async with portal.session(profile, interactive=True) as (fetch, alive):
            assert alive()
            latest = await fetch(inbox, 0, T + STEP)
            assert latest == stamp
            assert requested == ["CLM", "CTH"]
            for kind in products:
                filename = name(kind, stamp)
                assert (inbox / str(stamp) / filename).read_bytes() == (tmp_path / filename).read_bytes()
            await cache.tick(T+STEP, fetch)
            assert cache.status == "ok" and not (inbox / str(stamp)).exists()
            # API 重建仅恢复文件，不会创建第二个浏览器或抢走登录会话。
            api = fy_clouds.FyCache(tmp_path, profile)
            api.restore(T+STEP)
            assert api.snapshot()["frames"][0]["t"] == stamp
            assert api.get(stamp)["mask"] == [3] * (168*160)
            assert requested == ["CLM", "CTH"] * 2
            assert len(active) == 2 and alive()
            logged_in = False
            await cache.tick(T + STEP + 1, fetch)
            assert cache.status == "login" and cache.get(stamp)
            assert requested == ["CLM", "CTH"] * 2
        assert launches == [profile]

    asyncio.run(check())
