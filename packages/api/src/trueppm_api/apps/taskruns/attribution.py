"""Who may be told which person started a run.

Some task types name their runner only to an audience an owning app configures. That
app sits above ``taskruns`` in the layering, so it registers its rule here.
The registrant is the OSS ``scheduling`` app (ADR-0144).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

#: ``(request, project) -> may the caller see who started runs of this task type``.
InitiatorRule = Callable[[Any, Any], bool]

#: Task types with an audience rule. One with no rule registered names nobody.
RESTRICTED_TASK_NAMES = frozenset({"scheduling.monte_carlo"})

_rules: dict[str, InitiatorRule] = {}


def register_initiator_rule(task_name: str, rule: InitiatorRule) -> None:
    """Register the audience rule for ``task_name``."""
    _rules[task_name] = rule


def initiator_visible(task_name: str, request: Any, project: Any) -> bool:
    """Whether ``request`` may be told who started a ``task_name`` run of ``project``."""
    if task_name not in RESTRICTED_TASK_NAMES:
        return True
    rule = _rules.get(task_name)
    return rule is not None and request is not None and rule(request, project)
