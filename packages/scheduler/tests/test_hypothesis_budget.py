"""The collection guard that keeps per-test example counts on the active profile."""

from __future__ import annotations

import pytest

from tests.hypothesis_budget import examples, hard_coded_budgets


def test_gate_counts_are_unchanged_and_deeper_profiles_scale_them() -> None:
    counts = (30, 100, 200, 600)
    assert [examples(n, 200) for n in counts] == [30, 100, 200, 600]
    assert [examples(n, 50_000) for n in counts] == [750, 2_500, 5_000, 15_000]


@pytest.mark.parametrize(
    "source",
    [
        "@settings(max_examples=30)\ndef t(): ...",
        "@settings(max_examples=DRAWS)\ndef t(): ...",
        "settings(max_examples=2 * examples(5))",
    ],
)
def test_a_budget_outside_the_helpers_is_reported(source: str) -> None:
    assert hard_coded_budgets(source) == [1]


@pytest.mark.parametrize(
    "source",
    [
        "settings(max_examples=examples(30))",
        "settings(max_examples=fixed_sample(2 * DRAWS))",
        "settings(deadline=None)",
    ],
)
def test_a_budget_through_the_helpers_is_accepted(source: str) -> None:
    assert hard_coded_budgets(source) == []
