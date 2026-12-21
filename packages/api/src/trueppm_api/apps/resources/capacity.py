"""Effective per-project resource capacity — the one place the override resolves.

``ProjectResource.units_override`` is a **per-project** capacity statement ("this
person is only half on this project"). Every per-project capacity read must resolve
it the same way, or two adjacent surfaces report different numbers for the same
person on the same day (#3574).

A capacity is also published with its **source** (ADR-1686): "half-allocated to this
project" and "works half-time" are the same number and opposite management facts. So
the resolution returns an :class:`EffectiveCapacity`, and a read that emits the units
emits :func:`capacity_fields`, never the bare number.

The fallback expression itself was duplicated across the model, the serializer and
the utilization engine (#1582). Every Python resolution now goes through
:func:`resolve_capacity`. There is exactly ONE other copy, and it is unavoidable:
``annotate_tasks_queryset`` resolves the same rule SQL-side as
``Coalesce("units_override", "resource__max_units")`` because the comparison happens
inside a subquery's HAVING. Keep the two in step; do not add a third.

Cross-project reads (``resource-contention``, and any other span that aggregates
several projects at once) deliberately keep ``Resource.max_units``: a slice of one
person's time on one project is not a statement about their total capacity, and the
slices are not additive.

This module is the OSS-side read surface for that fact. A cross-project consumer that
aggregates per-project capacity must **call** :func:`projects_effective_units` rather
than re-derive the fallback — a second copy of it is how #3574 happened, and any
reimplementation reaching for ``units_override or max_units`` gets the legitimate ``0``
wrong.
"""

from __future__ import annotations

from decimal import Decimal
from typing import TYPE_CHECKING, Any, NamedTuple

from django.db import models
from rest_framework import serializers

if TYPE_CHECKING:
    from collections.abc import Iterable

# Stand-in when a resource row carries no capacity at all. Mirrors
# ``Resource.max_units``' own model default (full time), rendered at the field's two
# decimal places so a fallback and a stored value serialize identically.
DEFAULT_MAX_UNITS = Decimal("1.00")


class CapacitySource(models.TextChoices):
    """Which stored fact an effective capacity came from (ADR-1686).

    Published as an open enum, so a later denominator is a new value here and not a
    new response shape.
    """

    PROJECT_OVERRIDE = "project_override", "Roster override on this project"
    RESOURCE_DEFAULT = "resource_default", "The resource's own max units"
    ASSUMED_FULL_TIME = "assumed_full_time", "No stored capacity; full time assumed"


_SOURCE_HELP = (
    "Which stored fact the capacity beside this field came from: `project_override` "
    "(the roster's units_override on this project), `resource_default` (the resource's "
    "own max_units) or `assumed_full_time` (neither exists, so 1.0 is assumed)."
)


def max_units_source_field(note: str = "", **kwargs: Any) -> serializers.ChoiceField:
    """The ``max_units_source`` field, declared once so every read describes it alike.

    Args:
        note: A sentence specific to the read, appended to the shared description.
        **kwargs: Passed to the field (``allow_null``).
    """
    return serializers.ChoiceField(
        choices=CapacitySource.choices,
        read_only=True,
        help_text=f"{_SOURCE_HELP} {note}".strip(),
        **kwargs,
    )


class EffectiveCapacity(NamedTuple):
    """A capacity together with the fact it was read from."""

    units: Decimal
    source: CapacitySource


def capacity_fields(capacity: EffectiveCapacity) -> dict[str, str]:
    """The two response keys every read that emits a capacity carries."""
    return {"max_units": f"{capacity.units:.2f}", "max_units_source": capacity.source.value}


def resolve_capacity(
    units_override: Decimal | None,
    max_units: Decimal | None,
) -> EffectiveCapacity:
    """Resolve one resource's effective capacity on one project.

    Args:
        units_override: ``ProjectResource.units_override`` for this (project,
            resource) pair, or ``None`` when the pair has no roster row or the
            roster row sets no override.
        max_units: ``Resource.max_units``, the resource's default capacity.

    Returns:
        The override when one is set, otherwise the resource default, with its source.

    ``units_override`` is nullable **and** ``0`` is a legitimate stored value — a
    person rostered on a project but holding no capacity there. The test is
    therefore ``is not None`` and never truthiness: ``units_override or max_units``
    would silently promote a deliberate 0 back to full time, which is the inverse of
    what the override was set to say.
    """
    if units_override is not None:
        return EffectiveCapacity(Decimal(units_override), CapacitySource.PROJECT_OVERRIDE)
    if max_units is not None:
        return EffectiveCapacity(Decimal(max_units), CapacitySource.RESOURCE_DEFAULT)
    return EffectiveCapacity(DEFAULT_MAX_UNITS, CapacitySource.ASSUMED_FULL_TIME)


