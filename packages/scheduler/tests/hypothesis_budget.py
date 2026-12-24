"""Per-test Hypothesis example budgets that follow the active profile (see ``conftest.py``).

A literal ``max_examples`` overrides the profile, so ``scheduler:fuzz-deep`` would run
that property the same number of times as a merge request does. Every per-test value
therefore goes through :func:`examples` (a fuzz budget, deepened with the profile) or
:func:`fixed_sample` (a measurement over a fixed seeded sample, whose floor assertions
depend on its size). :func:`hard_coded_budgets` enforces that at collection.
"""

from __future__ import annotations

import ast

from hypothesis import settings

#: ``max_examples`` of the ``gate`` profile.
GATE_EXAMPLES = 200
#: A property with its own count was given one because an example is costly, so it grows
#: by ``profile / _DEEPENING_UNIT`` (25x at the 50,000 of ``deep``), not by
#: ``profile / GATE_EXAMPLES``: at 250x the duration-layout property alone needs about an
#: hour, past the ``scheduler:fuzz-deep`` shard budget.
_DEEPENING_UNIT = 2000

_SIZING_HELPERS = frozenset({"examples", "fixed_sample"})


def examples(gate_count: int, profile: int | None = None) -> int:
    """``gate_count`` examples under ``gate``, more under a deeper profile.

    Under a profile of ``N`` examples the count is ``gate_count * N / 2000``, never above
    ``N`` and never below ``gate_count``, so ``gate`` runs ``gate_count`` itself.
    ``profile`` defaults to the loaded profile's ``max_examples``.
    """
    n = settings.default.max_examples if profile is None else profile
    return max(gate_count, min(n, gate_count * n // _DEEPENING_UNIT))


def fixed_sample(count: int) -> int:
    """A sample size that must not follow the profile (acceptance and reach rates)."""
    return count


def hard_coded_budgets(source: str) -> list[int]:
    """Line numbers of each ``max_examples=`` in ``source`` that bypasses the helpers."""
    return [
        keyword.value.lineno
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.Call)
        for keyword in node.keywords
        if keyword.arg == "max_examples"
        and not (
            isinstance(keyword.value, ast.Call)
            and isinstance(keyword.value.func, ast.Name)
            and keyword.value.func.id in _SIZING_HELPERS
        )
    ]
