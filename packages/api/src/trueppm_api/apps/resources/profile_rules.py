"""Which profile fields apply to which resource kind, as plain rules.

No Django import: ``validate_seed`` applies these too, and it must run without a configured
Django. A test holds the kind names to ``ResourceKind``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from decimal import Decimal
from typing import Any, NamedTuple

PERSON = "person"

#: Kind name to the label used in messages.
KIND_LABELS: dict[str, str] = {
    PERSON: "Person",
    "ai_agent": "AI agent",
    "machine": "Machine",
    "crew": "Crew",
}


class ProfileError(NamedTuple):
    """One refusal: what to say, and the stable code a client branches on."""

    message: str
    code: str


#: Every kind but a person.
NON_HUMAN_KINDS: frozenset[str] = frozenset(KIND_LABELS) - {PERSON}

#: The stored profile fields and the kinds that may carry each. A person carries none:
#: throughput or review figures on a person would be a performance record.
PROFILE_FIELD_KINDS: dict[str, frozenset[str]] = {
    "throughput": NON_HUMAN_KINDS,
    "review_hours_per_day": NON_HUMAN_KINDS,
    "review_minutes_per_unit": NON_HUMAN_KINDS,
    "reviewer": NON_HUMAN_KINDS,
    "agent": frozenset({"ai_agent"}),
    "usage_ceiling": frozenset({"ai_agent", "machine"}),
    "usage_ceiling_unit": frozenset({"ai_agent", "machine"}),
}


#: Most kinds of task one resource may list: a planning aid, not a catalog.
MAX_TASK_KINDS = 20


_NOT_WHOLE = ProfileError(
    "A non-human resource holds a whole number of tasks at once, 1 or more.",
    code="concurrency_not_whole",
)


def override_error(kind: str, override: Decimal) -> ProfileError | None:
    """Why a roster row may not hold this ``units_override`` for a resource of ``kind``.

    On a non-human the override counts tasks at once on that project, so it is whole.
    0 stays allowed: rostered there with no capacity there.
    """
    if kind in NON_HUMAN_KINDS and (override < 0 or override != override.to_integral_value()):
        return ProfileError(
            "A non-human resource holds a whole number of tasks at once on a project, 0 or more.",
            code="concurrency_not_whole",
        )
    return None


def task_kind_key(name: str) -> str:
    """What makes two kind-of-task names the same: case and spacing are ignored."""
    return " ".join(name.split()).casefold()


def task_kind_errors(rows: Sequence[Mapping[str, Any]]) -> dict[int, tuple[str, ProfileError]]:
    """Why these kinds of task may not stand together, keyed by position in the list.

    A row with neither figure would only repeat the resource's own, so it is refused
    rather than stored as a second copy of the fallback.
    """
    errors: dict[int, tuple[str, ProfileError]] = {}
    seen: set[str] = set()
    for i, row in enumerate(rows):
        key = task_kind_key(row["name"])
        if key in seen:
            errors[i] = (
                "name",
                ProfileError(
                    "This kind of task is listed twice. Names ignore upper and lower case.",
                    code="task_kind_duplicate",
                ),
            )
        elif row.get("throughput") is None and row.get("review_minutes_per_unit") is None:
            errors[i] = (
                "throughput",
                ProfileError(
                    "Give this kind of task a throughput or a review time of its own.",
                    code="task_kind_empty",
                ),
            )
        seen.add(key)
    return errors


def profile_errors(
    kind: str, values: Mapping[str, Any], max_units: Decimal
) -> dict[str, ProfileError]:
    """Why a resource of ``kind`` may not hold these values, keyed by field.

    Args:
        kind: The kind the resource would have after the write.
        values: Its profile fields after the write, with its ``task_kinds`` rows; an
            absent key counts as null.
        max_units: Its ``max_units`` after the write. On a non-human this is how many
            tasks it holds at once, so half a task is refused rather than rounded.

    Returns:
        One coded error per offending field; empty when the profile is consistent.
    """
    label = KIND_LABELS[kind]
    errors: dict[str, ProfileError] = {}
    for name, kinds in PROFILE_FIELD_KINDS.items():
        if values.get(name) is not None and kind not in kinds:
            errors[name] = ProfileError(
                f"This field does not apply to the kind {label}. Send null to clear it.",
                code="field_not_for_kind",
            )
    if values.get("task_kinds") and kind not in NON_HUMAN_KINDS:
        errors["task_kinds"] = ProfileError(
            f"This field does not apply to the kind {label}. Send an empty list to clear it.",
            code="field_not_for_kind",
        )
    if not errors and (values.get("usage_ceiling") is None) != (
        values.get("usage_ceiling_unit") is None
    ):
        missing = "usage_ceiling" if values.get("usage_ceiling") is None else "usage_ceiling_unit"
        errors[missing] = ProfileError(
            "A usage ceiling needs both a number and a unit.", code="usage_ceiling_incomplete"
        )
    if kind in NON_HUMAN_KINDS and (max_units < 1 or max_units != max_units.to_integral_value()):
        errors["max_units"] = _NOT_WHOLE
    return errors
