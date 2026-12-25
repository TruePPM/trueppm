"""Shared pytest/Hypothesis configuration for the scheduler test suite.

Two Hypothesis profiles back the two-tier contract-fuzzing strategy (#1456):

* ``gate`` (default) — deterministic and fast, for the blocking ``scheduler:test``
  CI job and local runs. ``derandomize=True`` fixes the example stream from a
  seed derived from the test name, so the same inputs are generated on every run:
  a property fuzzer on the PR-blocking path must never flake the gate by failing
  on a *different* input than the one the previous pipeline saw.

* ``deep`` — stochastic and exhaustive, for the scheduled ``scheduler:fuzz-deep``
  job only (never on MR pipelines). Cranks ``max_examples``, lets Hypothesis vary
  the stream, and saves each failing example so the next run replays it first. A
  finding here is triaged into a deterministic regression case in
  ``test_redteam_hardening.py``.

A per-test count overrides the profile, so write it as ``examples(n)`` or
``fixed_sample(n)`` (``hypothesis_budget.py``); collection rejects anything else.

Select with ``HYPOTHESIS_PROFILE=deep``; the example budget for the deep profile
is overridable with ``FUZZ_MAX_EXAMPLES``.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from hypothesis import HealthCheck, settings
from hypothesis.database import DirectoryBasedExampleDatabase

from tests.hypothesis_budget import hard_coded_budgets

# The engine's hard caps (MAX_PROJECT_SPAN_DAYS, MAX_DURATION_DAYS, …) bound the
# work per example, so a single example is never pathologically slow on its own;
# suppress the per-example ``too_slow`` health check so a cold CI runner's first
# few (JIT/import-warm) examples don't abort the run. The contract property
# enforces its own hard hang ceiling via an in-test SIGALRM watchdog instead.
_COMMON = {
    "deadline": None,
    "suppress_health_check": [HealthCheck.too_slow],
    "print_blob": True,
}

settings.register_profile("gate", max_examples=200, derandomize=True, **_COMMON)
settings.register_profile(
    "deep",
    max_examples=int(os.environ.get("FUZZ_MAX_EXAMPLES", "50000")),
    derandomize=False,
    # Named, not inherited: under ``CI`` Hypothesis defaults ``database`` to None, so a
    # nightly failure was never saved and never replayed. Relative to the working
    # directory, as Hypothesis's own default is: the job runs in packages/scheduler and
    # caches .hypothesis/ there.
    database=DirectoryBasedExampleDatabase(".hypothesis/examples"),
    **_COMMON,
)

settings.load_profile(os.environ.get("HYPOTHESIS_PROFILE", "gate"))


def _reject_hard_coded_budgets(items: list[pytest.Item]) -> None:
    """Fail collection for a ``max_examples`` that would not follow the active profile."""
    found = [
        f"{path.name}:{line}"
        for path in sorted({Path(str(item.path)) for item in items})
        for line in hard_coded_budgets(path.read_text(encoding="utf-8"))
    ]
    if found:
        raise pytest.UsageError(
            "max_examples must be examples(n) or fixed_sample(n) from "
            "tests/hypothesis_budget.py, so scheduler:fuzz-deep deepens it: " + ", ".join(found)
        )


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Fail collection for a Hypothesis property that lacks ``@pytest.mark.fuzz``.

    ``scheduler:fuzz-deep`` selects with ``-m fuzz``, so an unmarked ``@given``
    test runs only under the fixed 200-example gate profile and is never
    deepened -- silently, because the ``other`` shard treats "nothing selected"
    as success (#4716).
    """
    _reject_hard_coded_budgets(items)
    unmarked = [
        item.nodeid
        for item in items
        if getattr(getattr(item, "obj", None), "is_hypothesis_test", False)
        and item.get_closest_marker("fuzz") is None
    ]
    if unmarked:
        listing = "\n  ".join(unmarked)
        raise pytest.UsageError(
            "Hypothesis properties must carry @pytest.mark.fuzz so scheduler:fuzz-deep "
            f"deepens them:\n  {listing}"
        )


def pytest_terminal_summary(terminalreporter: pytest.TerminalReporter) -> None:
    """Print generator acceptance rates recorded with ``record_property`` (#4671).

    ``-q`` hides a passing test's output, so the rate a property floors would
    otherwise be visible only on failure.
    """
    lines = [
        f"{report.nodeid}: {value}"
        for reports in terminalreporter.stats.values()
        for report in reports
        for key, value in getattr(report, "user_properties", ())
        if key == "acceptance_rate" and getattr(report, "when", "call") == "call"
    ]
    if lines:
        terminalreporter.write_sep("-", "generator acceptance rate")
        for line in lines:
            terminalreporter.write_line(line)


def pytest_configure(config: pytest.Config) -> None:
    """Register ``slow`` and ``wall_clock`` here, not in pyproject.toml (#3825).

    The scheduler pyproject is an input to the ci-api image tag digest, so adding a
    marker there would force a CI_API_TAG bump for a test-only change.
    """
    config.addinivalue_line(
        "markers", "slow: at-the-cap benchmarks; also need TRUEPPM_SLOW_BENCH=1 to run"
    )
    # Serial leg: pytest-xdist contention and coverage tracing both stretch elapsed time,
    # so budgets set for one uncontended process flake under `-n` (CI: -m wall_clock).
    config.addinivalue_line(
        "markers",
        "wall_clock: asserts on elapsed time; CI runs these serially, outside the xdist leg",
    )
