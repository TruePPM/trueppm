"""Tests for scripts/mutmut_workers.py, the mutmut worker-count helper.

Imported by file path like test_mutation_score.py: ``scripts/`` is a dev-only
tool directory that mutmut copies into its sandbox (``also_copy``).
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "mutmut_workers.py"
_spec = importlib.util.spec_from_file_location("mutmut_workers", _SCRIPT)
assert _spec is not None
assert _spec.loader is not None
mw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mw)


@pytest.mark.parametrize(
    ("affinity", "cpu_max", "want"),
    [
        # The dell runner that stalled job 19060704193: 16 visible, 6 allowed.
        (16, "600000 100000\n", 6),
        (16, "max 100000\n", 16),
        (16, None, 16),
        # The quota never raises the count above the affinity set.
        (4, "800000 100000", 4),
        # A fractional quota rounds up, and never below one worker.
        (16, "150000 100000", 2),
        (16, "50000 100000", 1),
        (0, None, 1),
        # Unparseable or nonsensical values fall back to the affinity count.
        (16, "garbage", 16),
        (16, "x 100000", 16),
        (16, "0 100000", 16),
        (16, "100000 0", 16),
    ],
)
def test_worker_count(affinity: int, cpu_max: str | None, want: int) -> None:
    assert mw.worker_count(affinity, cpu_max) == want


def test_self_test_passes() -> None:
    assert mw.main(["mutmut_workers.py", "--self-test"]) == 0


def test_main_prints_a_positive_count(capsys: pytest.CaptureFixture[str]) -> None:
    assert mw.main(["mutmut_workers.py"]) == 0
    assert int(capsys.readouterr().out.strip()) >= 1
