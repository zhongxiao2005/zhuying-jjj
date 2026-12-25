"""仅通过本地命令启用后台取数，网页没有登录或文件系统操作权限。"""
from datetime import datetime, timezone, timedelta
from pathlib import Path
import argparse
import os
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from dotenv import load_dotenv
from app import fy_collector, fy_credentials
from app.fy_portal import LoginRequired
from app.routers.fy_clouds import ROOT as CACHE, now_ms, publish


def main():
    parser = argparse.ArgumentParser(description="风云四号 B 星云图采集与本地导入")
    sub = parser.add_subparsers(dest="mode", required=True)
    sub.add_parser("login", help="在项目独立窗口登录风云站，启用每天首次打开项目时更新")
    sub.add_parser("configure", help="在 Windows 本机设置或替换风云登录凭据")
    sub.add_parser("forget", help="只移除本项目保存的风云账号密码，不操作其他 Windows 凭据")
    sub.add_parser("disable", help="停止后续联网采集，保留本机数据")
    sub.add_parser("shutdown", help="后端停机后关闭本次采集会话，保留采集设置")
    sub.add_parser("worker", help=argparse.SUPPRESS)
    sub.add_parser("resume", help=argparse.SUPPRESS)
    ingest = sub.add_parser("import", help="导入已下载的同一时次文件")
    ingest.add_argument("clm", type=Path)
    ingest.add_argument("cth", type=Path)
    args = parser.parse_args()
    load_dotenv(ROOT / "backend" / ".env")
    if args.mode == "configure":
        if fy_credentials.configure():
            print("已保存到本机 Windows 凭据管理器。此操作不提交登录，也不会触发采集。")
            print("如提示需要手动验证，请运行 login-fy4b.bat 完成官网验证。")
        else:
            print("已取消，原有设置保持不变。")
    elif args.mode == "forget":
        print("已移除风云登录凭据。" if fy_credentials.forget() else "本机没有已保存的风云凭据。")
        print("网站会话独立保留。如需同时停用采集，请运行 stop-fy4b.bat。")
    elif args.mode == "shutdown":
        if not fy_collector.shutdown(CACHE):
            raise SystemExit("风云会话仍在退出，未强制关闭。请稍后重试停止。")
        print("风云会话已停止，保留采集设置和本机凭据。")
    elif args.mode == "disable":
        fy_collector.disable(CACHE)
        print("已通知专用采集器停止并关闭专用浏览器，保留已缓存的观测。")
    elif args.mode == "login":
        if os.getenv("WEATHER_OFFLINE") == "1":
            raise SystemExit("当前为离线模式，未启动登录。")
        fy_collector.login(CACHE)
    elif args.mode in ("worker", "resume"):
        sys.exit(fy_collector.run(args.mode == "worker"))
    else:
        t = publish(CACHE, args.clm, args.cth, now_ms())
        print("已校验并导入", datetime.fromtimestamp(t / 1000, timezone(timedelta(hours=8))).isoformat())


if __name__ == "__main__":
    try:
        main()
    except (LoginRequired, fy_credentials.CredentialError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print(f"操作失败（{type(exc).__name__}），请检查文件、登录状态或专用浏览器是否已占用。", file=sys.stderr)
        sys.exit(1)
