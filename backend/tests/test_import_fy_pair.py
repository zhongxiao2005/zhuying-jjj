"""控制窗口风云导入只使用临时目录和稀疏合成产品。"""
from importlib.util import module_from_spec, spec_from_file_location
import io
import json
from pathlib import Path
import sys

import pytest

from app import fy_daily, fy_session
from app.routers import fy_clouds as fy
from test_fy4b import NAME, T, make_product

spec = spec_from_file_location("import_fy_pair", Path(__file__).resolve().parents[2] / "scripts/import_fy_pair.py")
ingest = module_from_spec(spec)
spec.loader.exec_module(ingest)
NOW = T + 60 * fy.MINUTE


@pytest.fixture
def trial(tmp_path, monkeypatch, capsys):
    root = tmp_path / "cache"
    root.mkdir()
    folder = tmp_path / "非公开目录 & 空格"
    folder.mkdir()
    paths = []
    for kind in ("CTH", "CLM"):
        path = folder / NAME.format(kind)
        make_product(path, kind)
        paths.append(str(path))
    monkeypatch.setattr(fy, "ROOT", root)
    monkeypatch.setattr(fy, "now_ms", lambda: NOW)
    monkeypatch.delenv("WEATHER_OFFLINE", raising=False)

    def run(value, ok=False):
        raw = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode("utf-8")
        monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw)))
        assert ingest.main() == (0 if ok else 1)
        out, err = capsys.readouterr()
        assert not err and out.isascii() and len(out.splitlines()) == 1
        result = json.loads(out)
        assert result.keys() == {"ok", "message", "latest"} and result["ok"] is ok
        assert bool(result["latest"]) is ok and result["message"]
        assert all(s not in result["message"] for s in (str(tmp_path), folder.name, "FY4B-", "secret"))
        return result

    return root, paths, run


def test_reversed_pair_import_offline_reuses_valid_frame_and_preserves_newer(trial, monkeypatch):
    root, paths, run = trial
    monkeypatch.setenv("WEATHER_OFFLINE", "1")
    originals = [Path(p).read_bytes() for p in paths]
    assert run(paths, ok=True)["latest"] == T
    output = root / f"{T}.json"
    frame = fy._read(output, T)
    assert frame["produced"] <= NOW
    newer = T + 15 * fy.MINUTE
    for key in ("t", "start", "end", "produced"):
        frame[key] += newer - T
    (root / f"{newer}.json").write_text(json.dumps(frame), encoding="utf-8")
    monkeypatch.setattr(fy, "publish", lambda *a: pytest.fail("不应覆盖有效观测"))
    result = run(paths[::-1], ok=True)
    assert result["latest"] == newer and "保留" in result["message"]
    assert not (root / "daily.json").exists() and not (root / "api.active").exists()
    assert [Path(p).read_bytes() for p in paths] == originals


@pytest.mark.parametrize("bad", ["malformed", "single", "duplicate", "type", "mismatch", "relative",
                                  "network", "absent", "empty", "large", "damaged", "expired", "future"])
def test_reject_invalid_pair_without_disclosing_paths_or_changing_cache(trial, monkeypatch, bad):
    root, paths, run = trial
    old = root / f"{T - 15 * fy.MINUTE}.json"
    old.write_bytes(b'{"keep":true}')
    original = old.read_bytes()
    first = Path(paths[0])
    if bad == "malformed":
        paths = b"[secret\xff"
    elif bad == "single":
        paths.pop()
    elif bad == "duplicate":
        paths[0] = paths[1]
    elif bad == "type":
        paths[0] = None
    elif bad == "mismatch":
        paths[0] = str(first.rename(first.with_name(first.name.replace("064500", "070000")
                                                    .replace("065959", "071459"))))
    elif bad == "relative":
        paths[0] = first.name
    elif bad == "network":
        paths[0] = "\\\\secret\\share\\" + first.name
    elif bad == "absent":
        first.unlink()
    elif bad == "empty":
        first.write_bytes(b"")
    elif bad == "large":
        monkeypatch.setattr(ingest, "MAX_FILE", first.stat().st_size - 1)
    elif bad == "damaged":
        first.write_bytes(b"secret")
    elif bad == "expired":
        monkeypatch.setattr(fy, "now_ms", lambda: T + fy.DAY)
    elif bad == "future":
        monkeypatch.setattr(fy, "now_ms", lambda: T - 1)
    run(paths)
    assert old.read_bytes() == original
    assert list(root.glob("*.json")) == [old]


@pytest.mark.parametrize("task", ["locked", "pending", "updating", "worker"])
def test_active_tasks_rejected_without_consuming_permission(trial, task):
    root, paths, run = trial
    if task == "locked":
        with fy_session.exclusive(root, "daily.lock") as acquired:
            assert acquired
            run(paths)
    else:
        cache = fy.FyCache(root)
        cache.status = "updating" if task == "worker" else "ok"
        fy_session.report(cache, NOW)
        (root / fy_session.ENABLED).touch()
        if task != "worker":
            fy_daily.request(root, NOW, 0)
            if task == "updating":
                fy_daily.sync(root, NOW, 0)
        before = {p.name: p.read_bytes() for p in root.iterdir()}
        run(paths)
        assert all((root / name).read_bytes() == content for name, content in before.items())
    assert not (root / f"{T}.json").exists()
