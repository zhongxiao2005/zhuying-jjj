"""风云站专用的 Windows 通用凭据。只操作当前用户、本机、给定的单个条目。"""
import ctypes as ct
from ctypes import wintypes as win
from dataclasses import dataclass, field
import sys


_TARGET = "Zhuying/FY4B/NSMC"
_GENERIC = 1
_PERSIST_LOCAL_MACHINE = 2
_NOT_FOUND = 1168
_CANCELLED = 1223


class CredentialError(RuntimeError):
    """可以直接提示用户的错误，不附带原始输入。"""


@dataclass(frozen=True, slots=True)
class Credentials:
    username: str = field(repr=False)
    password: str = field(repr=False)

    def __post_init__(self):
        if (not self.username.strip() or not self.password
                or "\0" in self.username or "\0" in self.password):
            raise CredentialError("风云账号或密码为空或无效，请重新设置。")


class _Credential(ct.Structure):
    _fields_ = [
        ("Flags", win.DWORD), ("Type", win.DWORD), ("TargetName", win.LPWSTR),
        ("Comment", win.LPWSTR), ("LastWritten", win.FILETIME),
        ("CredentialBlobSize", win.DWORD), ("CredentialBlob", ct.c_void_p),
        ("Persist", win.DWORD), ("AttributeCount", win.DWORD), ("Attributes", ct.c_void_p),
        ("TargetAlias", win.LPWSTR), ("UserName", win.LPWSTR),
    ]


class _UIInfo(ct.Structure):
    _fields_ = [
        ("cbSize", win.DWORD), ("hwndParent", win.HWND), ("pszMessageText", win.LPCWSTR),
        ("pszCaptionText", win.LPCWSTR), ("hbmBanner", win.HBITMAP),
    ]


def _dll(name):
    if sys.platform != "win32":
        raise CredentialError("风云凭据保存仅支持 Windows，可继续手动登录。")
    try:
        return ct.WinDLL(name, use_last_error=True, winmode=0x800)  # 仅从 System32 加载
    except OSError:
        raise CredentialError("Windows 凭据管理器不可用，请检查系统设置或手动登录。") from None


def _api():
    api = _dll("advapi32.dll")
    ref = ct.POINTER(_Credential)
    api.CredWriteW.argtypes = [ref, win.DWORD]
    api.CredReadW.argtypes = [win.LPCWSTR, win.DWORD, win.DWORD, ct.POINTER(ref)]
    api.CredDeleteW.argtypes = [win.LPCWSTR, win.DWORD, win.DWORD]
    api.CredFree.argtypes = [ct.c_void_p]
    api.CredFree.restype = None
    return api


def read() -> Credentials | None:
    api = _api()
    ptr = ct.POINTER(_Credential)()
    if not api.CredReadW(_TARGET, _GENERIC, 0, ct.byref(ptr)):
        if ct.get_last_error() == _NOT_FOUND:
            return None
        raise CredentialError("无法读取本机风云凭据，可改用手动登录。")
    record = ptr.contents
    size = record.CredentialBlobSize
    try:
        if not record.CredentialBlob or not size or size % 2 or size > 2560:
            raise CredentialError("本机风云凭据格式异常，请重新设置。")
        return Credentials(record.UserName or "", ct.wstring_at(record.CredentialBlob, size // 2))
    finally:
        if record.CredentialBlob:
            ct.memset(record.CredentialBlob, 0, size)
        api.CredFree(ptr)


def _prompt(username, password):
    prompt = _dll("credui.dll").CredUIPromptForCredentialsW
    prompt.argtypes = [ct.POINTER(_UIInfo), win.LPCWSTR, ct.c_void_p, win.DWORD,
                       win.LPWSTR, win.ULONG, win.LPWSTR, win.ULONG, ct.POINTER(win.BOOL), win.DWORD]
    prompt.restype = win.DWORD
    info = _UIInfo(cbSize=ct.sizeof(_UIInfo), pszCaptionText="逐影京津冀 · 设置风云自动登录",
                   pszMessageText="请输入国家卫星气象中心风云站账号和密码。"
                                  "确认后将存入本机当前用户的 Windows 凭据管理器，供风云采集器登录使用。")
    # GENERIC_CREDENTIALS | ALWAYS_SHOW_UI | DO_NOT_PERSIST。仅由下方 CredWriteW 决定保存范围。
    return prompt(ct.byref(info), _TARGET, None, 0, username, len(username),
                  password, len(password), ct.byref(win.BOOL()), 0x40000 | 0x80 | 0x02)


def configure() -> bool:
    """仅由用户主动运行。取消或输入无效不改动现有条目。"""
    api = _api()
    username = ct.create_unicode_buffer(514)
    password = ct.create_unicode_buffer(257)
    try:
        result = _prompt(username, password)
        if result == _CANCELLED:
            return False
        if result:
            raise CredentialError("无法打开 Windows 凭据输入窗口，请改用手动登录。")
        # Windows 可能将当前目标名拼在用户名前，只去掉本次提示的精确前缀。
        account = username.value.removeprefix(_TARGET + "\\").strip()
        if not account or password[0] == "\0":
            raise CredentialError("请输入风云账号和密码。")
        # 按 UTF-16 码元计算，保留密码中的空格，排除终止符。
        size = next(i for i, char in enumerate(password) if char == "\0") * 2
        record = _Credential(Type=_GENERIC, TargetName=_TARGET, UserName=account,
                             Persist=_PERSIST_LOCAL_MACHINE, CredentialBlob=ct.addressof(password),
                             CredentialBlobSize=size)
        if not api.CredWriteW(ct.byref(record), 0):
            raise CredentialError("无法写入 Windows 凭据管理器，请检查系统设置或手动登录。")
        return True
    finally:
        for buf in (username, password):
            ct.memset(ct.addressof(buf), 0, ct.sizeof(buf))


def forget() -> bool:
    """只删除逐影风云凭据，条目原本不存在时返回 False。"""
    if _api().CredDeleteW(_TARGET, _GENERIC, 0):
        return True
    if ct.get_last_error() == _NOT_FOUND:
        return False
    raise CredentialError("无法删除本机风云凭据，请在 Windows 凭据管理器中核对该条目。")
