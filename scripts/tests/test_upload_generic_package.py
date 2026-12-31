"""Tests for scripts/ci/upload_generic_package.py: URL guard and release links.

Stdlib unittest on purpose: the lint:repo-static image (alpine + python3) has no
pytest. Run: python3 -m unittest scripts/tests/test_upload_generic_package.py
"""

import contextlib
import importlib.util
import io
import json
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


class ReleaseLink(unittest.TestCase):
    URL = "https://gitlab.example/api/v4/projects/7/packages/generic/p/1/r.md"

    def setUp(self):
        patcher = mock.patch.dict(
            os.environ,
            CI_API_V4_URL="https://gitlab.example/api/v4",
            CI_PROJECT_ID="7",
            CI_JOB_TOKEN="t",
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _link(self, post_status=201, existing=(), tag="scheduler-v1.0.0"):
        class R(io.BytesIO):
            status = 201

        def fake(req, timeout=0):
            if req.get_method() == "GET":
                return R(json.dumps(list(existing)).encode())
            if post_status != 201:
                raise mod.urllib.error.HTTPError(
                    req.full_url, post_status, "no", {}, io.BytesIO(b"no")
                )
            return R(b"{}")

        with (
            mock.patch.object(mod.urllib.request, "urlopen", fake),
            contextlib.redirect_stderr(io.StringIO()),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            return mod.main(["--release-link", tag, "n", self.URL])

    def test_created(self):
        self.assertEqual(self._link(), 0)

    def test_refusal_fails(self):
        self.assertEqual(self._link(post_status=403), 1)

    def test_retry_accepts_only_the_identical_link(self):
        self.assertEqual(self._link(400), 1)
        self.assertEqual(self._link(400, [{"name": "n", "url": "https://x"}]), 1)
        self.assertEqual(self._link(400, [{"name": "n", "url": self.URL}]), 0)

    def test_missing_tag_or_token_fails(self):
        self.assertEqual(self._link(tag=""), 2)
        os.environ.pop("CI_JOB_TOKEN")
        self.assertEqual(self._link(), 2)

    def test_missing_or_empty_file_is_refused(self):
        with (
            tempfile.NamedTemporaryFile() as empty,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            self.assertEqual(mod.main([self.URL, empty.name]), 2)
            self.assertEqual(mod.main([self.URL, empty.name + ".absent"]), 2)


if __name__ == "__main__":
    unittest.main()
