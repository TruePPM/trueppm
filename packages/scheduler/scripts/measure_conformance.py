#!/usr/bin/env python3
"""Measure the two report numbers that need the engine to run (#5114).

``scripts/gen-scheduler-conformance-report.py`` is stdlib-only and runs where the engine's
dependencies are not installed, so the release job runs this first and hands it the JSON.

* MS Project parity: saved early start / early finish dates matched by ``schedule()``,
  out of those compared, over ``tests/fixtures/msproject/*.json``.
* Result stability: for every frozen stamp under ``tests/fixtures/stability/``, how many
  cases the current engine now answers differently. A case that only gained or lost
  fields is counted apart from one whose values changed. A case the current engine
  refuses counts as changed.

Usage: ``measure_conformance.py OUT.json`` (needs numpy and pytest installed).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

PKG = Path(__file__).resolve().parent.parent
# Run as a script, nothing is installed: read the engine and the tests from the tree.
# Imported (by its test), the session's own engine is measured and sys.path is left alone.
if __name__ == "__main__":
    sys.path[:0] = [str(PKG / "src"), str(PKG)]

from tests import test_result_stability as stability  # noqa: E402

from trueppm_scheduler import Project, schedule  # noqa: E402


def msproject_parity() -> dict[str, int]:
    """Count the saved MS Project dates ``schedule()`` reproduces."""
    matched = compared = 0
    files = sorted((PKG / "tests" / "fixtures" / "msproject").glob("*.json"))
    for path in files:
        doc = json.loads(path.read_text(encoding="utf-8"))
        got = {t.id: t for t in schedule(Project.from_dict(doc["project"])).tasks}
        for task_id, saved in doc["expected"].items():
            for field in ("early_start", "early_finish"):
                compared += 1
                matched += str(getattr(got[task_id], field)) == saved[field]
    if not compared:
        raise SystemExit("no MS Project fixture rows were compared")
    return {"matched": matched, "compared": compared, "fixtures": len(files)}


def values_differ(expected: Any, actual: Any) -> bool:
    """True when a value present on both sides differs; added or removed keys are ignored."""
    if isinstance(expected, dict) and isinstance(actual, dict):
        return any(values_differ(expected[k], actual[k]) for k in expected.keys() & actual.keys())
    if isinstance(expected, list) and isinstance(actual, list):
        return len(expected) != len(actual) or any(map(values_differ, expected, actual))
    return bool(expected != actual)


def stability_diffs() -> list[dict[str, Any]]:
    """Count, per frozen stamp, the cases the current engine answers differently."""
    out: list[dict[str, Any]] = []
    for path in stability._stamps():
        cases = json.loads(path.read_text(encoding="utf-8"))["cases"]
        row = {"stamp": path.parent.name, "cases": len(cases)}
        row.update(changed=0, schedule_changed=0, monte_carlo_changed=0, fields_only=0)
        for case in cases:
            try:
                # A stamp holds JSON, so compare the run in its JSON form.
                run = json.loads(json.dumps(stability._run(case["project"])))
            except ValueError:  # the engine's input errors subclass ValueError
                run = None
            sched = run is None or values_differ(case["schedule"], run["schedule"])
            mc = run is None or values_differ(case["monte_carlo"], run["monte_carlo"])
            row["schedule_changed"] += sched
            row["monte_carlo_changed"] += mc
            row["changed"] += sched or mc
            if not (sched or mc):
                row["fields_only"] += any(run[k] != case[k] for k in ("schedule", "monte_carlo"))
        out.append(row)
    if not out:
        raise SystemExit("no result-stability stamp was found")
    return out


def main(out: str) -> int:
    """Write both measurements to ``out``."""
    result = {"msproject": msproject_parity(), "stability": stability_diffs()}
    Path(out).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