def project_capacities(project_id: Any) -> dict[str, EffectiveCapacity]:
    """Map ``str(resource_id) -> effective capacity`` for one project's roster.

    One query. Resources with assignments on the project but no roster row are
    absent from the map by construction — callers fall back to
    ``Resource.max_units`` for those, which is what an unrostered assignee's
    capacity is.
    """
    return projects_capacities([project_id]).get(str(project_id), {})


def resource_capacity(project_id: Any, resource: Any) -> EffectiveCapacity:
    """One resource's effective capacity on one project — a single-row lookup.

    For callers that need exactly one pair. Hits the
    ``uniq_project_resource_project_resource`` unique index rather than reading the
    whole roster; use :func:`project_capacities` when several are needed.
    Falls back to ``resource.max_units`` when the resource is not on the roster.
    """
    from trueppm_api.apps.resources.models import ProjectResource

    row = (
        ProjectResource.objects.filter(
            project_id=project_id, resource_id=resource.pk, is_deleted=False
        )
        .values_list("units_override")
        .first()
    )
    return resolve_capacity(row[0] if row is not None else None, resource.max_units)


def projects_capacities(
    project_ids: Iterable[Any],
) -> dict[str, dict[str, EffectiveCapacity]]:
    """Batched :func:`project_capacities` — one query for many projects.

    Returns ``{str(project_id): {str(resource_id): capacity}}``. Callers that span
    several projects (the batched sprint capacity path, #1012) use this so threading
    the override does not reintroduce a per-project query.
    """
    from trueppm_api.apps.resources.models import ProjectResource

    ids = [pid for pid in project_ids if pid is not None]
    if not ids:
        return {}

    out: dict[str, dict[str, EffectiveCapacity]] = {}
    rows = ProjectResource.objects.filter(project_id__in=ids, is_deleted=False).values_list(
        "project_id", "resource_id", "units_override", "resource__max_units"
    )
    for project_id, resource_id, units_override, max_units in rows:
        out.setdefault(str(project_id), {})[str(resource_id)] = resolve_capacity(
            units_override, max_units
        )
    return out


def projects_effective_units(project_ids: Iterable[Any]) -> dict[str, dict[str, Decimal]]:
    """:func:`projects_capacities` reduced to the units, for a caller that only divides."""
    return {
        pid: {rid: capacity.units for rid, capacity in by_resource.items()}
        for pid, by_resource in projects_capacities(project_ids).items()
    }


def project_user_capacities(project_id: Any) -> dict[Any, EffectiveCapacity]:
    """Map ``user_id -> capacity`` for everyone who can own a task on one project.

    The Python twin of ``annotate_tasks_queryset``'s ``_capacity``, for publishing the
    denominator behind a task's over-allocation flag: the roster row of a resource
    linked to the user, else the user's own live ``Resource``. A user absent from the
    map has no resource at all, which callers read as :func:`resolve_capacity` of
    nothing (full time assumed). Several rows for one user tie-break by name, as in
    the SQL. Two queries, whatever the number of tasks or people.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

    out: dict[Any, EffectiveCapacity] = {}
    for user_id, units_override, max_units in (
        ProjectResource.objects.filter(
            project_id=project_id, is_deleted=False, resource__user__isnull=False
        )
        .order_by("resource__name", "pk")
        .values_list("resource__user_id", "units_override", "resource__max_units")
    ):
        out.setdefault(user_id, resolve_capacity(units_override, max_units))

    owners = Q(
        user_id__in=Task.objects.filter(project_id=project_id, assignee__isnull=False).values(
            "assignee_id"
        )
    ) | Q(
        user_id__in=TaskResource.objects.filter(
            task__project_id=project_id, resource__user__isnull=False
        ).values("resource__user_id")
    )
    for user_id, max_units in (
        Resource.objects.filter(owners, is_deleted=False)
        .order_by("name", "pk")
        .values_list("user_id", "max_units")
    ):
        out.setdefault(user_id, resolve_capacity(None, max_units))
    return out
