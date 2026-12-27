"""Known-answer corpus whose expected values do not come from TruePPM code (#4239).

``tests/oracle/reference_cpm.py`` is a second implementation, partly calibrated against
the engine. The cases under ``fixtures/cpm/`` are worked out by hand instead, with the
arithmetic recorded in each ``source.md``. See ``fixtures/cpm/README.md``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from trueppm_scheduler import Project, monte_carlo, schedule

CORPUS = Path(__file__).parent / "fixtures" / "cpm"
CASES = sorted(p.name for p in CORPUS.iterdir() if p.is_dir())

# Named so that a deleted or renamed case fails instead of shrinking the suite.
REQUIRED = {
    "calendars",
    "constraints",
    "ff",
    "fs",
    "lag",
    "milestones",
    "multiple-critical-paths",
    "pert-out-of-range",
    "sf",
    "ss",
}


def test_corpus_is_complete() -> None:
    assert set(CASES) >= REQUIRED
    for case in CASES:
        assert (CORPUS / case / "source.md").read_text(encoding="utf-8").strip(), case


@pytest.mark.parametrize("case", CASES)
def test_engine_matches_the_hand_calculation(case: str) -> None:
    folder = CORPUS / case
    project = Project.from_json((folder / "input.json").read_text(encoding="utf-8"))
    expected = json.loads((folder / "expected.json").read_text(encoding="utf-8"))
    result = schedule(project)

    got: dict[str, dict[str, object]] = {}
    for task in result.tasks:
        row: dict[str, object] = {
            "early_start": str(task.early_start),
            "early_finish": str(task.early_finish),
            "late_start": str(task.late_start),
            "late_finish": str(task.late_finish),
            "total_float_days": task.total_float.days,
            "free_float_days": task.free_float.days,
            "is_critical": task.is_critical,
        }
        if not task.duration:
            row["milestone_at_day_end"] = task.milestone_at_day_end
        got[task.id] = row

    assert got == expected["tasks"]
    assert str(result.project_finish) == expected["project_finish"]

    if mc := expected.get("monte_carlo"):
        run = monte_carlo(project, runs=mc["runs"], seed=mc["seed"])
        assert {k: str(getattr(run, k)) for k in ("p50", "p80", "p95")} == {
            k: mc[k] for k in ("p50", "p80", "p95")
        }
