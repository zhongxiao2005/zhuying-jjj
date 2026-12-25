"""项目独立的风云浏览器。登录、校验、连续取数共用同一上下文和两张产品页。"""

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl, quote, urlsplit

from playwright.async_api import Error as PlaywrightError, async_playwright

from . import fy_credentials
from .fy4b import parse_name, parse_pair


_SITE = "https://satellite.nsmc.org.cn"
_AUTH = "https://data.nsmc.org.cn"
_SIGN_IN = "/authcenter/v1/user/login"
_BASE = "/DataPortal/cn/data/"
_PRODUCTS = {"CLM": "AGRI云检测(全圆盘/标称)", "CTH": "AGRI云顶高度(全圆盘/标称)"}
_MARKER = ".zhuying-fy4b-profile"
_PARKED = ".zhuying-blank-tabs"
_DOWNLOADS_HUB = "edge://downloads-hub/"
_DAY = 86_400_000
_SAVE_SECONDS = 120
_LOGIN_MS = 12_000


class LoginRequired(RuntimeError):
    """缺少项目专用登录环境，或页面要求重新登录。"""


def _catalog(kind):
    return (f"{_SITE}{_BASE}dataset.html?dataTypeCode={kind}"
            "&instrumentTypeCode=AGRI&satelliteCode=FY4B")


def _check_page(page, filename):
    url = urlsplit(page.url)
    if url.netloc == "data.nsmc.org.cn" and url.path.startswith("/authcenter/"):
        raise LoginRequired("请重新登录风云站")
    if (url.scheme != "https" or url.netloc != "satellite.nsmc.org.cn"
            or url.path != _BASE + filename):
        raise ValueError("未到达预期的风云站页面")


def _secure_entry(location):
    """只采用官网 HTTPS 入口刚签发的跳转，绝不在 HTTP 页面填写凭据。"""
    url = urlsplit(location)
    if (url.scheme not in ("http", "https") or url.netloc != "data.nsmc.org.cn"
            or url.path != _SIGN_IN or url.fragment or not url.query):
        raise LoginRequired("请核对风云站登录入口")
    params = parse_qsl(url.query, keep_blank_values=True)
    if sorted(k for k, _ in params) != ["lk", "rd"] or not all(v for _, v in params):
        raise LoginRequired("风云站认证参数已变化")
    return url._replace(scheme="https").geturl()


async def _login_entry(context):
    # 直接跟随服务端的 302 会降级到 HTTP。仅请求一次登录入口，回跳地址固定为本项目的产品页。
    endpoint = _SITE + "/DataPortal/v1/data/user/login?newurl=" + quote(_catalog("CLM"), safe="")
    response = await context.request.get(endpoint, max_redirects=0, timeout=20_000)
    try:
        if response.status not in (302, 303, 307):
            raise RuntimeError("风云登录入口暂不可用")
        return _secure_entry(response.headers.get("location", ""))
    finally:
        await response.dispose()


async def _auth_route(route):
    # 认证期间只允许两个官方 HTTPS 站点加载资源和接收请求。
    if route.request.url.startswith((_AUTH + "/", _SITE + "/")):
        await route.fallback()
    else:
        await route.abort()


async def _fill_login(page, entry, *, interactive):
    """只识别已核对的中文登录表单。验证码由用户在官方页面完成。"""
    if page.url != entry or not entry.startswith(_AUTH + _SIGN_IN + "?"):
        return
    account = await page.query_selector('input#inputUserNameCN[type="text"]:visible')
    password = await page.query_selector('input#inputPasswordCN[type="password"]:visible')
    if not account or not password:
        return
    challenge = page.locator('#inputValidateCodeCN:visible, .u-validate-code-img:visible')
    if not interactive and await challenge.count():
        raise LoginRequired("需要在专用窗口完成验证码")
    # 先固定原文档的元素，再复核 URL。跳转后旧元素会失效，不会把密码填到新页面。
    if page.url != entry or await account.input_value() or await password.input_value():
        return
    try:
        credentials = fy_credentials.read()
    except fy_credentials.CredentialError:
        credentials = None
    if not credentials:
        if not interactive:
            raise LoginRequired("请在专用窗口登录")
        return
    try:
        await account.fill(credentials.username, timeout=3000)
        if page.url != entry:
            return
        await password.fill(credentials.password, timeout=3000)
    finally:
        del credentials
    if page.url != entry:
        return
    if await challenge.count():
        if interactive:
            code = page.locator("#inputValidateCodeCN:visible")
            if await code.count() == 1:
                await code.focus()
            return
        raise LoginRequired("请完成登录验证")
    button = page.get_by_role("button", name="登录", exact=True)
    if await button.count() == 1 and page.url == entry and not interactive:
        await button.click(timeout=3000)


