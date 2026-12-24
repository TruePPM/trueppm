"""Effective per-project resource capacity — the one place the override resolves.

``ProjectResource.units_override`` is a **per-project** capacity statement ("this
person is only half on this project"). Every per-project capacity read must resolve
it the same way, or two adjacent surfaces report different numbers for the same
person on the same day (#3574).

A capacity is also published with its **source** (ADR-1686): "half-allocated to this
project" and "works half-time" are the same number and opposite management facts. So
the resolution returns an :class:`EffectiveCapacity`, and a read that emits the units
emits :func:`capacity_fields`, never the bare number.

The workspace member's availability baseline (#542) **caps** that figure on the days it
is in effect (#5113). So a capacity can change inside one window, and every lookup here
returns a :class:`CapacityProfile`, which a caller asks for a day or a range. The rule,
stated once in :meth:`CapacityProfile.on` and in ADR-1686: the smaller of the two wins,
never their product. A baseline and a ``max_units`` are both "share of full time", so
multiplying them would count one part-time contract twice.

The fallback expression itself was duplicated across the model, the serializer and
the utilization engine (#1582). Every Python resolution now goes through
:func:`resolve_capacity`. There is exactly ONE other copy, and it is unavoidable:
``annotate_tasks_queryset`` resolves the same rule SQL-side (the ``Coalesce`` of the
override and the default, and the baseline cap) because the comparison happens inside a
subquery. Keep the two in step; do not add a third.

Cross-project reads (``resource-contention``, people load, the allocation check) use
:func:`own_capacity`: ``Resource.max_units`` and the baseline, never an override. A
slice of one person's time on one project is not a statement about their total
capacity, and the slices are not additive.

This module is the OSS-side read surface for that fact. A cross-project consumer that
aggregates per-project capacity must **call** :func:`projects_effective_units` rather
than re-derive the fallback — a second copy of it is how #3574 happened, and any
reimplementation reaching for ``units_override or max_units`` gets the legitimate ``0``
wrong.
"""

from __future__ import annotations

import datetime
from decimal import Decimal
from typing import TYPE_CHECKING, Any, NamedTuple

from django.db import models
from django.utils import timezone
from rest_framework import serializers

from trueppm_api.core.schema_fields import DecimalStringField

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Mapping

    from rest_framework.request import Request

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
    MEMBER_AVAILABILITY = "member_availability", "The workspace member's availability baseline"


