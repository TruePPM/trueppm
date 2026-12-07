"""Tests for scripts/ci/upload_generic_package.py URL allow-listing.

Stdlib unittest on purpose: the lint:repo-static image (alpine + python3) has no
pytest. Run: python3 -m unittest scripts/tests/test_upload_generic_package.py
"""

import contextlib
import importlib.util
import io
import os
import pathlib
import tempfile
import unittest
from unittest import mock

_SPEC = importlib.util.spec_from_file_location(
    "upload_generic_package",
    pathlib.Path(__file__).resolve().parents[1] / "ci" / "upload_generic_package.py",
)
assert _SPEC and _SPEC.loader
mod = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(mod)


class UploadGenericPackageUrlGuard(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.f = pathlib.Path(tmp.name) / "f"
        self.f.write_bytes(b"x")

    def _env(self, **kw):
        patcher = mock.patch.dict(os.environ, kw)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_refuses_foreign_url(self):
        self._env(CI_API_V4_URL="https://gitlab.example/api/v4", CI_JOB_TOKEN="t")
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = mod.main(["https://evil.example/x", str(self.f)])
        self.assertEqual(rc, 2)
        self.assertIn("refusing", err.getvalue())

    def test_refuses_prefix_lookalike(self):
        self._env(CI_API_V4_URL="https://gitlab.example/api/v4")
        self.assertEqual(
            mod.main(["https://gitlab.example/api/v4evil/x", str(self.f)]), 2
        )

    def test_refuses_when_api_url_unset(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("CI_API_V4_URL", None)
            self.assertEqual(
                mod.main(["https://gitlab.example/api/v4/x", str(self.f)]), 2
            )

    def test_allows_gitlab_url(self):
        self._env(CI_API_V4_URL="https://gitlab.example/api/v4/", CI_JOB_TOKEN="t")
        seen = []

        class R:
            status = 201

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        with mock.patch.object(
            mod.urllib.request, "urlopen", lambda req: seen.append(req.full_url) or R()
        ):
            rc = mod.main(["https://gitlab.example/api/v4/projects/1/x", str(self.f)])
        self.assertEqual(rc, 0)
        self.assertEqual(seen, ["https://gitlab.example/api/v4/projects/1/x"])


if __name__ == "__main__":
    unittest.main()