@asynccontextmanager
async def _browser(profile, *, interactive=False, downloads=False):
    # 仅手动初始化可在空目录中建立专用标志。不复用已有的通用浏览器目录。
    marker = profile / _MARKER
    if profile.is_symlink() or profile.is_junction() or marker.is_symlink():
        raise LoginRequired("风云站专用目录不能使用链接")
    if interactive and not marker.is_file():
        profile.mkdir(mode=0o700, parents=True, exist_ok=True)
        if any(profile.iterdir()):
            raise LoginRequired("请指定空的风云站专用目录")
        marker.touch(exist_ok=False)
    if not marker.is_file():
        raise LoginRequired("请先手动登录风云站")
    # 只恢复本程序已停在空白页的专用浏览器。旧版及采集中途崩溃时不重载历史页面。
    parked = profile / _PARKED
    restore = sys.platform == "win32" and parked.is_file() and not parked.is_symlink()
    parked.unlink(missing_ok=True)
    async with async_playwright() as pw:
        context = await pw.chromium.launch_persistent_context(
            user_data_dir=profile, headless=not interactive, accept_downloads=downloads,
            channel="msedge" if sys.platform == "win32" else None,
            args=["--restore-last-session"] if restore else [],
            service_workers="block",
            viewport={"width": 1550, "height": 960},
        )
        try:
            yield context
        finally:
            await asyncio.wait_for(context.close(), timeout=15)


def _link(page, name):
    return page.get_by_role("link", name=name, exact=True)


async def _signed_in(page, filename):
    _check_page(page, filename)
    try:
        # 导航区的“登录”在用户信息加载期间也会短暂出现。
        await _link(page, "退出").wait_for(state="visible", timeout=_LOGIN_MS)
    except PlaywrightError:
        _check_page(page, filename)
        if await _link(page, "登录").is_visible():
            raise LoginRequired("风云站登录已失效") from None
        raise
    _check_page(page, filename)


async def _wait_portal(context):
    # 统一认证可能在同一页返回首页，也可能另开标签。只认可官方数据站可见的退出按钮。
    while context.pages:
        for tab in context.pages:
            if not tab.url.startswith(_SITE + "/"):
                continue
            try:
                if await _link(tab, "退出").is_visible() and tab.url.startswith(_SITE + "/"):
                    return tab
            except PlaywrightError:
                continue  # 页签刚完成跳转
        await asyncio.sleep(.8)
    raise LoginRequired("登录窗口已关闭")


async def _authorize(context, page, *, interactive):
    entry = await _login_entry(context)
    await page.route("**/*", _auth_route)
    try:
        await page.goto(entry, wait_until="load")
        # 统一认证已有有效会话时可直接回到产品页，无需读取 Windows 凭据。
        await _fill_login(page, entry, interactive=interactive)
        try:
            return await asyncio.wait_for(_wait_portal(context), timeout=300 if interactive else 15)
        except TimeoutError:
            if interactive or page.url == entry:
                raise LoginRequired("请在专用窗口完成验证") from None
            raise RuntimeError("等待风云站返回超时") from None
    finally:
        await page.unroute("**/*", _auth_route)


async def _login(context, *, interactive=True):
    page = next((p for p in context.pages if p.url != _DOWNLOADS_HUB), None) or await context.new_page()
    # 慢加载或统一认证回跳期间可能短暂出现“登录”，先独立复核一次产品页。
    await page.goto(_catalog("CLM"), wait_until="domcontentloaded")
    try:
        await _signed_in(page, "dataset.html")
        return page
    except LoginRequired:
        pass
    signed = await _authorize(context, page, interactive=interactive)
    await signed.goto(_catalog("CLM"), wait_until="domcontentloaded")
    await _signed_in(signed, "dataset.html")
    return signed


async def _minimize(context, page):
    # 只对当前项目专用窗口操作，不枚举系统窗口或模拟键盘。
    session = await context.new_cdp_session(page)
    try:
        window = await session.send("Browser.getWindowForTarget")
        await session.send("Browser.setWindowBounds", {
            "windowId": window["windowId"], "bounds": {"windowState": "minimized"},
        })
    finally:
        await session.detach()


