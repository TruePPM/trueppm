"""Give the bundled sample projects a Monte Carlo forecast that is not flat (#5394).

The engine only samples tasks that carry an optimistic / most-likely / pessimistic
triple (ADR-0093); every other task is held at its scheduled duration. Two seed
habits made a sample's P50, P80 and P95 collapse to one date:

* nothing on the path to the finish carried an estimate, and
* the finish milestone (or the task before it) was pinned by a start-no-earlier-than
  date later than its predecessors could reach, so a sampled slip was absorbed as
  float instead of moving the finish.

This table is applied by each builder after it assembles its document, so a
regenerated fixture keeps the spread. Each entry names the estimates to add (right
skewed: the pessimistic case is far longer than the optimistic one is shorter), the
planned starts to drop or move, and any dependency that ties remaining work to the
finish milestone. ``test_sample_monte_carlo_spread`` pins the outcome.

Helios and GA Marketing are not in this table: their builders author the work past
the finish-driving gate (Helios's cutover phase, GA Marketing's launch follow-through)
with estimates inline, and author two or more closed sprints of different throughput
so their velocity history has variance to sample.
"""

from __future__ import annotations

import math
from typing import Any

# (wbs -> (duration or None, optimistic, pessimistic)); None keeps the task's own
# duration and derives a right-skewed triple from it.
_Est = dict[str, tuple[int | None, int | None, int | None] | None]

_PLAN: dict[tuple[str, str], dict[str, Any]] = {
    ("bayside-civic-center", "bayside-sitework"): {
        "estimates": {"3.4": (2, 1, 12)},
        "drop_start": ["4"],
    },
    ("bayside-civic-center", "bayside-building"): {
        "estimates": {"2.5": (3, 2, 12)},
        "drop_start": ["3"],
    },
    ("atlas-platform-launch", "gtm-readiness"): {
        "estimates": {"1.3": (2, 1, 14)},
        "drop_start": ["3"],
        "set_start": {"1.3": "A+76"},
    },
    ("atlas-platform-launch", "platform-core"): {
        "estimates": {
            "4.5": (6, 4, 16),
            "3.4": (5, 4, 12),
            "4.10": (2, 1, 6),
            "5.3": (3, 2, 8),
            "2.8.1": (3, 2, 12),
            "2.8.2": (3, 2, 12),
            "2.8.3": (2, 1, 8),
        },
        "drop_start": ["9"],
        "set_start": {"2.8.1": "A+43"},
        "dependencies": [
            ("2.8.1", "2.8.2"),
            ("2.8.2", "2.8.3"),
            ("2.8.3", "9"),
            ("4.5", "9"),
            ("3.4", "9"),
            ("4.10", "9"),
            ("5.3", "9"),
        ],
    },
    ("ga-launch", "ga-soc2"): {
        "estimates": {"3": None, "4": None},
        "drop_start": ["5"],
    },
    ("ga-launch", "ga-security"): {
        "estimates": {"3": None, "4": None},
        "drop_start": ["5"],
    },
}


def _triple(
    duration: int, optimistic: int | None, pessimistic: int | None
) -> dict[str, int]:
    return {
        "optimistic": optimistic or max(1, round(duration * 0.7)),
        "most_likely": duration,
        "pessimistic": pessimistic or max(duration + 3, math.ceil(duration * 2.4)),
    }


def _apply_plan(project: dict[str, Any], plan: dict[str, Any]) -> None:
    """Apply one :data:`_PLAN` entry to its project, in place."""
    tasks = {t["wbs_path"]: t for t in project["tasks"]}
    for wbs, spec in plan["estimates"].items():
        task = tasks[wbs]
        duration, optimistic, pessimistic = spec or (None, None, None)
        if duration:
            task["duration"] = duration
        elif "estimate" in task:
            continue
        task["estimate"] = _triple(task["duration"], optimistic, pessimistic)
    for wbs in plan.get("drop_start", []):
        tasks[wbs].pop("planned_start", None)
    for wbs, start in plan.get("set_start", {}).items():
        tasks[wbs]["planned_start"] = start
    for pred, succ in plan.get("dependencies", []):
        project["dependencies"].append(
            {"predecessor": pred, "successor": succ, "dep_type": "FS", "lag": 0}
        )


def apply_forecast_spread(seed: dict[str, Any], file_key: str) -> dict[str, Any]:
    """Apply this file's :data:`_PLAN` entries to a built seed document and return it."""
    for project in seed["projects"]:
        plan = _PLAN.get((file_key, project["slug"]))
        if plan is not None:
            _apply_plan(project, plan)
    return seed
