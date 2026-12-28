"""The library reference's "Limits for embedders" table must match the exported caps (#4167).

The docs-site page ``embedding/scheduler-reference.md`` carries a "Limits for
embedders" table that documents the numeric value of
every exported ``MAX_*``/``MC_*`` validator cap for an embedder deciding whether the
defaults fit their use case. Nothing else checks that the table's numbers still match
the constants the engine actually enforces — a cap could be retuned in ``engine/limits.py``
and the page would keep quoting the old value until a human happened to notice.
This test parses the table out of the page and asserts every row against
``getattr(trueppm_scheduler, name)``, in both directions, so neither a stale documented
value nor an undocumented cap can slip past it.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

import trueppm_scheduler as ts
from trueppm_scheduler import engine as _engine


def _docs_page(relative: str) -> Path:
    """A docs-site page, found by walking ancestors (mutmut copies sit deeper, #4880).

    The caps table and the summary-link rule moved off the README in #5490. A
    standalone package tree (the sdist) has no website, so the test skips there.
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "website/src/content/docs" / relative
        if candidate.is_file():
            return candidate
    pytest.skip("website docs tree is not present (standalone scheduler package)")


# The caps the reference page's "Limits for embedders" table documents. Kept as an explicit
# set (rather than reusing test_public_surface's _VALIDATOR_CAPS) because that list is
# the full exported surface, including caps the table is free to omit; this test's job
# is specifically the table's own completeness and accuracy, not the export surface.
_DOCUMENTED_CAPS = frozenset(
    {
        "MAX_DURATION_DAYS",
        "MAX_LAG_DAYS",
        "MAX_PROJECT_SPAN_DAYS",
        "MAX_PROJECT_WORK_DAYS",
        "MAX_DEPENDENCIES",
        "MAX_EXPANDED_EDGES",
        "MAX_CALENDAR_EXCEPTIONS",
        "MAX_CALENDAR_SCAN_DAYS",
        "MAX_LAG_DELTA_CELLS",
        "MAX_INDEX_CELLS",
        "MAX_VELOCITY_SPRINTS",
        "MC_SENSITIVITY_CAP",
        "MC_TARGET_CAP",
        "_MAX_RUNS_ABSOLUTE",
        "_MAX_SAMPLE_CELLS",
    }
)


def _actual(name: str) -> int:
    """Resolve a documented cap from where the page says it lives.

    A public cap (no leading underscore) is documented as exported from the top-level
    package, so it is read there and a missing export raises ``AttributeError``; an
    ``engine`` fallback would let a cap that is documented as exported pass while
    ``from trueppm_scheduler import NAME`` raises ``ImportError`` (#5022). Only the
    underscore-prefixed caps (``_MAX_RUNS_ABSOLUTE``, ``_MAX_SAMPLE_CELLS``) are
    documented as not exported, so those are read from ``engine`` directly.
    """
    if name.startswith("_"):
        return getattr(_engine, name)
    return getattr(ts, name)


def _parse_limits_table() -> dict[str, int]:
    """Extract {cap_name: documented_value} from the page's "Limits for embedders" table.

    The table lives between the "### Limits for embedders" heading and the next
    "```python" fenced block; each row has the shape
    ``| `NAME` | `VALUE` | description |``.
    """
    text = _docs_page("embedding/scheduler-reference.md").read_text()
    section_start = text.index("### Limits for embedders")
    section_end = text.index("```python", section_start)
    section = text[section_start:section_end]

    values: dict[str, int] = {}
    for match in re.finditer(r"\|\s*`([A-Z_]+)`\s*\|\s*`(\d+)`\s*\|", section):
        name, raw_value = match.groups()
        values[name] = int(raw_value)
    return values


class TestLimitsTableContract:
    def test_table_documents_exactly_the_expected_caps(self) -> None:
        documented = _parse_limits_table()
        assert set(documented) == _DOCUMENTED_CAPS, (
            "reference page 'Limits for embedders' table and this test's expected cap set "
            f"disagree; documented-only={sorted(set(documented) - _DOCUMENTED_CAPS)}, "
            f"missing-from-table={sorted(_DOCUMENTED_CAPS - set(documented))}"
        )

    def test_table_values_match_the_exported_constants(self) -> None:
        documented = _parse_limits_table()
        mismatched = {
            name: (documented_value, _actual(name))
            for name, documented_value in documented.items()
            if documented_value != _actual(name)
        }
        assert not mismatched, (
            "reference page 'Limits for embedders' table has drifted from the exported "
            f"constants (documented, actual): {mismatched}"
        )


class TestSummaryFanOutStatement:
    """The conventions page's #4437 statement must match the engine (#4706, #4437).

    FF/SF links into a summary used to fan out to every leaf; since #4437 they are
    refused. Pin the wording and the engine behavior it describes.
    """

    def test_conventions_page_states_ff_sf_into_summary_is_rejected(self) -> None:
        text = " ".join(_docs_page("features/scheduler-conventions.md").read_text().split())
        assert "An **FF or SF link into a summary task** is rejected" in text
        assert "FF/SF links *into* a summary fan out to every leaf" not in text

    def test_engine_rejects_ff_and_sf_into_a_summary(self) -> None:
        from datetime import timedelta

        from trueppm_scheduler import Dependency, DependencyType, Task
        from trueppm_scheduler.engine import InvalidScheduleInput

        for dep_type in (DependencyType.FF, DependencyType.SF):
            tasks = [Task(id=i, name=i, duration=timedelta(days=1)) for i in "XSAB"]
            with pytest.raises(InvalidScheduleInput, match="into summary task"):
                _engine.expand_summary_dependencies(
                    tasks,
                    [Dependency(predecessor_id="X", successor_id="S", dep_type=dep_type)],
                    {"S": ["A", "B"]},
                )
