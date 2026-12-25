"""以稀疏合成 NetCDF/HDF5 网格验证配对和质量筛选，不需要下载样本。"""

from datetime import UTC, datetime

import h5py
import numpy as np
import pytest

from app.fy4b import parse_name, parse_pair


NAME = "FY4B-_AGRI--_N_DISK_1050E_L2-_{}-_MULT_NOM_20261223064500_20261223065959_4000M_V0001.NC"
T = int(datetime(2026, 12, 23, 6, 45, tzinfo=UTC).timestamp() * 1000)


def make_product(path, kind):
    with h5py.File(path, "w") as f:
        f.attrs.update({
            "platform_ID": b"FY4B", "instrument_ID": "AGRI", "dataset_name": kind,
            "processing_level": "L2", "scene_id": "Full Disk", "Project": "NOM",
            "spatial_resolution": "4km at nadir ",
            "time_coverage_start": "2026-12-23T06:45:02.348Z",
            "time_coverage_end": "2026-12-23T06:57:54.303Z",
            "date_created": "2026-12-23T07:04:40Z" if kind == "CLM" else "2026-12-23T07:08:55Z",
        })
        f["nominal_satellite_subpoint_lon"] = [105.]
        f["nominal_satellite_subpoint_lat"] = [0.]
        f["x"] = np.arange(2748, dtype="f4")
        f["y"] = np.arange(2748, dtype="f4")
        defaults = (3, 1) if kind == "CLM" else (-999, -999)
        for key, fill in zip((kind, "DQF"), defaults):
            d = f.create_dataset(key, (2748, 2748), dtype="i1" if kind == "CLM" else "f4",
                                 chunks=(64, 64), fillvalue=fill)
            d.attrs["coordinates"] = "y x"
        f[kind].attrs["scale_factor"] = [1.]
        f[kind].attrs["add_offset"] = [0.]
        if kind == "CTH":
            f[kind].attrs["units"] = "m"


@pytest.fixture
def pair(tmp_path):
    clm, cth = (tmp_path / NAME.format(k) for k in ("CLM", "CTH"))
    make_product(clm, "CLM")
    make_product(cth, "CTH")
    return clm, cth


def test_name_is_utc_and_strict():
    name = NAME.format("CLM")
    assert parse_name(name) == ("CLM", T)
    assert parse_name(NAME.format("CTH")) == ("CTH", T)
    for old, new in [("1050E", "1330E"), ("CLM", "CTT"), ("4000M", "1000M"),
                     ("20261223", "20260230"), ("064500", "064501"), ("065959", "070000"),
                     ("064500_20261223065959", "064600_20261223070059"),
                     (".NC", ".NC.crdownload"), ("FY4B", "../FY4B")]:
        assert parse_name(name.replace(old, new)) is None


def test_real_times_row_order_and_agreement_of_quality_flags(pair):
    clm, cth = pair
    with h5py.File(clm, "r+") as f:
        f["CLM"][336, 1530:1541] = [0, 0, 1, 2, 3, 126, 127, -1, 0, 0, 0]
        f["DQF"][336, 1538:1541] = [0, 3, 6]
        f["CLM"][337, 1530] = 1
        f["CLM"][495, 1697] = 0
    with h5py.File(cth, "r+") as f:
        f["CTH"][336, 1530:1541] = [1321.7, 2300.2] + [1000] * 9
        f["DQF"][336, 1530:1541] = [1122, 1123] + [3] * 9
        f["CTH"][495, 1697] = 20000
        f["DQF"][495, 1697] = 2
    frame = parse_pair(*pair)
    mask, top = frame.pop("mask"), frame.pop("top")
    assert frame == {"t": T, "start": T + 2348, "end": T + 774303, "produced": T + 1435000,
                     "width": 168, "height": 160, "row0": 336, "col0": 1530}
    assert len(mask) == len(top) == 168 * 160
    assert mask[:11] == [0, 0, 1, 2, 3, 4, 4, 4, 4, 4, 4]
    assert mask[168] == 1 and mask[-1] == 0
    assert top[:2] == [1322, 2300] and top[-1] == 20000
    assert not any(top[2:-1])


