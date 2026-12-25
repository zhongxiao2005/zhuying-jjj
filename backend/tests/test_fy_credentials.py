"""只使用随机测试项和虚构输入。禁止访问正式条目或显示凭据输入窗口。"""
import sys
from uuid import uuid4

import pytest

from app import fy_credentials as vault


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    monkeypatch.setattr(vault, "_TARGET", "ZhuyingTest/FY4B/" + uuid4().hex)
    monkeypatch.setattr(vault, "_prompt", lambda *_: pytest.fail("禁止弹出真实凭据窗口"))


def test_repr_and_errors_do_not_include_credentials():
    credentials = vault.Credentials("synthetic-user", "synthetic-password")
    assert str(credentials) == repr(credentials) == "Credentials()"
    with pytest.raises(vault.CredentialError) as error:
        vault.Credentials(credentials.username, "invalid\0password")
    assert credentials.username not in str(error.value)
    assert "invalid" not in str(error.value)


def test_unavailable_windows_manager(monkeypatch):
    monkeypatch.setattr(vault.sys, "platform", "linux")
    for operation in (vault.read, vault.configure, vault.forget):
        with pytest.raises(vault.CredentialError, match="Windows"):
            operation()


@pytest.mark.skipif(sys.platform != "win32", reason="需要 Windows 本机凭据管理器")
def test_generic_credential_roundtrip_and_cancellation(monkeypatch):
    buffers = []

    def prompt(user, secret):
        def fill(username, password):
            buffers.extend((username, password))
            username.value, password.value = user, secret
            return 0
        monkeypatch.setattr(vault, "_prompt", fill)

    assert vault._TARGET.startswith("ZhuyingTest/FY4B/")
    assert vault.read() is None
    try:
        first = vault.Credentials("虚构用户@example.invalid", " 仅测试-🔐 ")
        prompt(first.username, first.password)
        assert vault.configure()
        assert vault.read() == first
        monkeypatch.setattr(vault, "_prompt", lambda *_: vault._CANCELLED)
        assert not vault.configure()
        prompt(" ", "无效账号")
        with pytest.raises(vault.CredentialError):
            vault.configure()
        assert vault.read() == first
        updated = vault.Credentials("测试二", "示例密码2")
        prompt(vault._TARGET + "\\" + updated.username, updated.password)
        assert vault.configure()
        assert vault.read() == updated
        assert all(not buf.value for buf in buffers)
        assert vault.forget()
        assert vault.read() is None
    finally:
        vault.forget()
    assert not vault.forget()
