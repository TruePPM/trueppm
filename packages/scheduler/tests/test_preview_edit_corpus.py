"""The committed preview-edit corpus is what this engine produces (#5465).

The web package compares its drag preview with ``corpus.json``. That comparison means
nothing if the file is stale, so an engine change that moves a recorded date fails
here until the file is regenerated, and the regenerated file then runs the web test.
"""

from __future__ import annotations

import os

from .preview_edit_corpus import CASES_PER_KIND, CORPUS_PATH, build_corpus, render


def test_committed_corpus_matches_the_engine() -> None:
    cases = build_corpus()
    if os.environ.get("REGEN_PREVIEW_EDITS") == "1":
        CORPUS_PATH.write_text(render(cases), encoding="utf-8")
    committed = CORPUS_PATH.read_text(encoding="utf-8").splitlines()
    current = render(cases).splitlines()
    stale = [i for i, (a, b) in enumerate(zip(committed, current, strict=False), 1) if a != b]
    assert committed == current, (
        f"{CORPUS_PATH.name} is not what the engine produces now (lines {stale[:5]}). If the "
        "engine change is intended, run REGEN_PREVIEW_EDITS=1 pytest "
        "tests/test_preview_edit_corpus.py, then the web test "
        "src/workers/cpmEngine.editDifferential.test.ts: a new difference there means the "
        "drag preview now disagrees with the server."
    )


def test_corpus_exercises_what_it_claims_to() -> None:
    """A generator tweak that stops drawing a feature would leave the web test green."""
    cases = build_corpus()
    rows = [row for case in cases for row in case["tasks"]]
    links = [link for case in cases for link in case["links"]]
    assert len(cases) == 2 * CASES_PER_KIND
    assert {link[2] for link in links} == {"FS", "SS", "FF", "SF"}
    assert min(link[3] for link in links) < 0 < max(link[3] for link in links)
    assert sum(1 for row in rows if row.get("external")) > 50
    assert sum(1 for row in rows if "sprint_start" in row) > 50
    assert any(0 < r.get("percent_complete", 0) < 100 for r in rows)
    assert any(r.get("percent_complete") == 100 for r in rows)
    assert len({case["calendar"]["working_days"] for case in cases}) == 3
    moved = sum(
        1
        for case in cases
        for row in case["tasks"]
        if row["id"] != case["task"]
        and not row.get("external")
        and row["bar"] != case["after"][row["id"]]
    )
    assert moved > 100, "too few edits move another task for the comparison to mean much"
