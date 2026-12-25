"""仅使用模拟响应、虚构账号和离线 Edge，不接触日常浏览器资料。"""
import asyncio
import os
from unittest.mock import AsyncMock, Mock

import pytest

from app import fy_credentials as vault, fy_portal as portal


ENTRY = "https://data.nsmc.org.cn/authcenter/v1/user/login?lk=mock&rd=mock"


@pytest.mark.parametrize("url", [
    ENTRY.replace("data.nsmc.org.cn", "data.nsmc.org.cn.example.invalid"),
    ENTRY.replace("data.nsmc.org.cn", "someone@data.nsmc.org.cn"),
    ENTRY.replace("https:", "file:"), ENTRY.replace("login?", "login/other?"),
    ENTRY + "&rd=second", ENTRY + "#unknown", ENTRY.split("?")[0],
])
def test_unexpected_login_destination_rejected(url):
    with pytest.raises(portal.LoginRequired):
        portal._secure_entry(url)


def test_downgrade_not_followed():
    reply = Mock(status=302, headers={"location": ENTRY.replace("https:", "http:")}, dispose=AsyncMock())
    context = Mock()
    context.request.get = AsyncMock(return_value=reply)
    assert asyncio.run(portal._login_entry(context)) == ENTRY
    assert context.request.get.await_args.kwargs["max_redirects"] == 0
    assert context.request.get.await_args.args[0].startswith("https://satellite.nsmc.org.cn/")
    reply.dispose.assert_awaited_once()


@pytest.mark.skipif(os.getenv("FY4B_HEADLESS_TEST") != "1", reason="按需运行离线登录测试")
def test_saved_login_and_challenge_in_isolated_browser(monkeypatch):
    creds = vault.Credentials("sample@example.invalid", "fake-password")
    read = Mock(return_value=creds)
    monkeypatch.setattr(vault, "read", read)
    monkeypatch.setattr(portal, "_login_entry", AsyncMock(return_value=ENTRY))
    catalog = portal._catalog("CLM")
    page_kind = "captcha"
    submissions = []
    blocked = []

    async def offline(route):
        req = route.request
        if req.url == ENTRY and req.method == "GET":
            if page_kind == "sso":
                # HTTP 302 的后续请求不经过 Playwright 的路由，离线用网页跳转模拟回站。
                return await route.fulfill(content_type="text/html",
                                           body=f"<script>setTimeout(() => location.href='{catalog}', 80)</script>")
            challenge = '<input id="inputValidateCodeCN" type="text">' if page_kind == "captcha" else ""
            body = f"""<input type="text" id="inputUserNameCN">
                <input type="password" id="inputPasswordCN">{challenge}
                <button type="submit" onclick="location.href='{catalog}'">登录</button>"""
        elif req.url == catalog and req.method == "GET":
            submissions.append(page_kind)
            body = '<a href="#">退出</a>'
        else:
            blocked.append(req.method)
            return await route.abort()
        await route.fulfill(content_type="text/html; charset=utf-8", body=body)

    async def run():
        nonlocal page_kind
        async with portal.async_playwright() as pw:
            browser = await pw.chromium.launch(
                channel="msedge" if portal.sys.platform == "win32" else None, headless=True,
                args=["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"])
            try:
                context = await browser.new_context(offline=True, service_workers="block")
                await context.route("**/*", offline)
                page = await context.new_page()
                page.set_default_timeout(4000)
                # 隐藏窗口发现验证码，不读凭据，不输入，不提交。
                with pytest.raises(portal.LoginRequired):
                    await portal._authorize(context, page, interactive=False)
                read.assert_not_called()
                assert not submissions
                # 用户主动打开后，只填账号密码，焦点停在验证码框。
                await portal._fill_login(page, ENTRY, interactive=True)
                assert await page.locator("#inputUserNameCN").input_value() == creds.username
                assert await page.locator("#inputPasswordCN").input_value() == creds.password
                assert await page.locator("#inputValidateCodeCN:focus").count() == 1
                assert not submissions
                read.reset_mock()
                await portal._fill_login(page, ENTRY, interactive=True)
                read.assert_not_called()  # 不覆盖已经填写的表单
                page_kind = "sso"
                await portal._authorize(context, page, interactive=False)
                read.assert_not_called()
                assert submissions == ["sso"]
                page_kind = "no_challenge"
                await portal._authorize(context, page, interactive=False)
                read.assert_called_once()
                assert submissions == ["sso", "no_challenge"]
                read.side_effect = vault.CredentialError("测试不可用")
                with pytest.raises(portal.LoginRequired):
                    await portal._authorize(context, page, interactive=False)
                assert not blocked and submissions == ["sso", "no_challenge"]
            finally:
                await browser.close()

    asyncio.run(asyncio.wait_for(run(), timeout=25))
