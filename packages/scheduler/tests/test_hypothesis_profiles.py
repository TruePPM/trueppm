"""The ``deep`` profile saves a failing example under CI and replays it first (#5537)."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

_PACKAGE = Path(__file__).resolve().parents[1]

# A throwaway property that fails from 1000 up. Importing the real conftest registers and
# loads the profile named by the environment, exactly as a pytest run would.
_PROPERTY = """
import tests.conftest
from hypothesis import given, strategies as st

@given(st.integers())
def prop(x):
    print("DRAW", x)
    assert x < 1000

try:
    prop()
except AssertionError:
    pass
else:
    raise SystemExit("the property was meant to fail")
"""


def _draws(cwd: Path, profile: str) -> list[int]:
    """Every value one run of the property drew, in order, on a CI-like environment."""
    env = {
        **os.environ,
        "CI": "true",
        "HYPOTHESIS_PROFILE": profile,
        "FUZZ_MAX_EXAMPLES": "200",
        "PYTHONPATH": os.pathsep.join([str(_PACKAGE), str(_PACKAGE / "src")]),
    }
    run = subprocess.run(
        [sys.executable, "-c", _PROPERTY],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    return [int(line.split()[1]) for line in run.stdout.splitlines() if line.startswith("DRAW ")]


def test_deep_saves_a_failure_under_ci_and_replays_it_first(tmp_path: Path) -> None:
    first = _draws(tmp_path, "deep")
    assert first[0] < 1000, "a fresh corpus starts from generated examples"
    # The directory scheduler:fuzz-deep caches, relative to where it runs pytest.
    assert any((tmp_path / ".hypothesis" / "examples").rglob("*"))

    assert _draws(tmp_path, "deep")[0] >= 1000


def test_gate_saves_nothing_and_stays_deterministic_under_ci(tmp_path: Path) -> None:
    first_run = _draws(tmp_path, "gate")
    second_run = _draws(tmp_path, "gate")
    assert first_run == second_run
    assert not (tmp_path / ".hypothesis" / "examples").exists()