def test_non_cloud_or_unusable_heights_are_not_rendered(pair):
    clm, cth = pair
    flags = [0, 1, 6, 11, 14, 32767, -999, 65535, 2.2, np.nan, np.inf]
    heights = [-999, 0, 0.9, 20000.1, 65535, np.nan, np.inf]
    n = len(flags) + len(heights)
    with h5py.File(clm, "r+") as f:
        f["CLM"][336, 1530:1530+n] = 0
    with h5py.File(cth, "r+") as f:
        f["CTH"][336, 1530:1530+n] = [1500] * len(flags) + heights
        f["DQF"][336, 1530:1530+n] = flags + [3] * len(heights)
    result = parse_pair(*pair)
    assert result["mask"][:n] == [0] * n
    assert not any(result["top"])


@pytest.mark.parametrize("key,wrong", [
    ("dataset_name", "CLM"), ("platform_ID", "FY4A"), ("instrument_ID", "GIIRS"),
    ("scene_id", "REGC"), ("Project", "GLL"), ("processing_level", "L1"),
    ("spatial_resolution", "1km at nadir"),
    ("time_coverage_start", "2026-12-23T06:45:02.349Z"),
    ("time_coverage_end", "2026-12-23T06:57:54.304Z"),
    ("time_coverage_end", "2026-12-23T07:00:00Z"),
    ("date_created", "2026-12-23T06:45:01Z"), ("date_created", "2026-12-23T07:09:00"),
])
def test_product_identity_and_utc_times(pair, key, wrong):
    with h5py.File(pair[1], "r+") as f:
        f.attrs[key] = wrong
    with pytest.raises(ValueError):
        parse_pair(*pair)


@pytest.mark.parametrize("failure", [
    "lon", "axes", "missing", "shape", "unit", "scale", "empty", "external", "virtual", "storage",
])
def test_wrong_grid_missing_data_and_external_references(pair, failure):
    with h5py.File(pair[0] if failure == "empty" else pair[1], "r+") as f:
        if failure == "lon":
            f["nominal_satellite_subpoint_lon"][0] = 133.
        if failure == "axes":
            f["y"][0] = 2747
        if failure in ("missing", "shape"):
            del f["DQF"]
        if failure == "shape":
            f.create_dataset("DQF", shape=(2747, 2748), dtype="f4")
        if failure == "unit":
            f["CTH"].attrs["units"] = "km"
        if failure == "scale":
            f["CTH"].attrs["scale_factor"] = [0.1]
        if failure == "empty":
            f["DQF"][336:496, 1530:1698] = 0
        if failure == "external":
            f["unexpected"] = h5py.ExternalLink("other.nc", "/CTH")
        if failure == "virtual":
            layout = h5py.VirtualLayout(shape=(1,), dtype="f4")
            layout[:] = h5py.VirtualSource("other.nc", "/x", shape=(1,))
            f.create_virtual_dataset("unexpected", layout)
        if failure == "storage":
            f.create_dataset("unexpected", shape=(1,), dtype="f4", external=[("other.raw", 0, 4)])
    with pytest.raises(ValueError):
        parse_pair(*pair)


def test_mixed_times_reversed_products_and_html_instead_of_data(pair):
    clm, cth = pair
    other = cth.with_name(cth.name.replace("064500", "070000").replace("065959", "071459"))
    with pytest.raises(ValueError, match="文件名"):
        parse_pair(clm, other)
    with pytest.raises(ValueError, match="文件名"):
        parse_pair(cth, clm)
    cth.write_bytes(b"<html>login required</html>")
    with pytest.raises(ValueError):
        parse_pair(clm, cth)
