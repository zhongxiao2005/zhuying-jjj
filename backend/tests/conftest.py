"""测试客户端的 API 生命周期不能操作真实的风云采集器及登录环境。"""
import pytest


@pytest.fixture(scope="session", autouse=True)
def isolated_fy_api(tmp_path_factory):
    from app.routers import fy_clouds
    root = tmp_path_factory.mktemp("fy-api")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(fy_clouds, "_cache", fy_clouds.FyCache(root, root / "profile"))
        yield
