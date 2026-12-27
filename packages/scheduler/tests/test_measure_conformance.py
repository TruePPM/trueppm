"""The release report's measured numbers (#5114)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "measure_conformance.py"
_SPEC = importlib.util.spec_from_file_location("measure_conformance", SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
measure = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(measure)


def test_an_added_field_is_not_a_changed_value() -> None:
    assert not measure.values_differ({"a": [{"x": 1}]}, {"a": [{"x": 1, "y": 2}], "b": 3})
    assert measure.values_differ({"a": [{"x": 1}]}, {"a": [{"x": 2}]})
    assert measure.values_differ({"a": [1]}, {"a": [1, 2]})


def test_every_saved_ms_project_date_is_compared() -> None:
    got = measure.msproject_parity()
    assert got["compared"] > 0
    assert got["matched"] == got["compared"]


def test_the_current_stamp_has_no_diffs() -> None:
    rows = {r["stamp"]: r for r in measure.stability_diffs()}
    current = rows[measure.stability.CURRENT_STAMP]
    assert (current["changed"], current["fields_only"]) == (0, 0)
    assert current["cases"] > 0