_SOURCE_HELP = (
    "Which stored fact the capacity beside this field came from: `project_override` "
    "(the roster's units_override on this project), `resource_default` (the resource's "
    "own max_units), `assumed_full_time` (neither exists, so 1.0 is assumed) or "
    "`member_availability` (the person's workspace availability baseline is lower than "
    "that figure, so it is the capacity while it is in effect)."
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


_ONE_DAY = datetime.timedelta(days=1)


class AvailabilityBaseline(NamedTuple):
    """A workspace member's availability below full time, over inclusive optional bounds."""

    units: Decimal
    effective_from: datetime.date | None = None
    effective_to: datetime.date | None = None


class CapacityPeriod(NamedTuple):
    """A run of days with one capacity. A ``None`` bound is open."""

    start: datetime.date | None
    end: datetime.date | None
    capacity: EffectiveCapacity

    def clip(
        self, start: datetime.date, end: datetime.date
    ) -> tuple[datetime.date, datetime.date] | None:
        """This period's overlap with ``start``..``end`` inclusive, or ``None``."""
        lo = start if self.start is None else max(start, self.start)
        hi = end if self.end is None else min(end, self.end)
        return (lo, hi) if lo <= hi else None


class CapacityProfile(NamedTuple):
    """A person's capacity over time: a base figure and the baseline that may cap it."""

    base: EffectiveCapacity
    baseline: AvailabilityBaseline | None = None

    @property
    def capped(self) -> EffectiveCapacity:
        """The capacity while the baseline is in effect: the smaller figure, and its source.

        On a tie the base keeps its source, because the baseline changed nothing.
        """
        if self.baseline is None or self.baseline.units >= self.base.units:
            return self.base
        return EffectiveCapacity(self.baseline.units, CapacitySource.MEMBER_AVAILABILITY)

    def periods(self) -> list[CapacityPeriod]:
        """Every run of days with one capacity, in order, together covering all dates."""
        capped = self.capped
        if self.baseline is None or capped is self.base:
            return [CapacityPeriod(None, None, self.base)]
        start, end = self.baseline.effective_from, self.baseline.effective_to
        out = [CapacityPeriod(start, end, capped)]
        if start is not None:
            out.insert(0, CapacityPeriod(None, start - _ONE_DAY, self.base))
        if end is not None:
            out.append(CapacityPeriod(end + _ONE_DAY, None, self.base))
        return out

    def on(self, day: datetime.date) -> EffectiveCapacity:
        """The capacity on one day."""
        return self.lowest(day, day)

    def lowest(self, start: datetime.date, end: datetime.date) -> EffectiveCapacity:
        """The smallest capacity on any day of ``start``..``end`` inclusive.

        What a read publishes as the one ``max_units`` of a whole window. It is never
        above the capacity of a day in that window, so a client that divides by it can
        overstate a load and cannot hide one.
        """
        overlapping = [p.capacity for p in self.periods() if p.clip(start, end) is not None]
        return min(overlapping, key=lambda c: c.units, default=self.base)

    def unit_days(
        self,
        start: datetime.date,
        end: datetime.date,
        working_days: Callable[[datetime.date, datetime.date], int],
    ) -> float:
        """Capacity summed over the working days of ``start``..``end``, in unit-days.

        ``working_days(start, end)`` counts them under the caller's calendar.
        """
        total = 0.0
        for period in self.periods():
            clipped = period.clip(start, end)
            if clipped is not None:
                total += float(period.capacity.units) * working_days(*clipped)
        return total


class CapacityPeriodSerializer(serializers.Serializer[dict[str, Any]]):
    """One run of days with a single capacity (:func:`capacity_periods`)."""

    start = serializers.DateField(
        read_only=True, allow_null=True, help_text="First day, or null when open-ended."
    )
    end = serializers.DateField(
        read_only=True, allow_null=True, help_text="Last day (inclusive), or null when open-ended."
    )
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field()


def capacity_periods_field() -> CapacityPeriodSerializer:
    """The ``capacity_periods`` field of a read whose verdict the client computes (ADR-0031)."""
    return CapacityPeriodSerializer(
        many=True,
        read_only=True,
        help_text=(
            "The capacity day by day, as consecutive periods that together cover all "
            "dates. One entry unless a dated availability baseline starts or ends. "
            "Compare a day's units with the period that contains it; `max_units` beside "
            "this is the lowest capacity in the requested window."
        ),
    )


def capacity_periods(profile: CapacityProfile) -> list[dict[str, Any]]:
    """The wire form of :meth:`CapacityProfile.periods`."""
    return [
        {
            "start": p.start.isoformat() if p.start else None,
            "end": p.end.isoformat() if p.end else None,
            **capacity_fields(p.capacity),
        }
        for p in profile.periods()
    ]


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


def member_baselines(user_ids: Iterable[Any] | None = None) -> dict[Any, AvailabilityBaseline]:
    """Map ``user_id -> baseline`` for the workspace members below full availability.

    One query. ``None`` reads every such member, for a caller that meets its people
    only while it folds their assignments.

    100% is the default and cannot be told from "never set", so it states nothing and
    is left out: capping on it would cut a ``max_units`` of 1.2 to 1.0 for everybody.
    ``0`` is kept (extended leave).
    """
    from trueppm_api.apps.workspace.models import WorkspaceMembership

    rows = WorkspaceMembership.objects.filter(is_deleted=False, availability_percent__lt=100)
    if user_ids is not None:
        ids = {uid for uid in user_ids if uid is not None}
        if not ids:
            return {}
        rows = rows.filter(user_id__in=ids)
    return {
        user_id: AvailabilityBaseline(Decimal(percent) / 100, start, end)
        for user_id, percent, start, end in rows.values_list(
            "user_id",
            "availability_percent",
            "availability_effective_from",
            "availability_effective_to",
        )
    }


def stored_baseline(resource: Any) -> AvailabilityBaseline | None:
    """One loaded resource's baseline, read through its relations.

    The same answer as :func:`member_baselines`, for a model property that has only the
    row: ``resource__user__workspace_memberships`` prefetched makes it query-free.
    """
    if resource.user_id is None:
        return None
    for m in resource.user.workspace_memberships.all():
        if not m.is_deleted and m.availability_percent < 100:
            return AvailabilityBaseline(
                Decimal(m.availability_percent) / 100,
                m.availability_effective_from,
                m.availability_effective_to,
            )
    return None


def own_capacity(
    resource: Any, baselines: Mapping[Any, AvailabilityBaseline] | None = None
) -> CapacityProfile:
    """A person's capacity across every project: their own default and their baseline.

    Pass ``baselines`` (:func:`member_baselines`) when resolving several people. A
    resource linked to no user (a team, equipment) has no workspace member behind it,
    so no baseline.
    """
    if baselines is None:
        baselines = member_baselines([resource.user_id])
    baseline = baselines.get(resource.user_id) if resource.user_id is not None else None
    return CapacityProfile(resolve_capacity(None, resource.max_units), baseline)


class BaselineAccess(NamedTuple):
    """Whose availability baselines may shape the capacity one caller reads (ADR-1686).

    A baseline is a fact about a person (leave, part-time hours) that the workspace shows
    only to its admins, and a capped capacity discloses it. On a project it is for the
    people who staff it: Scheduler and above. Everyone reads their own. The default
    grants nothing, so a caller that cannot say who is reading gets uncapped figures.
    """

    user_id: Any = None
    #: Projects where the reader is Scheduler or above; ``None`` means every project.
    project_ids: frozenset[str] | None = frozenset()

    def allows(self, project_id: Any, user_id: Any) -> bool:
        """Whether a figure on ``project_id`` may be capped by ``user_id``'s baseline."""
        if user_id is None:
            return False
        if self.project_ids is None or str(project_id) in self.project_ids:
            return True
        return bool(user_id == self.user_id)


#: For a computation whose every reader is already known to be Scheduler or above.
EVERY_BASELINE = BaselineAccess(project_ids=None)


def baseline_access(request: Request, project_ids: Iterable[Any]) -> BaselineAccess:
    """The baselines the requester may see on ``project_ids``.

    At most one query, and none for a project whose role this request already read.
    """
    from trueppm_api.apps.access.models import Role
    from trueppm_api.apps.access.permissions import effective_project_roles

    granted = (
        pid
        for pid, role in effective_project_roles(request, project_ids).items()
        if role is not None and role >= Role.SCHEDULER
    )
    return BaselineAccess(getattr(request.user, "pk", None), frozenset(granted))


class CapacityLookup:
    """The per-project capacity of every person on some projects, in two queries.

    One reads the projects' rosters, one the workspace's baselines, so a read that spans
    several projects (the batched sprint capacity path, #1012) adds no per-project query.

    ``access`` is required: these figures go to readers of every role, and a baseline the
    reader may not see must be left out here rather than stripped from each response.
    """

    def __init__(self, project_ids: Iterable[Any], access: BaselineAccess) -> None:
        from trueppm_api.apps.resources.models import ProjectResource

        ids = [pid for pid in project_ids if pid is not None]
        self._access = access
        self._overrides: dict[tuple[str, str], Decimal | None] = {}
        self._baselines: dict[Any, AvailabilityBaseline] = {}
        if not ids:
            return
        self._overrides = {
            (str(project_id), str(resource_id)): units_override
            for project_id, resource_id, units_override in ProjectResource.objects.filter(
                project_id__in=ids, is_deleted=False
            ).values_list("project_id", "resource_id", "units_override")
        }
        self._baselines = member_baselines(
            None if access.project_ids is None or access.project_ids else [access.user_id]
        )

    def profile(
        self, project_id: Any, resource_id: Any, user_id: Any, max_units: Decimal | None
    ) -> CapacityProfile:
        """One person's capacity on one project.

        Somebody with assignments and no roster row has no override, so their own
        ``max_units`` is their capacity there.
        """
        override = self._overrides.get((str(project_id), str(resource_id)))
        return CapacityProfile(
            resolve_capacity(override, max_units),
            self._baselines.get(user_id) if self._access.allows(project_id, user_id) else None,
        )

    def of(self, project_id: Any, resource: Any) -> CapacityProfile:
        """:meth:`profile` for a loaded ``Resource``."""
        return self.profile(project_id, resource.pk, resource.user_id, resource.max_units)


def resource_capacity(project_id: Any, resource: Any, access: BaselineAccess) -> CapacityProfile:
    """One resource's capacity on one project — a single-row lookup.

    For callers that need exactly one pair. Hits the
    ``uniq_project_resource_project_resource`` unique index rather than reading the
    whole roster; use :class:`CapacityLookup` when several are needed.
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
    allowed = access.allows(project_id, resource.user_id)
    return own_capacity(resource, None if allowed else {})._replace(
        base=resolve_capacity(row[0] if row is not None else None, resource.max_units)
    )


def projects_effective_units(
    project_ids: Iterable[Any], day: datetime.date | None = None
) -> dict[str, dict[str, Decimal]]:
    """``{project_id: {resource_id: units}}`` for every roster row, on one day.

    ``day`` defaults to today; capacity can differ on another day when a member's
    availability baseline is dated. Every baseline applies, so publish the result only to
    a reader who is Scheduler or above on the project (:func:`baseline_access`).
    """
    from trueppm_api.apps.resources.models import ProjectResource

    ids = [pid for pid in project_ids if pid is not None]
    if not ids:
        return {}
    on = day if day is not None else timezone.localdate()
    baselines = member_baselines()
    out: dict[str, dict[str, Decimal]] = {}
    for (
        project_id,
        resource_id,
        user_id,
        units_override,
        max_units,
    ) in ProjectResource.objects.filter(project_id__in=ids, is_deleted=False).values_list(
        "project_id",
        "resource_id",
        "resource__user_id",
        "units_override",
        "resource__max_units",
    ):
        profile = CapacityProfile(
            resolve_capacity(units_override, max_units),
            baselines.get(user_id) if user_id is not None else None,
        )
        out.setdefault(str(project_id), {})[str(resource_id)] = profile.on(on).units
    return out


def project_user_capacities(project_id: Any) -> dict[Any, CapacityProfile]:
    """Map ``user_id -> capacity`` for everyone who can own a task on one project.

    The Python twin of ``annotate_tasks_queryset``'s ``_capacity``, for publishing the
    denominator behind a task's over-allocation flag: the roster row of a resource
    linked to the user, else the user's own live ``Resource``. A user absent from the
    map has neither a resource nor a baseline, which callers read as
    :func:`resolve_capacity` of nothing (full time assumed). Several rows for one user
    tie-break by name, as in the SQL. Three queries, whatever the number of tasks or
    people.

    It reads every baseline and does not ask who is looking: publish a profile's
    ``capped`` figure only for a row whose annotation, which does ask, says the baseline
    decided it.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

    base: dict[Any, EffectiveCapacity] = {}
    for user_id, units_override, max_units in (
        ProjectResource.objects.filter(
            project_id=project_id, is_deleted=False, resource__user__isnull=False
        )
        .order_by("resource__name", "pk")
        .values_list("resource__user_id", "units_override", "resource__max_units")
    ):
        base.setdefault(user_id, resolve_capacity(units_override, max_units))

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
        base.setdefault(user_id, resolve_capacity(None, max_units))
    baselines = member_baselines()
    # A member with a baseline and no resource is still capped: the baseline is about
    # the person, and full time is only assumed for want of a better figure.
    return {
        user_id: CapacityProfile(
            base.get(user_id, resolve_capacity(None, None)), baselines.get(user_id)
        )
        for user_id in {*base, *baselines}
    }