@asynccontextmanager
async def session(profile: Path, *, interactive=False):
    parked = profile / _PARKED
    async with _browser(profile, interactive=interactive, downloads=True) as context:
        if interactive:
            first = await _login(context)
        else:
            first = next((p for p in context.pages if p.url != _DOWNLOADS_HUB), None) or await context.new_page()
        for page in list(context.pages):
            if page != first and page.url != _DOWNLOADS_HUB:
                await asyncio.wait_for(page.close(), timeout=5)
        pages = {"CLM": first, "CTH": await context.new_page()}
        crashed = asyncio.Event()

        def clear_parked(*_):
            parked.unlink(missing_ok=True)

        async def park():
            # 共用原来的浏览器和产品页。空闲时不让官网定时器或下一次恢复重放检索。
            # Edge 下载面板也会出现在 pages 里，对它执行 close 会一直等待。
            for tab in pages.values():
                if tab.url != "about:blank":
                    await tab.goto("about:blank", wait_until="commit", timeout=5000)
            if context.pages and all(tab.url in ("about:blank", _DOWNLOADS_HUB) for tab in context.pages):
                parked.touch()

        context.on("page", clear_parked)
        for page in pages.values():
            page.on("crash", lambda _: crashed.set())
            page.on("framenavigated", clear_parked)
        if interactive:
            await _minimize(context, first)
        await park()

        async def fetch(inbox, newest, now):
            clear_parked()
            try:
                return await asyncio.wait_for(_collect(pages, inbox, newest, now), timeout=360)
            except LoginRequired:
                raise
            except Exception:
                raise RuntimeError("风云站检索、下载或文件校验失败") from None
            finally:
                try:
                    await park()
                except (PlaywrightError, OSError):
                    clear_parked()

        yield fetch, lambda: not crashed.is_set() and all(not page.is_closed() for page in pages.values())


async def _files(page, kind):
    await page.goto(_catalog(kind), wait_until="domcontentloaded")
    await _signed_in(page, "dataset.html")
    product = page.get_by_role("row").filter(has_text=_PRODUCTS[kind]).filter(has_text="4000M")
    await product.get_by_title("检索", exact=True).click()
    await page.wait_for_url(_SITE + _BASE + "detail.html", wait_until="domcontentloaded")
    await _signed_in(page, "detail.html")
    # 用可见产品名称区分表头全选框和产品复选框。
    selected = page.get_by_role("checkbox", name=_PRODUCTS[kind], exact=True)
    await selected.wait_for(state="visible")
    if not await selected.is_checked():
        raise ValueError("未选中预期产品")
    await page.get_by_role("button", name="查看文件列表", exact=True).click()
    # 官网有时先列出文件名和大小，随后才开放单文件下载。
    # 只在两张表均已出现可见下载入口的时次中取交集。
    rows = (page.get_by_role("row").filter(has_text="(UTC)").filter(has_text="FY4B-")
            .filter(has=page.locator("td:last-child a:visible")))
    await rows.first.wait_for(state="visible")
    files = {}
    for text in await rows.locator("td").all_inner_texts():
        name = text.strip()
        parsed = parse_name(name)
        if parsed and parsed[0] == kind:
            files[parsed[1]] = name
    if not files:
        raise ValueError("未找到对应的全圆盘文件")
    return files


async def _download(page, name, directory):
    await _signed_in(page, "detail.html")
    row = page.get_by_role("row").filter(has_text=name).filter(has_text="(UTC)")
    button = row.locator("td:last-child a")
    if await button.count() != 1:
        raise ValueError("未唯一定位到单文件下载入口")
    async with page.expect_download(timeout=45_000) as download:
        await button.click()
    file = await download.value
    # 长驻上下文不会自动清理下载暂存件。save_as 成功后也要释放原件。
    try:
        if file.suggested_filename != name:
            raise ValueError("下载文件名不匹配")
        await asyncio.wait_for(file.save_as(directory / name), timeout=_SAVE_SECONDS)
    except (TimeoutError, asyncio.CancelledError):
        await asyncio.wait_for(file.cancel(), timeout=5)
        raise
    finally:
        try:
            await asyncio.wait_for(file.delete(), timeout=10)
        except (PlaywrightError, TimeoutError, OSError):
            pass  # 已另存的原件仍可校验，浏览器退出时也会清理其暂存目录。


async def _collect(pages, inbox, newest, now):
    # 仅在已获授权的检索中恢复一次，绝不重放下载或在心跳时自动尝试密码。
    try:
        files = {kind: await _files(pages[kind], kind) for kind in _PRODUCTS}
    except LoginRequired:
        await _login(pages["CLM"].context, interactive=False)
        files = {kind: await _files(pages[kind], kind) for kind in _PRODUCTS}
    common = files["CLM"].keys() & files["CTH"].keys()
    recent = [t for t in common if now - _DAY < t <= now]
    if not recent:
        raise ValueError("近 24 小时没有可用的共同观测")
    stamp = max(recent)
    if stamp <= newest:
        return newest
    names = [files[kind][stamp] for kind in _PRODUCTS]
    inbox.mkdir(parents=True, exist_ok=True)
    target = inbox / str(stamp)
    if target.is_symlink() or target.is_junction():
        raise ValueError("风云原件目录不能使用链接")
    if target.is_dir():
        return parse_pair(*(target / name for name in names))["t"]
    # 只发布完整配对。临时目录和目标目录处于同一文件系统。
    with TemporaryDirectory(dir=inbox, prefix=".incoming-") as temp:
        pair = Path(temp) / "pair"
        pair.mkdir()
        for page, name in zip(pages.values(), names, strict=True):
            await _download(page, name, pair)
        if parse_pair(*(pair / name for name in names))["t"] != stamp:
            raise ValueError("风云文件时次不符")
        pair.rename(target)
    return stamp
