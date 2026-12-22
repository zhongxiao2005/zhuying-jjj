"""在本机对照交接快照。只输出审核结果，不连接数据库、不下载链接、不改原文件。"""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app.review_returns import BATCHES, review
from app.review_workbook import read_workbook


def _terrain_line(item):
    result = item["terrain_check"]
    prefix = "站位有冲突，仅按原档示例点核对 · " if result.get("station_conflict") else ""
    values = result.get("computed")
    if not values:
        return prefix + "跳过 · " + result["reason"]
    text = (f"{values['distance_m']} 米 · 方位 {values['azimuth_deg']}° · "
            f"最小净空 {values['min_clearance_m']} 米")
    if values["obstruction_distance_m"] is not None:
        text += f" · 遮挡点距站位 {values['obstruction_distance_m']} 米"
    return prefix + result["reason"] + " · " + text


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="解压后的组员回传目录，或其中的 .xlsx 工作簿")
    parser.add_argument("--batch", choices=BATCHES, default="首批")
    parser.add_argument("--json", action="store_true", help="输出包含原值、建议值和证据的 JSON")
    parser.add_argument("--check-terrain", action="store_true",
                        help="只读复算已发布遮挡提示。文本不列候选坐标，--json 仍含原报告，仅供本机核查")
    args = parser.parse_args()
    path = args.path.absolute()
    if path.is_dir():
        path /= "机位与实景回填.xlsx"
    try:
        if path.is_symlink() or not path.is_file():
            raise ValueError("请提供本机回传目录中的常规 .xlsx 文件")
        report = review(path.parent.resolve(), read_workbook(path), args.batch)
    except (OSError, ValueError) as exc:
        print(json.dumps({"errors": [str(exc)]}, ensure_ascii=False) if args.json else str(exc))
        return 2
    if args.check_terrain:
        from app.review_terrain import check_terrain
        check_terrain(report)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(f"{args.batch} · {len(report['spots'])} 个机位 · 只读核对")
        if args.check_terrain:
            print("仅复算原档示例站位至候选目标的静态地形，不能确认实际站位或通视。")
        for item in report["spots"]:
            print(f"#{item['spot_id']} {item['name']}")
            if args.check_terrain:
                print("  " + _terrain_line(item))
                continue
            for label, field in (("站位", "station"), ("目标", "target")):
                entry = item[field]
                if not entry:
                    continue
                print(f"  {label} {entry['status']}  {entry['source'] or ''}")
                for key, value in entry["proposed"].items():
                    before = entry["original"].get(key)
                    if value != before:
                        print(f"    {key}  {before} → {value}")
            for entry in item["media"]:
                print(f"  {entry['id']} {entry['status']}  {entry['source'] or ''}")
            if item["guide"]:
                print(f"  攻略 {item['guide']['status']}  {item['guide']['source'] or ''}")
        for key, title in (("errors", "需补正"), ("warnings", "待复核")):
            print(f"{title} {len(report[key])} 项")
            for message in report[key]:
                print("  " + message)
        print("未写入工程或数据库，来源真实性、使用授权和实际站位须逐项复核。")
    return int(bool(report["errors"]))


if __name__ == "__main__":
    raise SystemExit(main())
