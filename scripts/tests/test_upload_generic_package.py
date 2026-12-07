"""Tests for scripts/ci/upload_generic_package.py URL allow-listing."""

import importlib.util
import pathlib


_SPEC = importlib.util.spec_from_file_location(
    "upload_generic_package",
    pathlib.Path(__file__).resolve().parents[1] / "ci" / "upload_generic_package.py",
)
assert _SPEC and _SPEC.loader
mod = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(mod)


def test_refuses_foreign_url(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("CI_API_V4_URL", "https://gitlab.example/api/v4")
    monkeypatch.setenv("CI_JOB_TOKEN", "t")
    f = tmp_path / "f"
    f.write_bytes(b"x")
    assert mod.main(["https://evil.example/x", str(f)]) == 2
    assert "refusing" in capsys.readouterr().err


def test_refuses_prefix_lookalike(monkeypatch, tmp_path):
    monkeypatch.setenv("CI_API_V4_URL", "https://gitlab.example/api/v4")
    f = tmp_path / "f"
    f.write_bytes(b"x")
    assert mod.main(["https://gitlab.example/api/v4evil/x", str(f)]) == 2


def test_refuses_when_api_url_unset(monkeypatch, tmp_path):
    monkeypatch.delenv("CI_API_V4_URL", raising=False)
    f = tmp_path / "f"
    f.write_bytes(b"x")
    assert mod.main(["https://gitlab.example/api/v4/x", str(f)]) == 2


def test_allows_gitlab_url(monkeypatch, tmp_path):
    monkeypatch.setenv("CI_API_V4_URL", "https://gitlab.example/api/v4/")
    monkeypatch.setenv("CI_JOB_TOKEN", "t")
    f = tmp_path / "f"
    f.write_bytes(b"x")
    seen = []

    class R:
        status = 201

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(
        mod.urllib.request, "urlopen", lambda req: seen.append(req.full_url) or R()
    )
    assert mod.main(["https://gitlab.example/api/v4/projects/1/x", str(f)]) == 0
    assert seen == ["https://gitlab.example/api/v4/projects/1/x"]
