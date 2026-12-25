"""独立于 API 的风云采集器。只允许用户主动打开一次专用登录窗口。"""
import asyncio
import os
from time import monotonic, sleep

from . import fy_daily, fy_portal, fy_session
from .routers.fy_clouds import FyCache, now_ms


async def collect(cache, interactive):
    flag = cache.root / fy_session.ENABLED
    async with fy_portal.session(cache.profile, interactive=interactive) as (fetch, alive):
        if interactive:
            if (cache.root / "session.stop").exists():
                return
            flag.touch()
        cache.status = "ok"
        fy_session.report(cache, now_ms())
        while alive() and flag.is_file():
            now = now_ms()
            if fy_daily.claim(cache.root, now):
                await cache.tick(now, fetch)
                if cache.status == "login":
                    return
            await asyncio.sleep(2)


async def supervise(cache, interactive):
    stop = cache.root / "session.stop"
    flag = cache.root / fy_session.ENABLED
    cache.status = "authorizing" if interactive else "starting"
    fy_session.report(cache, now_ms())
    # 持有独占锁且本进程尚未就绪，任何未撤回的许可都属于上一个会话。
    fy_daily.revoke(cache.root)
    task = asyncio.create_task(collect(cache, interactive))
    try:
        while not task.done():
            if stop.exists():
                task.cancel()
                break
            # 即使下载尚未结束，API 也应能判断采集器仍然存活。
            try:
                fy_session.report(cache, now_ms())
            except OSError:
                pass  # Windows 上读者可能正短暂占用状态文件
            await asyncio.wait({task}, timeout=3)
        await task
    except (fy_portal.LoginRequired, TimeoutError):
        cache.status = "login"
    except asyncio.CancelledError:
        if not stop.exists():
            raise
    except Exception:
        # 浏览器被关闭或启动失败。仅已授权的会话可在后台尝试无界面恢复。
        if cache.status != "login":
            cache.status = "stopped"
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if stop.exists():
            cache.status = "manual"
        elif cache.status != "login":
            cache.status = "stopped"
        if cache.status in ("login", "manual"):
            flag.unlink(missing_ok=True)
        cache.next_check = 0
        fy_session.report(cache, now_ms())


def run(interactive, cache=None):
    cache = cache or FyCache()
    root = cache.root
    if os.getenv("WEATHER_OFFLINE") == "1":
        return 1
    with fy_session.exclusive(root) as owned:
        if not owned:
            return 2
        if (root / "session.stop").exists():
            return 1
        if not interactive and (not (root / fy_session.ENABLED).is_file()
                                or not fy_session.online(root, now_ms())):
            return 1
        asyncio.run(supervise(cache, interactive))
    return 0


def disable(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / "session.stop").write_bytes(b"")
    fy_daily.revoke(root)
    (root / fy_session.ENABLED).unlink(missing_ok=True)
    (root / "enabled").unlink(missing_ok=True)
    # 后端可能不在线，不能只等下一轮 API 心跳才取消排队的任务。
    fy_daily.sync(root, now_ms(), 0)


def shutdown(root, timeout=20):
    """项目停机时关闭专用会话，保留下一次启动时的授权和原有每日更新记录。"""
    if not root.is_dir():
        return True
    (root / "api.online").unlink(missing_ok=True)
    stop = root / "session.stop"
    # 兼容仍在运行的旧版采集器。旧版只检查文件是否存在，正常清理浏览器后释放锁。
    if not stop.exists():
        stop.write_bytes(fy_session.SHUTDOWN if (root / fy_session.ENABLED).is_file()
                         else fy_session.SHUTDOWN_OFF)
    fy_daily.revoke(root)
    fy_daily.sync(root, now_ms(), 0)
    # 采集器最迟 3 秒检查信号，浏览器正常释放上下文最多等待 15 秒。
    deadline = monotonic() + timeout
    while True:
        with fy_session.exclusive(root) as owned:
            if owned:
                fy_session.finish_shutdown(root)
                return True
        if monotonic() >= deadline:
            return False
        sleep(.2)


def login(root):
    # 终端仅等待登录结果。之后即使关闭终端，专用浏览器也仍归采集器管理。
    with fy_session.exclusive(root) as owned:
        if not owned:
            print("已有风云采集器运行，请在专用窗口完成登录或查看卫星云图状态。")
            return
        (root / "session.stop").unlink(missing_ok=True)
        (root / "enabled").unlink(missing_ok=True)
        (root / fy_session.ENABLED).unlink(missing_ok=True)
    print("正在复核风云登录。请等待专用 Edge 窗口加载，若出现验证码请在官网完成验证。", flush=True)
    print("已运行 setup-fy4b.bat 时会尝试自动填写。登录后请保留自动最小化的窗口。", flush=True)
    print("每天首次打开项目时取最新一对，约 17 MB。当天再取请在天气云图中确认更新。运行 stop-fy4b.bat 可停用。", flush=True)
    started = now_ms()
    child = fy_session.launch(interactive=True)
    deadline = monotonic() + 450
    while monotonic() < deadline:
        sleep(.5)
        state = fy_session.status(root, now_ms())[0]
        if child.poll() is not None:
            if child.returncode == 2:
                print("已有风云采集器运行，无需重复启动。")
                return
            break
        if (state in ("starting", "updating", "ok", "error")
                and (root / fy_session.ENABLED).is_file()
                and (root / "session.json").stat().st_mtime >= started / 1000):
            print("登录已通过。请保持专用窗口最小化，在项目卫星云图中查看最新时次。")
            return
    raise fy_portal.LoginRequired("未确认专用窗口登录，请在卫星云图中核对状态后重试。")
