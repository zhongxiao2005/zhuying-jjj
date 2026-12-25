"""只用临时 Edge 配置和 .invalid 合成页验证跨进程恢复，不连接风云站。"""
import asyncio
import os
import sys

import pytest
from playwright.async_api import BrowserType

from app import fy_portal as portal


@pytest.mark.skipif(sys.platform != "win32" or os.getenv("FY4B_HEADLESS_TEST") != "1",
                    reason="仅在 Windows 按需运行离线 Edge 会话恢复测试")
def test_only_parked_profile_restores_session_without_revisiting_pages(tmp_path, monkeypatch):
    profile = tmp_path / "isolated"
    profile.mkdir()
    (profile / portal._MARKER).touch()  # 旧版专用目录，没有停放标记
    parked = profile / portal._PARKED
    seed = "https://sessioncheck.invalid/seed"
    check = "https://sessioncheck.invalid/check"
    visits, restores = [], []
    launch = BrowserType.launch_persistent_context

    async def respond(route):
        url = route.request.url
        visits.append(url)
        if url not in {seed, check}:
            await route.abort()
            return
        # 仅合成站首次访问设置一个关闭浏览器即失效的布尔标志。检查页不会重设它。
        initialize = 'document.cookie = "demo=on; Path=/; Secure";' if url == seed else ""
        body = f"""<body><script>{initialize}
            document.body.textContent = document.cookie === 'demo=on' ? 'active' : 'empty';
            </script></body>"""
        await route.fulfill(content_type="text/html", body=body)

    async def offline(browser_type, **kwargs):
        assert kwargs["user_data_dir"] == profile and kwargs["headless"] is True
        assert kwargs["channel"] == "msedge" and kwargs["service_workers"] == "block"
        assert not parked.exists()  # 本次启动前必须先消费停放标记
        restores.append("--restore-last-session" in kwargs["args"])
        kwargs["args"].extend(["--disable-background-networking", "--disable-component-update",
                               "--host-resolver-rules=MAP * ~NOTFOUND"])
        context = await launch(browser_type, **kwargs, offline=True)
        context.set_default_timeout(5000)
        await context.route("**/*", respond)
        # 恢复历史页可能早于请求拦截。还要在 session 合并标签页前排除离线错误页。
        assert all(tab.url == "about:blank" for tab in context.pages)
        return context

    async def collect(pages, inbox, newest, now):
        assert not parked.exists()
        page = pages["CLM"]
        await page.goto(seed if not newest else check)
        assert await page.locator("body").inner_text() == "active"
        if newest:
            restored_pages.extend(pages.values())
        return now

    def forbidden(*args, **kwargs):
        pytest.fail("离线恢复不能调用真实登录或读取本机凭据")

    monkeypatch.setattr(BrowserType, "launch_persistent_context", offline)
    monkeypatch.setattr(portal, "_collect", collect)
    monkeypatch.setattr(portal, "_login", forbidden)
    monkeypatch.setattr(portal.fy_credentials, "read", forbidden)
    restored_pages = []

    async def run():
        async with portal.session(profile) as (fetch, alive):
            assert alive() and not visits
            assert await fetch(tmp_path, 0, 1) == 1
            assert parked.is_file()
        assert parked.is_file()
        async with portal.session(profile) as (fetch, alive):
            assert alive() and visits == [seed]
            assert await fetch(tmp_path, 1, 2) == 2
            assert parked.is_file() and all(tab.url == "about:blank" for tab in restored_pages)
            # 模拟意外结束前有页面离开空白页。下次启动必须放弃恢复，不能重放上次请求。
            await restored_pages[0].goto(check)
            assert not parked.exists()
        async with portal.session(profile):
            assert visits == [seed, check, check]
        assert restores == [False, True, False]

    asyncio.run(run())
