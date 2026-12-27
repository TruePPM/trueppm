"""The oracle coverage matrix, derived from what the strategies actually draw (#5114).

The conformance page prints which link type x task state x calendar scope shapes the
reference oracles compare. Those cells used to be declared by hand, so a strategy change
that stopped drawing a shape left the page still claiming it. This test draws from the
same strategies the oracle properties use, records every shape seen, and holds the
committed ``oracle/coverage_matrix.json`` to it. The page generator
(``scripts/gen-scheduler-conformance-report.py``) reads that file.

A link counts for a task state when either of its two tasks is in that state, and for
``per-task calendars`` when either of them is on a calendar of its own.

After a deliberate strategy change, regenerate with::

    REGEN_COVERAGE=1 pytest tests/test_oracle_coverage_matrix.py
    python3 scripts/gen-scheduler-conformance-report.py --write
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from hypothesis import HealthCheck, Phase, given, settings
from hypothesis import strategies as st

from tests.hypothesis_budget import fixed_sample
from tests.oracle.reference_cpm import RefProject
from tests.test_cpm_oracle import progress_projects, ref_projects
from tests.test_monte_carlo_reference_oracle import mc_projects

MATRIX_FILE = Path(__file__).parent / "oracle" / "coverage_matrix.json"

_DRAWS = settings(
    max_examples=fixed_sample(600),
    derandomize=True,
    database=None,
    deadline=None,
    phases=[Phase.generate],
    suppress_health_check=list(HealthCheck),
)


def _state(project: RefProject, task_id: str) -> str:
    progress = project.progress.get(task_id)
    if progress is None:
        return "live"
    if progress.actual_finish is not None:
        return "complete, with actuals"
    if progress.percent_complete >= 100:
        return "complete, no actuals"
    return "live"


def _shapes(project: RefProject) -> set[str]:
    out: set[str] = set()
    for link in project.links:
        ends = (link.pred, link.succ)
        scope = (
            "per-task calendars"
            if any(t in project.task_calendar for t in ends)
            else "project calendar"
        )
        out.update(f"{link.kind} | {_state(project, t)} | {scope}" for t in ends)
    return out


def _drawn(strategy: st.SearchStrategy[object]) -> set[str]:
    seen: set[str] = set()

    @_DRAWS
    @given(strategy)
    def collect(drawn: object) -> None:
        # The Monte Carlo strategy wraps its network in ``.network``.
        project = drawn if isinstance(drawn, RefProject) else drawn.network  # type: ignore[attr-defined]
        seen.update(_shapes(project))

    collect()
    return seen


def test_committed_matrix_is_what_the_strategies_draw() -> None:
    observed = {
        "cpm": sorted(
            _drawn(ref_projects(milestones=False))
            | _drawn(ref_projects(milestones=True))
            | _drawn(progress_projects(modeled=True))
        ),
        "monte_carlo": sorted(_drawn(mc_projects())),
    }
    if os.environ.get("REGEN_COVERAGE") == "1":
        MATRIX_FILE.write_text(json.dumps(observed, indent=2) + "\n", encoding="utf-8")
    committed = json.loads(MATRIX_FILE.read_text(encoding="utf-8"))
    assert observed == committed, (
        "The oracle strategies no longer draw the shapes oracle/coverage_matrix.json lists. "
        "If that is deliberate, regenerate it (see this module's docstring)."
    )
