"""Which tasks each Monte Carlo risk measure keeps in the stored payload (#4134)."""

from __future__ import annotations

import json
from typing import Any

from trueppm_api.apps.scheduling.risk_drivers import RISK_DRIVER_CAP, risk_driver_fields


def _row(
    tid: str, index: float, ssi: float = 0.0, cruciality: float | None = 0.0
) -> dict[str, Any]:
    return {
        "task_id": tid,
        "index": index,
        "criticality_index": 0.5,
        "ssi": ssi,
        "cruciality": cruciality,
    }


def _many(n: int) -> list[dict[str, Any]]:
    return [_row(f"t{i:03d}", 1.0 - i / 1000, ssi=0.5 - i / 1000) for i in range(n)]


def test_the_duration_ranking_is_the_engines_own() -> None:
    rows = _many(60)
    out = risk_driver_fields({"sensitivity": rows, "criticality_index": {}}, set())
    assert [r["task_id"] for r in out["sensitivity"][:RISK_DRIVER_CAP]] == [
        r["task_id"] for r in rows[:RISK_DRIVER_CAP]
    ]
    assert out["sensitivity"][0]["index"] == rows[0]["index"]


def test_a_task_that_leads_another_measure_is_kept() -> None:
    rows = [*_many(60), _row("by-ssi", 0.02, ssi=0.9), _row("by-cruciality", 0.01, cruciality=0.99)]
    kept = [r["task_id"] for r in risk_driver_fields({"sensitivity": rows}, set())["sensitivity"]]
    assert kept[-2:] == ["by-ssi", "by-cruciality"]
    assert "t059" not in kept
    assert len(kept) <= 3 * RISK_DRIVER_CAP


def test_a_measure_with_no_value_does_not_rank() -> None:
    rows = [*_many(60), _row("none", 0.0, cruciality=None)]
    kept = {r["task_id"] for r in risk_driver_fields({"sensitivity": rows}, set())["sensitivity"]}
    assert "none" not in kept


def test_criticality_ranks_the_projects_own_tasks_by_share() -> None:
    shares = {"a": 0.25, "b": 1.0, "c": 1.0, "never": 0.0, "elsewhere": 1.0, "fixed": 0.123456}
    out = risk_driver_fields(
        {"sensitivity": [_row("c", 0.4), _row("a", 0.3)], "criticality_index": shares},
        {"a", "b", "c", "never", "fixed"},
    )
    # c and b tie at 1.0; c is the one whose duration also moves the finish.
    assert out["criticality"] == [
        {"task_id": "c", "criticality_index": 1.0},
        {"task_id": "b", "criticality_index": 1.0},
        {"task_id": "a", "criticality_index": 0.25},
        {"task_id": "fixed", "criticality_index": 0.1235},
    ]


def test_criticality_is_capped() -> None:
    shares = {f"t{i:03d}": 1.0 for i in range(100)}
    out = risk_driver_fields({"sensitivity": [], "criticality_index": shares}, set(shares))
    assert [r["task_id"] for r in out["criticality"]] == [
        f"t{i:03d}" for i in range(RISK_DRIVER_CAP)
    ]


def test_an_engine_without_the_measures_is_passed_through() -> None:
    """The API runs against any 0.5 pre-release of the library, older ones included."""
    rows = [{"task_id": f"t{i:03d}", "index": 1.0 - i / 100} for i in range(30)]
    out = risk_driver_fields({"sensitivity": rows}, {"t000"})
    assert out == {"sensitivity": rows[:RISK_DRIVER_CAP]}


def test_the_largest_payload_leaves_room_for_the_histogram() -> None:
    """The stored run is cut to 32 KB by merging histogram bars, so rows must stay small."""
    uid = "00000000-0000-4000-8000-{:012d}".format
    rows = []
    for i in range(60):
        third = i // 20
        rows.append(
            _row(
                uid(i),
                0.9876543210123456 - i / 100,
                ssi=1.123456789 if third == 1 else 0.000012345,
                cruciality=0.987654321 if third == 2 else 0.000012345,
            )
        )
    out = risk_driver_fields(
        {"sensitivity": rows, "criticality_index": {uid(i): 0.987654321 for i in range(60)}},
        {uid(i) for i in range(60)},
    )
    assert len(out["sensitivity"]) == 60
    assert len(json.dumps(out)) < 14_000
