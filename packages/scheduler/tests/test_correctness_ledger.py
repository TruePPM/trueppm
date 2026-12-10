"""The published correctness ledger cites only evidence that exists (#5268).

A ledger that drifts from the tree is the problem it was written to solve, so
every row must carry a test, issue or ADR link and every cited path must exist.
Issue *state* cannot be read offline; the release checklist covers that.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

_PAGE = "packages/website/src/content/docs/architecture/scheduler-correctness-ledger.md"
_STATUSES = {
    "Verified",
    "Known defect",
    "Not independently verified",
    "Deliberate limitation",
}
_REPO_PATH = re.compile(r"/-/blob/main/((?:packages|docs)/[^)\s]+)")


def _repo_root() -> Path | None:
    """Walk up, so the mutmut sandbox (one level deeper) still resolves."""
    for parent in Path(__file__).resolve().parents:
        if (parent / _PAGE).is_file():
            return parent
    return None


def _rows() -> tuple[Path, list[list[str]]]:
    root = _repo_root()
    if root is None:
        pytest.skip("website tree not present (installed from an sdist)")
    lines = (root / _PAGE).read_text(encoding="utf-8").splitlines()
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in lines
        if line.startswith("| ") and not line.startswith("| Behavior ")
    ]
    assert rows, "no ledger rows parsed"
    return root, rows


def test_every_row_has_one_status_and_evidence() -> None:
    _, rows = _rows()
    for behavior, status, evidence, applies in rows:
        assert status in _STATUSES, behavior
        assert "](https://gitlab.com/trueppm/trueppm/-/" in evidence, behavior
        assert applies, behavior
        if status == "Verified":
            assert "/tests/test_" in evidence, f"verified without a test: {behavior}"
        if status == "Known defect":
            assert "/-/issues/" in evidence, f"defect without an issue: {behavior}"


def test_every_cited_path_exists() -> None:
    root, rows = _rows()
    cited = {path for row in rows for path in _REPO_PATH.findall(row[2])}
    assert cited, "no repository paths parsed"
    missing = sorted(path for path in cited if not (root / path).is_file())
    assert not missing, f"ledger cites paths that do not exist: {missing}"
