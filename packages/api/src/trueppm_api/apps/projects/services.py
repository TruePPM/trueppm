"""Service layer for project-scoped async operations.

Sprint close uses the transactional outbox pattern: ``enqueue_sprint_close``
writes a ``SprintCloseRequest`` row inside the same DB transaction as the
sprint state transition and attempts immediate Celery dispatch on commit. If
the broker is unavailable the row stays PENDING and the
``drain_sprint_close_requests`` Beat task picks it up within 30 seconds.

See ADR-0037 for the full design.
"""

from __future__ import annotations

import calendar
import contextlib
import logging
import uuid
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta, tzinfo
from decimal import Decimal
from functools import partial
from typing import TYPE_CHECKING, Any, NamedTuple

from celery.exceptions import SoftTimeLimitExceeded
from django.db import connection, transaction
from django.utils import timezone

# Re-exported (not just used internally) so every existing ``from
# trueppm_api.apps.projects.services import KeyAssignmentError`` keeps working.
# Defined in ``keys.py``, not here, because ``next_free_key``'s suffix-attempt
# cap (ADR-1237, security-review/perf-check) must be able to raise it, and
# that module is deliberately import-light — nothing there may depend on this
# one. Safe as a module-level import: ``keys.py`` has no Django/ORM imports.
# The ``as KeyAssignmentError`` (not a plain import) is required under
# mypy --strict: a plain re-import is not treated as an explicit re-export.
from trueppm_api.apps.projects.export_crypto import (
    MODE_NONE,
    MODE_RECIPIENT,
    EncryptionRequest,
)
from trueppm_api.apps.projects.keys import KeyAssignmentError as KeyAssignmentError
from trueppm_api.apps.scheduling.services import project_today, project_zone

if TYPE_CHECKING:
    from django.db.models import QuerySet

    from trueppm_api.apps.projects.models import Sprint
    from trueppm_api.apps.resources.capacity import BaselineAccess, CapacityLookup

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Project-start auto-shift (#867)
# ---------------------------------------------------------------------------


def shift_project_start_if_needed(project: Any, candidate_start: date | None) -> date | None:
    """Pull a project's start date back to ``candidate_start`` when a task lands
    before it (#867 auto-shift).

    The CPM forward pass treats ``project.start_date`` as a hard floor
    (``early_start = max(project_start, planned_start, …)``), so a
    ``planned_start`` earlier than the project start would be a silent ghost
    value the engine immediately clamps. Rather than reject the placement (the
    prior #868 behavior) or clamp the task, the project boundary is elastic in
    the *earlier* direction: the user's intent to put the task on a date is
    honored and the project start follows. The engine invariant is untouched —
    no task's *committed* start precedes the project start because the project
    start moved. (The engine may still *compute* an earlier start for a task with
    an SF link, whose project-start floor is ``min(project start, SF placement)``,
    #4218/#4220; that is a network placement, not a user-authored date, and does
    not move the project start.)

    Only the earlier direction is automatic. Moving a project start *later* past
    existing tasks stays a deliberate, separately-validated Project edit.

    Mutates and saves ``project`` in the caller's transaction (bumping
    ``server_version`` via ``VersionedModel.save`` so sync clients observe the
    change, and recording a history row for audit) and returns the prior
    ``start_date`` so the caller can broadcast the change / offer an undo.
    Returns ``None`` when no shift was needed.
    """
    if candidate_start is None or candidate_start >= project.start_date:
        return None
    old_start: date = project.start_date
    project.start_date = candidate_start
    project.save(update_fields=["start_date"])
    return old_start


# ---------------------------------------------------------------------------
# Program rollup config — methodology-aware defaults (ADR-0169, #527)
# ---------------------------------------------------------------------------


def rollup_config_defaults(methodology: str) -> tuple[list[str], str]:
    """Return ``(enabled_kpis, aggregation_policy)`` for a program methodology.

    Single source of truth for new-program seeding and the data migration that
    backfills existing programs. The waterfall and agile sets were chosen from
    the VoC panel — 6 of 8 personas asked for methodology-aware defaults so a
    new program would not need manual configuration on day one.

    Why a tuple rather than a dict: the two call sites (post_save signal,
    data migration) both destructure once and write to two columns.
    """
    from trueppm_api.apps.projects.models import (
        AggregationPolicy,
        Methodology,
        RollupKpi,
    )

    waterfall = [
        RollupKpi.SCHEDULE_HEALTH.value,
        RollupKpi.BASELINE_VARIANCE.value,
        RollupKpi.CRITICAL_TASKS.value,
        RollupKpi.MILESTONE_HEALTH.value,
        RollupKpi.BUDGET_UTILIZATION.value,
        RollupKpi.COST_VARIANCE.value,
    ]
    agile = [
        RollupKpi.MILESTONE_HEALTH.value,
        RollupKpi.P80_COMPLETION.value,
        RollupKpi.AT_RISK_TASKS.value,
        RollupKpi.RISK_SCORE.value,
    ]

    if methodology == Methodology.WATERFALL:
        return (waterfall, AggregationPolicy.WORST.value)
    if methodology == Methodology.AGILE:
        return (agile, AggregationPolicy.WORST.value)
    # HYBRID (and any unexpected value) → union, de-duplicated, order preserved.
    seen: set[str] = set()
    union: list[str] = []
    for kpi in waterfall + agile:
        if kpi not in seen:
            seen.add(kpi)
            union.append(kpi)
    return (union, AggregationPolicy.WORST.value)


# ---------------------------------------------------------------------------
# Sprint close — outbox enqueue
# ---------------------------------------------------------------------------


def enqueue_sprint_close(
    sprint_id: str | uuid.UUID,
    *,
    carry_over_to: str = "backlog",
    pending_disposition: str = "carry",
    requested_by: Any | None = None,
) -> tuple[Any, bool]:
    """Return this sprint's live close request, creating and dispatching one if none exists.

    Deduplicating (#2996). The sprint stays ACTIVE until the async close lands,
    so ``POST /sprints/{id}/close/`` keeps accepting repeat requests; before this
    each one wrote a row and fired ``close_sprint.delay()``, and since #2894 each
    of those buys up to three attempts, every attempt taking ``select_for_update``
    on the sprint plus a full task-outcome snapshot. Neither ``_DISPATCH_BUDGET``
    nor ``_RETRY_DISPATCH_BUDGET`` bounds it — both bound *drain-initiated*
    dispatch, and the POST-time ``.delay()`` bypasses them — so N POSTs bought 3N
    heavy serialized transactions.

    The same duplication also made the ``close-request`` read route misreport:
    it answers with the most recent row, so with two concurrent requests where
    the loser hits a serialization error the endpoint says FAILED ("the close
    failed and will be retried") for a sprint that is already COMPLETED. One
    live row per sprint fixes both at once, because there is only ever one row
    to report on.

    Concurrency: the sprint row is locked with ``select_for_update`` before the
    lookup, which is what makes the check-then-create safe. The per-request Redis
    lock cannot serialize this — it is keyed ``sprint_close_lock:{request_id}``,
    i.e. per row rather than per sprint, so two concurrent POSTs hold two
    different locks. Without the row lock both would find no live request and
    both would insert.

    Safe to call from inside an HTTP request transaction — Celery dispatch is
    deferred via ``transaction.on_commit`` so a rolled-back request never
    fires the worker. If immediate dispatch fails (broker down) the row
    remains PENDING and the drain Beat task processes it within 30 seconds.

    A deduplicated call deliberately does **not** re-dispatch: the existing row
    is already PENDING (dispatched, or drain-eligible within 30 s), IN_FLIGHT, or
    FAILED with a live retry clock. Re-dispatching would reintroduce exactly the
    amplification this exists to remove.

    Args:
        sprint_id: UUID of the sprint to close.
        carry_over_to: Either ``"backlog"`` (default), ``"none"``, or a
            sprint UUID string. The drain task interprets this when
            reassigning incomplete tasks.
        pending_disposition: ADR-0102 §7 — ``"carry"`` (default) or ``"reject"``;
            how to dispose of tasks still pending acceptance at close.
        requested_by: User instance who initiated the close (nullable).

    Returns:
        ``(request, created)`` in the shape of ``get_or_create``. When ``created``
        is False the returned row is a pre-existing live request and **the
        caller's ``carry_over_to`` / ``pending_disposition`` were not applied** —
        the in-flight close keeps the disposition it was created with. Callers
        that surface the result to a user must say so rather than implying the
        new arguments took effect.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintCloseRequest

    with transaction.atomic():
        # Serializes concurrent enqueues for this sprint so the lookup below
        # cannot race another inserting request. Nested atomic() is a savepoint
        # under ATOMIC_REQUESTS; select_for_update requires a transaction, and
        # this makes the function correct when called outside one too.
        # FOR NO KEY UPDATE (#5257) still serializes two enqueues (the mode
        # conflicts with itself) without blocking the FOR KEY SHARE a concurrent
        # task write takes on this sprint after locking the project.
        Sprint.objects.select_for_update(no_key=True, of=("self",)).filter(pk=sprint_id).first()

        existing = SprintCloseRequest.live_for_sprint(sprint_id).order_by("requested_at").first()
        if existing is not None:
            return existing, False

        req = SprintCloseRequest.objects.create(
            sprint_id=sprint_id,
            carry_over_to=carry_over_to,
            pending_disposition=pending_disposition,
            requested_by=requested_by,
        )

        def _dispatch() -> None:
            from trueppm_api.apps.projects.tasks import close_sprint

            try:
                close_sprint.delay(str(req.id))
            except Exception:
                logger.warning(
                    "enqueue_sprint_close: could not immediately dispatch sprint=%s "
                    "— drain task will pick it up within 30 s",
                    sprint_id,
                )

        transaction.on_commit(_dispatch)
    return req, True


def enqueue_project_cascade_soft_delete(project_id: str | uuid.UUID) -> None:
    """Defer a soft-deleted project's child-tombstone cascade to Celery (#1112, #1602).

    The project row itself is tombstoned synchronously by the caller
    (``perform_destroy``); this only offloads the potentially huge child cascade
    (tasks, dependency edges, sprints, risks, baselines) so a 1000-task project
    does not run ~24k round-trips inside the request transaction.

    A ``ProjectCascadeRequest`` outbox row is written in the caller's transaction,
    so the delete and the obligation to cascade commit or roll back together.
    Dispatch is deferred with ``transaction.on_commit`` — a rolled-back delete
    must never leave a worker cascading children of a project that was never
    deleted. If the broker is down at commit time the row stays PENDING and
    ``drain_project_cascade_requests`` dispatches it once the broker recovers; the
    cascade task is idempotent, so a duplicate dispatch is a no-op.
    """
    from trueppm_api.apps.projects.models import ProjectCascadeRequest

    req = ProjectCascadeRequest.objects.create(project_id=project_id)

    def _dispatch() -> None:
        from trueppm_api.apps.projects.models import ProjectCascadeRequestStatus
        from trueppm_api.apps.projects.tasks import cascade_project_soft_delete

        try:
            cascade_project_soft_delete.delay(str(project_id))
        except Exception:
            logger.warning(
                "enqueue_project_cascade_soft_delete: could not dispatch cascade for "
                "project=%s — drain_project_cascade_requests will re-dispatch it",
                project_id,
            )
            return
        # Conditional: the worker may already have finished and marked it DONE.
        ProjectCascadeRequest.objects.filter(
            pk=req.pk, status=ProjectCascadeRequestStatus.PENDING
        ).update(status=ProjectCascadeRequestStatus.DISPATCHED, dispatched_at=timezone.now())

    transaction.on_commit(_dispatch)


# ---------------------------------------------------------------------------
# Capacity check — non-blocking warnings on activate
# ---------------------------------------------------------------------------


def _working_days(start: date, finish: date, working_days_mask: int = 31) -> int:
    """Count working days in [start, finish] inclusive using a weekday bitmask.

    Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64. Default 31 = Mon–Fri. Counted
    by the engine (``trueppm_scheduler.working_day_count``, #5009) on a calendar with
    that mask and no exceptions; ``finish`` before ``start`` counts 0.
    """
    from trueppm_scheduler import Calendar, working_day_count

    return working_day_count(start, finish, Calendar(working_days=working_days_mask))


def _layered_working_days(cal: Any, start: date, finish: date) -> int:
    """Working-day count in ``[start, finish]`` inclusive under a composed calendar.

    The engine's own count (``trueppm_scheduler.working_day_count``, #5009) over the
    scheduler ``Calendar``, so holiday exceptions, overlay layers and inherited
    calendars are honored — the same answer CPM, Monte Carlo and sprint generation
    give for the same window (#3004). ``finish`` before ``start`` counts 0.
    """
    from trueppm_scheduler import working_day_count

    return int(working_day_count(start, finish, cal))


def project_working_day_duration(
    start: date, finish: date, project: Any | None, *, calendar: Any | None = None
) -> int:
    """Working days in ``[start, finish]`` inclusive on the project's COMPOSED calendar.

    The ``planned_finish`` → ``duration`` derivation (#951, #4170). It used to count on
    ``project.calendar``'s weekday mask alone, while CPM then laid that duration on
    ``compose_project_calendar(project)`` — inherited base, layered calendars and every
    ``CalendarException``. A bar dragged across a holiday therefore stored one working
    day too many and landed a day past the handle, and an inherited or layer-narrowed
    week counted against the wrong mask. Counting on the composed calendar makes the
    derived duration round-trip to exactly ``planned_finish`` (or, for a finish dropped
    on a non-working day, the last working day before it).

    The web's resize preview and commit popover count with the same rule
    (``countWorkingDaysInclusive``). For a **not-started** task this count is the
    stored duration, so all three agree. For an **in-progress** one the serializer
    uses it twice, from ``early_start`` to the handle and to the current
    ``early_finish``, and moves the stored duration by the difference (#4896): the
    duration is the whole estimate and CPM lays only its remaining part, so the plain
    count would subtract the elapsed days again. The web applies the same delta
    (``resizedDurationDays``); the committed finish lands on the handle while CPM's
    ``elapsed`` at the task's percent is unchanged by the new duration, and that many
    days off it otherwise (see ``TaskSerializer._resolve_planned_finish_duration``).

    ``calendar`` lets a caller that writes many rows of one project pass an
    already-composed scheduler ``Calendar`` (the serializer memoizes one per request)
    instead of re-composing it — several queries — per row. Callers bound the span
    first (the serializer's ``MAX_TASK_SPAN_DAYS``). ``None`` project → Mon–Fri.
    """
    if calendar is None:
        if project is None:
            return _working_days(start, finish, 31)
        from trueppm_api.apps.scheduling.calendars import compose_project_calendar

        calendar = compose_project_calendar(project)
    return _layered_working_days(calendar, start, finish)


def _initials(name: str) -> str:
    """Two-letter uppercase initials from a person's display name."""
    parts = [p for p in name.split() if p]
    if not parts:
        return "?"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[-1][0]).upper()


def capacity_summary(sprint: Any, access: BaselineAccess) -> dict[str, Any]:
    """Compute per-person committed/available hours and aggregate totals.

    For each resource assigned to a task in the sprint, sum the committed
    work hours (``units × working_days × hours_per_day``) and compare to the
    resource's available hours. Returns every assigned member (not only
    over-allocated ones) plus an aggregate ``totals`` block — the Sprints
    capacity preflight panel (#228) renders both shapes from the same
    payload, so we shape it once here.

    Available hours use the resource's capacity **on the sprint's project** — the
    roster's ``units_override`` when one is set, else ``Resource.max_units`` (#3574) —
    capped by the member's availability baseline on the days it covers (#5113) where
    ``access`` lets the reader see it: the panel is read by every project role.
    A sprint belongs to exactly one project, so the per-project override is the right
    capacity here; reading the raw default told a half-time person they had twice the
    hours the heat map credited them with.

    Hours-per-day and working days come from the resource's own calendar when it has
    one, else from the project's *composed* calendar
    (#3004): the inherited base, overlay layers and every holiday exception, the
    same fold CPM and sprint generation use (8.0 default hours). ``pto_days`` is a
    placeholder zero until a dedicated time-off model lands.
    """
    from trueppm_api.apps.resources.capacity import CapacityLookup
    from trueppm_api.apps.resources.models import TaskResource
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    # ``.active()`` (#3572): sprint capacity is a capacity read like the heat map —
    # a deactivated person must not appear as a sprint member with hours to give.
    assignment_rows = list(
        TaskResource.objects.active()
        .filter(task__sprint_id=sprint.pk, task__is_deleted=False)
        .select_related("resource")
        .values_list(
            "resource_id",
            "resource__name",
            "resource__user_id",
            "resource__max_units",
            "units",
            "task__early_start",
            "task__early_finish",
            "resource__resource_kind",
        )
    )
    return _capacity_summary_from_rows(
        sprint,
        assignment_rows,
        CapacityLookup([sprint.project_id], access),
        sched_calendar=project_sched_calendars([sprint.project_id]).get(str(sprint.project_id)),
        resource_calendars=_resource_sched_calendars(row[0] for row in assignment_rows),
    )


def capacity_summaries_for_sprints(
    sprints: Any, access: BaselineAccess
) -> dict[Any, dict[str, Any]]:
    """Batched :func:`capacity_summary` — one ``TaskResource`` query for many sprints.

    ``MeActiveSprintsView`` (#230) renders a capacity ratio for every active
    sprint the caller is on; calling :func:`capacity_summary` once per sprint
    issued a ``TaskResource`` query each (the #1012 N+1). This fetches every
    sprint's assignments in a single query keyed by ``task__sprint_id`` and
    dispatches each sprint's rows through the same per-assignment math, so the
    totals are byte-identical to the per-sprint path — only the query count
    changes.

    The composed calendar (#3004) is built once per distinct project through
    :func:`project_sched_calendars` — a fixed handful of queries however many
    sprints share a project — so the layered fold does not reintroduce the N+1.

    Returns a ``{sprint_pk: summary_dict}`` map; a sprint with no assignments
    maps to the same empty-totals shape :func:`capacity_summary` returns.
    """
    from trueppm_api.apps.resources.capacity import CapacityLookup
    from trueppm_api.apps.resources.models import TaskResource
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    sprint_list = list(sprints)
    pks = [s.pk for s in sprint_list]
    rows_by_sprint: dict[Any, list[Any]] = {}
    if pks:
        for row in (
            # ``.active()`` (#3572): same filter as capacity_summary, so the batched
            # path and the per-sprint path stay byte-identical.
            TaskResource.objects.active()
            .filter(task__sprint_id__in=pks, task__is_deleted=False)
            .select_related("resource")
            .values_list(
                "resource_id",
                "resource__name",
                "resource__user_id",
                "resource__max_units",
                "units",
                "task__early_start",
                "task__early_finish",
                "resource__resource_kind",
                "task__sprint_id",
            )
        ):
            *core, sprint_id = row
            rows_by_sprint.setdefault(sprint_id, []).append(tuple(core))
    # One lookup covering every project these sprints belong to, so applying the
    # per-project units_override (#3574) does not reintroduce the #1012 N+1.
    project_ids = {s.project_id for s in sprint_list}
    capacities = CapacityLookup(project_ids, access)
    calendars_by_project = project_sched_calendars(project_ids)
    resource_calendars = _resource_sched_calendars(
        row[0] for rows in rows_by_sprint.values() for row in rows
    )
    return {
        sprint.pk: _capacity_summary_from_rows(
            sprint,
            rows_by_sprint.get(sprint.pk, []),
            capacities,
            sched_calendar=calendars_by_project.get(str(sprint.project_id)),
            resource_calendars=resource_calendars,
        )
        for sprint in sprint_list
    }


def _resource_sched_calendars(resource_ids: Iterable[Any]) -> dict[Any, Any]:
    """``{resource_id: scheduler Calendar}`` for the resources that have a calendar of their own."""
    from trueppm_api.apps.resources.models import Resource
    from trueppm_api.apps.scheduling.services import build_sched_calendar

    ids = set(resource_ids)
    if not ids:
        return {}
    rows = (
        Resource.objects.filter(pk__in=ids, calendar__isnull=False)
        .select_related("calendar")
        .prefetch_related("calendar__exceptions")
    )
    return {r.pk: build_sched_calendar(r.calendar, skip_malformed=True) for r in rows}


def _capacity_summary_from_rows(
    sprint: Any,
    assignment_rows: Any,
    capacities: CapacityLookup | None = None,
    *,
    sched_calendar: Any | None = None,
    resource_calendars: Mapping[Any, Any] | None = None,
) -> dict[str, Any]:
    """Shared capacity math for :func:`capacity_summary` and its batched twin.

    ``assignment_rows`` is an iterable of ``(resource_id, resource_name,
    user_id, max_units, units, task_early_start, task_early_finish, resource_kind)``
    tuples for the sprint. Extracting it keeps the single-sprint and batched paths computing
    identical totals from one source of truth (#1012).

    ``capacities`` resolves each resource's capacity on the sprint's project (#3574,
    #5113); a resource with no roster row falls back to the ``max_units`` on its own
    assignment row. ``None`` reads that ``max_units`` alone.

    ``sched_calendar`` is the project's *composed* scheduler calendar (#3004) —
    the base calendar resolved through program/workspace inheritance, plus overlay
    layers and every holiday exception. The panel must count working days the way
    CPM, Monte Carlo and sprint generation do; reading the raw ``project.calendar``
    made the panel disagree with the sprint window it sits beside on any project
    with a holiday or inherited calendar. Batched callers pass one per project;
    when omitted it is composed here from ``sprint.project``.

    ``resource_calendars`` holds the calendars of the resources that have their own. As
    on the load grids (ADR-0031) a resource's own calendar wins, for its commitment and
    its availability alike, so an always-on agent is credited with the weekend.
    """
    cal = sched_calendar
    if cal is None:
        from trueppm_api.apps.scheduling.calendars import compose_project_calendar

        cal = compose_project_calendar(sprint.project)
    hours_per_day = float(cal.hours_per_day)
    working_days = _layered_working_days(cal, sprint.start_date, sprint.finish_date)
    from trueppm_api.apps.resources.capacity import (
        BaselineAccess,
        CapacityLookup,
        capacity_fields,
    )

    # No early return when the project calendar has no working day in the window (a weekend
    # sprint, a shutdown): a resource with its own calendar may still work in it. Everyone
    # else comes out at zero hours below.
    own_calendars = resource_calendars or {}
    lookup = capacities if capacities is not None else CapacityLookup([], BaselineAccess())
    by_resource: dict[Any, dict[str, Any]] = {}
    for (
        resource_id,
        resource_name,
        user_id,
        max_units,
        units,
        task_start,
        task_end,
        resource_kind,
    ) in assignment_rows:
        member_cal = own_calendars.get(resource_id, cal)
        # Compute working-day overlap between the task window and the sprint.
        # Fall back to the full sprint when CPM dates are not yet available.
        t_start = task_start or sprint.start_date
        t_end = task_end or sprint.finish_date
        overlap_start = max(t_start, sprint.start_date)
        overlap_end = min(t_end, sprint.finish_date)
        task_days = (
            _layered_working_days(member_cal, overlap_start, overlap_end)
            if overlap_start <= overlap_end
            else 0
        )
        entry = by_resource.setdefault(
            resource_id,
            {
                "name": resource_name,
                "kind": resource_kind,
                "capacity": lookup.profile(sprint.project_id, resource_id, user_id, max_units),
                "committed": Decimal("0"),
            },
        )
        entry["committed"] += (units or Decimal("0")) * Decimal(str(task_days))

    members: list[dict[str, Any]] = []
    total_committed = 0.0
    total_available = 0.0
    for resource_id, data in by_resource.items():
        # data["committed"] already encodes units × task_working_days per assignment.
        member_cal = own_calendars.get(resource_id, cal)
        member_hours_per_day = float(member_cal.hours_per_day)
        committed_hours = float(data["committed"]) * member_hours_per_day
        available_hours = member_hours_per_day * data["capacity"].unit_days(
            sprint.start_date, sprint.finish_date, partial(_layered_working_days, member_cal)
        )
        ratio = committed_hours / available_hours if available_hours > 0 else 0.0
        members.append(
            {
                "member_id": str(resource_id),
                "member_name": data["name"],
                "initials": _initials(data["name"]),
                "resource_kind": data["kind"],
                # available_hours = max_units × working_days × hours_per_day, all three on
                # this row, unless a dated baseline starts or ends inside the sprint: then
                # max_units is the lowest day and the hours are summed day by day.
                **capacity_fields(data["capacity"].lowest(sprint.start_date, sprint.finish_date)),
                "working_days": _layered_working_days(
                    member_cal, sprint.start_date, sprint.finish_date
                ),
                "hours_per_day": member_hours_per_day,
                "committed_hours": round(committed_hours, 2),
                "available_hours": round(available_hours, 2),
                "ratio": round(ratio, 4),
                "is_over": committed_hours > available_hours,
            }
        )
        total_committed += committed_hours
        total_available += available_hours

    members.sort(key=lambda m: m["member_name"])
    total_ratio = total_committed / total_available if total_available > 0 else 0.0

    return {
        "members": members,
        "totals": {
            "committed_hours": round(total_committed, 2),
            "available_hours": round(total_available, 2),
            "ratio": round(total_ratio, 4),
            "buffer_hours": round(total_available - total_committed, 2),
            # Hours committed against none available have no ratio, and are not on track.
            "label": _capacity_label(
                float("inf") if total_committed > 0 >= total_available else total_ratio
            ),
            "pto_days": 0,
        },
        "working_days": working_days,
        "hours_per_day": hours_per_day,
    }


def _capacity_label(ratio: float) -> str:
    """Shared load-vs-capacity band: >1.0 over, >=0.9 at risk, else on track.

    One threshold table so the sprint capacity preflight panel (#228) and the
    per-user My Work utilization signal (#1912) can never drift apart — a change
    to the "at risk" boundary applies to both surfaces at once.
    """
    if ratio > 1.0:
        return "over_capacity"
    if ratio >= 0.9:
        return "at_risk"
    return "on_track"


def capacity_check(sprint: Any, access: BaselineAccess) -> list[dict[str, Any]]:
    """Backwards-compatible wrapper: returns only the over-capacity warnings.

    Used by the activate endpoint (ADR-0037 Q2 amendment) which only surfaces
    over-allocated members. Full per-member data is exposed via
    ``capacity_summary`` and the ``/api/v1/sprints/<pk>/capacity/`` endpoint.
    """
    summary = capacity_summary(sprint, access)
    sprint_total_points = sprint.committed_points or 0
    warnings: list[dict[str, Any]] = []
    for member in summary["members"]:
        if not member["is_over"]:
            continue
        committed_hours = member["committed_hours"]
        available_hours = member["available_hours"]
        ratio = available_hours / committed_hours if committed_hours else 0
        suggested = round(sprint_total_points * ratio) if sprint_total_points else 0
        warnings.append(
            {
                "type": "over_capacity",
                "member_id": member["member_id"],
                "member_name": member["member_name"],
                "committed_hours": committed_hours,
                "available_hours": available_hours,
                "max_units": member["max_units"],
                "max_units_source": member["max_units_source"],
                "suggested_commitment_points": suggested,
            }
        )
    return warnings


# ---------------------------------------------------------------------------
# Burndown — real-time UPSERT helper
# ---------------------------------------------------------------------------


def _project_zone_by_id(project_id: str | uuid.UUID) -> tzinfo:
    """:func:`project_zone` for a caller that holds only the project id."""
    from trueppm_api.apps.projects.models import Project

    zone: tzinfo = project_zone(
        Project.objects.filter(pk=project_id).only("pk", "timezone").first()
    )
    return zone


def upsert_burndown_for_sprint(
    sprint: Any, snapshot_date: date | None = None, *, overwrite: bool = True
) -> None:
    """Compute and UPSERT today's burn snapshot for a sprint.

    Called inline from the task_status_changed signal; safe under
    concurrency thanks to the unique ``(sprint, snapshot_date)`` constraint.
    Idempotent — a second call on the same day overwrites with the latest
    figures.

    Args:
        sprint: Sprint instance (must be ACTIVE for the signal path).
        snapshot_date: Date to write; defaults to today on the project's clock.
        overwrite: ``False`` leaves an existing row for that date alone (a Beat sweep
            running well after the day ended, when today's state is not that day's).
    """
    from django.db import IntegrityError

    from trueppm_api.apps.projects.models import (
        SprintBurnSnapshot,
        TaskStatus,
        committed_sprint_tasks,
    )

    if snapshot_date is None:
        snapshot_date = project_today(sprint.project)

    if (
        not overwrite
        and SprintBurnSnapshot.objects.filter(
            sprint_id=sprint.pk, snapshot_date=snapshot_date
        ).exists()
    ):
        return

    # ADR-0102 §2: exclude pending mid-sprint injections — a pending task
    # contributes ZERO to remaining/completed/scope-change points. The burndown
    # line moves only when a task is accepted into the commitment.
    tasks = list(
        committed_sprint_tasks(sprint.pk).values_list("status", "story_points", "remaining_points")
    )
    completed_points = sum(sp or 0 for s, sp, _rp in tasks if s == TaskStatus.COMPLETE)
    completed_count = sum(1 for s, _sp, _rp in tasks if s == TaskStatus.COMPLETE)
    # Use remaining_points when set (issue #366); fall back to story_points for
    # tasks that pre-date the field or haven't been re-estimated mid-sprint.
    remaining_points = sum(
        (rp if rp is not None else (sp or 0)) for s, sp, rp in tasks if s != TaskStatus.COMPLETE
    )
    remaining_count = sum(1 for s, _sp, _rp in tasks if s != TaskStatus.COMPLETE)

    committed = sprint.committed_points or 0
    committed_count_initial = sprint.committed_task_count or 0
    # Scope change: positive when the sprint has gained more total points than
    # it started with (mid-sprint additions), negative when work was removed.
    current_total_points = remaining_points + completed_points
    current_total_count = remaining_count + completed_count
    scope_change_points = current_total_points - committed
    scope_change_count = current_total_count - committed_count_initial

    defaults = {
        "remaining_points": remaining_points,
        "remaining_task_count": remaining_count,
        "completed_points": completed_points,
        "completed_task_count": completed_count,
        "scope_change_points": scope_change_points,
        "scope_change_task_count": scope_change_count,
    }
    try:
        SprintBurnSnapshot.objects.update_or_create(
            sprint_id=sprint.pk,
            snapshot_date=snapshot_date,
            defaults=defaults,
        )
    except IntegrityError:
        # Concurrent insert lost the race — retry the update path explicitly.
        SprintBurnSnapshot.objects.filter(sprint_id=sprint.pk, snapshot_date=snapshot_date).update(
            **defaults
        )


# ---------------------------------------------------------------------------
# Tier-3 sprint-health — read-time hygiene signals (ADR-0101 §4)
# ---------------------------------------------------------------------------


def sprint_health(project_id: str | uuid.UUID) -> dict[str, Any]:
    """Tier-3 read-time sprint-health signals for a project (ADR-0101 §4, #988).

    Returns the same orphan / active-sprint-phase-span / parent-task-in-sprint
    signals the Sprints view used to derive in the browser — but the count, the
    show/hide threshold (the verdict), the tone, AND the consequence copy are all
    server-owned now, so a headless/MCP client gets identical guidance and the web
    renders ``detail`` verbatim (web-rule 141: never re-invent WBS jargon).

    Read-only; never blocks. Only *tripped* signals are returned (orphan > 0,
    active sprint spans ≥ 3 phases, any parent task in a sprint); a healthy
    project yields an empty list, mirroring the badge row that fades away when
    there is nothing to act on. This is a team+coach surface, not a velocity
    one — no signal-privacy gate applies (ADR-0101 §4).
    """
    from django.db.models import BooleanField, IntegerField, TextField
    from django.db.models.expressions import RawSQL

    from trueppm_api.apps.projects.models import Sprint, SprintState, Task, TaskStatus
    from trueppm_api.apps.projects.serializers import evaluate_sprint_guardrails

    active_sprint_id = (
        Sprint.objects.filter(project_id=project_id, state=SprintState.ACTIVE, is_deleted=False)
        .values_list("id", flat=True)
        .first()
    )

    # ``_has_child`` mirrors TaskViewSet.get_queryset()'s ``is_summary`` annotation
    # verbatim: a task is a "parent" iff some other non-deleted task sits exactly
    # one ltree level beneath it. Kept in lockstep with that query — if the summary
    # shape changes there, change it here too.
    has_child_sql = (
        "EXISTS("
        "  SELECT 1 FROM projects_task c"
        "  WHERE c.project_id = projects_task.project_id"
        "    AND c.is_deleted = false"
        "    AND c.id != projects_task.id"
        "    AND c.wbs_path IS NOT NULL"
        "    AND projects_task.wbs_path IS NOT NULL"
        "    AND c.wbs_path ~ (projects_task.wbs_path::text || '.*{1}')::lquery"
        ")"
    )
    # ltree depth (nlevel) and L1 root label — the "phase" a task rolls up to.
    # NULL wbs_path → depth 0 / no phase, matching the web's `!wbs` handling.
    depth_sql = (
        "CASE WHEN projects_task.wbs_path IS NULL THEN 0 ELSE nlevel(projects_task.wbs_path) END"
    )
    l1_sql = (
        "CASE WHEN projects_task.wbs_path IS NULL THEN NULL "
        "ELSE subpath(projects_task.wbs_path, 0, 1)::text END"
    )

    rows = list(
        Task.objects.filter(project_id=project_id, is_deleted=False)
        .annotate(
            # nosec B611 — static SQL literals (no user input), empty params list;
            # the ltree expressions can't be expressed in the ORM. Bandit flags any RawSQL.
            # nosemgrep: avoid-raw-sql
            _has_child=RawSQL(has_child_sql, [], output_field=BooleanField()),  # nosec B611
            # nosemgrep: avoid-raw-sql
            _depth=RawSQL(depth_sql, [], output_field=IntegerField()),  # nosec B611
            # nosemgrep: avoid-raw-sql
            _l1=RawSQL(l1_sql, [], output_field=TextField()),  # nosec B611
        )
        .values(
            "is_milestone",
            "sprint_id",
            "_has_child",
            "_depth",
            "_l1",
            # Window-drift inputs (#1780): same effective window the assignment-time
            # guardrail evaluates, joined in this one query so the signal adds no N+1.
            "status",
            "planned_start",
            "early_start",
            "early_finish",
            "sprint__state",
            "sprint__start_date",
            "sprint__finish_date",
        )
    )

    # Orphan: a leaf, non-milestone task with no sprint and no phase ancestor
    # (top-level wbs, depth ≤ 1). Mirrors the web `wbs.includes('.')` exclusion.
    orphan_count = sum(
        1
        for r in rows
        if not r["_has_child"]
        and not r["is_milestone"]
        and r["sprint_id"] is None
        and r["_depth"] <= 1
    )
    # Parent (summary) task assigned to a sprint — double-counts velocity.
    summary_in_sprint = sum(1 for r in rows if r["_has_child"] and r["sprint_id"] is not None)
    # Distinct L1 phase roots the active sprint's tasks span.
    phase_span = len(
        {
            r["_l1"]
            for r in rows
            if active_sprint_id is not None
            and r["sprint_id"] == active_sprint_id
            and r["_l1"] is not None
        }
    )

    # Window drift: a task still open in a planned/active sprint whose scheduled
    # window no longer overlaps the sprint. The assignment-time guardrail
    # (``task_outside_sprint_window``) is one-shot, so a later Gantt drag or a
    # CPM push past the sprint end was silent; this is the read-time half. Uses the
    # exact predicate of ``evaluate_sprint_guardrails`` (the sole rule definition)
    # and the same effective window (planned_start ?? early_start .. early_finish).
    window_drift = sum(
        1
        for r in rows
        if r["sprint_id"] is not None
        and r["sprint__state"] in (SprintState.PLANNED, SprintState.ACTIVE)
        and r["status"] != TaskStatus.COMPLETE
        and not r["_has_child"]
        and "task_outside_sprint_window"
        in evaluate_sprint_guardrails(
            has_children=False,
            is_phase=False,
            is_recurring=False,
            task_start=r["planned_start"] or r["early_start"],
            task_finish=r["early_finish"],
            sprint_start=r["sprint__start_date"],
            sprint_finish=r["sprint__finish_date"],
        )
    )

    signals: list[dict[str, Any]] = []
    if orphan_count > 0:
        signals.append(
            {
                "key": "orphan",
                "count": orphan_count,
                "tone": "info",
                "detail": (
                    f"{orphan_count} task{'' if orphan_count == 1 else 's'} "
                    "in no sprint and no phase"
                ),
            }
        )
    if phase_span >= 3:
        signals.append(
            {
                "key": "phase_span",
                "count": phase_span,
                "tone": "info",
                "detail": f"Active sprint spans {phase_span} phases",
            }
        )
    if summary_in_sprint > 0:
        # ADR-0101 §2: "parent task", never "summary task" — no WBS jargon.
        signals.append(
            {
                "key": "summary_in_sprint",
                "count": summary_in_sprint,
                "tone": "warn",
                "detail": (
                    f"{summary_in_sprint} parent task"
                    f"{'' if summary_in_sprint == 1 else 's'} in a sprint"
                ),
            }
        )
    if window_drift > 0:
        signals.append(
            {
                "key": "outside_sprint_window",
                "count": window_drift,
                "tone": "warn",
                "detail": (
                    f"{window_drift} task{'' if window_drift == 1 else 's'} "
                    "scheduled outside the sprint's dates"
                ),
            }
        )
    return {"signals": signals}


# ---------------------------------------------------------------------------
# Velocity — rolling stats over closed sprints
# ---------------------------------------------------------------------------


def velocity_eligible_sprints(project_id: str | uuid.UUID) -> QuerySet[Sprint]:
    """The canonical "counts toward velocity" sprint set for a project (ADR-0113).

    A single source of truth for *which* sprints feed any velocity-derived number:
    the rolling average/band, ``team_velocity_per_day``, and the future
    ``Project.velocity_samples`` population that ADR-0065/0106 will hand to the
    scheduler. Routing every consumer through this predicate guarantees the
    ``exclude_from_velocity`` flag is applied exactly once and can never be baked
    out at one call site. Ordered newest-first; callers slice their own window.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState

    return Sprint.objects.filter(
        project_id=project_id,
        state=SprintState.COMPLETED,
        is_deleted=False,
        exclude_from_velocity=False,
    ).order_by("-closed_at", "id")


def scheduler_velocity_inputs(
    project_id: str | uuid.UUID, calendar_working_days: int
) -> tuple[list[float], int | None]:
    """Velocity samples + working-day sprint length for the Monte Carlo engine.

    The ADR-0065/0106 wiring promised in :func:`velocity_eligible_sprints`: the last
    eight eligible sprints' completed-point totals become the engine's bootstrap
    population, so a SCRUM/story-point task samples sprints-to-completion from real
    throughput variance (the engine's shared-capacity velocity model, ADR-1412) instead of
    collapsing
    to its deterministic placeholder duration. Without these inputs the engine's
    agile path can never fire and an all-agile project — every story a one-day
    placeholder — forecasts a single flat date with no uncertainty band.

    The typical sprint span is converted from *calendar* to *working* days, the unit
    the engine multiplies the sprint count by, using the project calendar's
    working-days-per-week (``working_days`` is a 7-bit weekday bitmask, so Mon–Fri →
    ``5/7``). Returns ``([], None)`` when the team has no usable velocity signal (no
    closed, non-excluded sprint with recorded completed points), so the engine falls
    back to deterministic durations and the forecast is unchanged from pre-#411.
    """
    samples = [
        float(s.completed_points)
        # Last eight closed, velocity-eligible sprints — the same window the rolling
        # velocity statistics use (ADR-0037); newest-first, so the slice is recent.
        # velocity-unfiltered-ok: feeds the Monte Carlo engine server-side;
        # the samples are never returned to a reader (the bug-report export nulls
        # them: scheduling/bug_report.py PROJECT_FIELDS).
        for s in velocity_eligible_sprints(project_id)[:8]
        if s.completed_points is not None
    ]
    if not samples:
        return [], None
    # popcount of the weekday bitmask = working days per week; guard the degenerate
    # all-zero mask (no weekday set) with the standard five-day fallback.
    working_days_per_week = bin(calendar_working_days).count("1") or 5
    sprint_length_working = max(
        1, round(_typical_sprint_length_days(project_id) * working_days_per_week / 7)
    )
    return samples, sprint_length_working


def velocity_summary_unfiltered(project_id: str | uuid.UUID) -> dict[str, Any]:
    """Return rolling velocity stats and forecast range for a project.

    Uses the last 8 closed sprints (per ADR-0037). For each metric (points,
    tasks) returns rolling avg, stdev, and a forecast range of avg ± 1 stdev
    rounded to int. Returns null fields when there are fewer than two closed
    sprints (stdev undefined).

    Sprints flagged ``exclude_from_velocity`` (ADR-0113) stay **visible** in the
    returned ``sprints`` list — each carries an ``exclude_from_velocity`` flag so
    the UI can mark rather than silently drop them — but are omitted from every
    computed statistic. ``excluded_count`` reports how many of the displayed
    sprints were excluded so the UI can render "N excluded from this forecast".
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState

    # Display window: the last 8 closed sprints INCLUDING excluded ones, so a
    # recently-closed Sprint 0 still appears in the chart (marked), rather than
    # vanishing. Statistics below are computed over the eligible subset only.
    closed = list(
        Sprint.objects.select_related("project")
        .filter(
            project_id=project_id,
            state=SprintState.COMPLETED,
            is_deleted=False,
            # ``id`` breaks ties, so the eight-sprint cut and the stamped list
            # do not follow physical row order (#5329).
        )
        .order_by("-closed_at", "id")[:8]
    )

    eligible = [s for s in closed if not s.exclude_from_velocity]
    excluded_count = len(closed) - len(eligible)

    points: list[int] = [s.completed_points for s in eligible if s.completed_points is not None]
    counts: list[int] = [
        s.completed_task_count for s in eligible if s.completed_task_count is not None
    ]

    avg_p, sd_p, low_p, high_p = _velocity_stats(points)
    avg_t, sd_t, _low_t, _high_t = _velocity_stats(counts)

    # ADR-0065: surface team_velocity_per_day for CPM calibration. Lives behind
    # a function call rather than duplicating the rolling-window logic here so
    # the calibration service and the velocity endpoint stay in sync.
    from trueppm_api.apps.scheduling.services import compute_team_velocity_per_day

    velocity_per_day = compute_team_velocity_per_day(project_id)

    return {
        "sprints": _velocity_sprint_entries(closed),
        "rolling_avg_points": avg_p,
        "rolling_stdev_points": sd_p,
        "forecast_range_low": low_p,
        "forecast_range_high": high_p,
        "rolling_avg_tasks": avg_t,
        "rolling_stdev_tasks": sd_t,
        "team_velocity_per_day": float(velocity_per_day) if velocity_per_day else None,
        # ADR-0113: how many of the displayed sprints are excluded, so the UI can
        # render "N excluded from this forecast" without re-deriving it client-side.
        "excluded_count": excluded_count,
    }


def velocity_bands_for_projects_unfiltered(
    project_ids: Iterable[str | uuid.UUID],
) -> dict[str, dict[str, Any]]:
    """Rolling-average and forecast band for many projects in ONE query (#1630).

    The batch twin of the four band fields of :func:`velocity_summary_unfiltered` — the only
    ones a cross-project card renders. Same window (the last 8 COMPLETED sprints per
    project *including* excluded ones), same eligibility (``exclude_from_velocity``
    leaves the statistic), same :func:`_velocity_stats`; only the fetch differs: a
    ``ROW_NUMBER() OVER (PARTITION BY project ORDER BY closed_at DESC)`` window
    replaces one query per project. Projects with no closed sprints get the
    all-``None`` band, matching ``velocity_summary_unfiltered``. Keyed by ``str(project_id)``.
    """
    from django.db.models import F, Window
    from django.db.models.functions import RowNumber

    from trueppm_api.apps.projects.models import Sprint, SprintState

    ids = [str(pid) for pid in project_ids]
    bands: dict[str, dict[str, Any]] = {
        pid: {
            "rolling_avg_points": None,
            "forecast_range_low": None,
            "forecast_range_high": None,
        }
        for pid in ids
    }
    if not ids:
        return bands
    rows = (
        Sprint.objects.filter(project_id__in=ids, state=SprintState.COMPLETED, is_deleted=False)
        .annotate(
            _rn=Window(
                expression=RowNumber(),
                partition_by=[F("project_id")],
                # Same tie-break as the single-project window (#5329).
                order_by=[F("closed_at").desc(), F("id").asc()],
            )
        )
        .filter(_rn__lte=8)
        .values_list("project_id", "exclude_from_velocity", "completed_points")
    )
    points_by_project: dict[str, list[int]] = {}
    for project_id, excluded, completed_points in rows:
        if not excluded and completed_points is not None:
            points_by_project.setdefault(str(project_id), []).append(completed_points)
    for pid, points in points_by_project.items():
        avg_p, _sd, low_p, high_p = _velocity_stats(points)
        bands[pid] = {
            "rolling_avg_points": avg_p,
            "forecast_range_low": low_p,
            "forecast_range_high": high_p,
        }
    return bands


def _velocity_stats(values: list[int]) -> tuple[float | None, float | None, int | None, int | None]:
    """Rolling average, stdev, and the avg ± 1σ forecast range.

    All-None for an empty series, and average-without-range for a single sprint:
    stdev is undefined below two samples, so a range there would be invented
    rather than measured.
    """
    import statistics

    if not values:
        return None, None, None, None
    avg = sum(values) / len(values)
    if len(values) < 2:
        return round(avg, 2), None, None, None
    sd = statistics.stdev(values)
    return round(avg, 2), round(sd, 2), max(0, round(avg - sd)), round(avg + sd)


def _velocity_delta(current: int | None, prior: int | None) -> int | None:
    """Difference vs the prior eligible sprint; ``None`` when either side is unset."""
    if current is None or prior is None:
        return None
    return current - prior


def _velocity_sprint_entries(closed: list[Any]) -> list[dict[str, Any]]:
    """Chronological (oldest → newest) sprint rows, each carrying its delta (#984).

    Server-owned so MCP and mobile do not diff the series themselves. Deltas walk
    the *eligible* series only (ADR-0113): an excluded sprint never anchors a delta
    and carries none itself, so the trend the team reads matches the velocity the
    stats report.
    """
    from trueppm_api.apps.projects.models import format_qualified_ref, format_short_id_display

    entries: list[dict[str, Any]] = []
    prev_eligible: Sprint | None = None
    for s in reversed(closed):
        prev = None if s.exclude_from_velocity else prev_eligible
        entries.append(
            {
                "id": str(s.pk),
                "qualified_id": format_qualified_ref(
                    s.project.code, format_short_id_display(s.short_id, "SP")
                ),
                "name": s.name,
                "start_date": s.start_date.isoformat(),
                "finish_date": s.finish_date.isoformat(),
                "committed_points": s.committed_points,
                "completed_points": s.completed_points,
                "committed_task_count": s.committed_task_count,
                "completed_task_count": s.completed_task_count,
                "delta_vs_prior_points": _velocity_delta(
                    s.completed_points, prev.completed_points if prev is not None else None
                ),
                "delta_vs_prior_tasks": _velocity_delta(
                    s.completed_task_count, prev.completed_task_count if prev is not None else None
                ),
                # ADR-0113: marked, not dropped — the UI greys/hatches excluded
                # bars and skips them in the rolling-avg line and ± stdev band.
                "exclude_from_velocity": s.exclude_from_velocity,
            }
        )
        if not s.exclude_from_velocity:
            prev_eligible = s
    return entries


# ---------------------------------------------------------------------------
# Project burn chart — HistoricalTask replay (issue #239 / ADR-0022)
# ---------------------------------------------------------------------------

# Cost of a burn request is O(days × tasks × history-rows-per-task) replayed in
# Python, and the payload carries one row per day, so an uncapped window is an
# unbounded read for any project member (#3566). The cap mirrors the *shape* of
# ``MAX_FLOW_WINDOW_DAYS`` (365) on the sibling flow-metrics endpoint rather than
# its value: 366 keeps a full leap year of daily points reachable in one request.
MAX_BURN_WINDOW_DAYS = 366

# The curves have nothing to say past today — the ideal line is anchored to the
# window and the actual line replays history — so ``until`` is bounded to a short
# allowance past today. This is what turns ``until=9999-12-31`` from an
# ``OverflowError`` in ``_date_range_inclusive`` (a 500) into a 400, independently
# of the span cap: ``since=9999-12-31&until=9999-12-31`` is a legal *span*.
MAX_BURN_HORIZON_DAYS = 31


def _date_range_inclusive(start: date, end: date) -> list[date]:
    """Return every date from start to end inclusive, ascending.

    Offsets from ``start`` rather than incrementing a cursor: the cursor form
    stepped one day *past* ``end`` before failing its test, which raised
    ``OverflowError`` for an ``end`` of ``date.max`` and surfaced as a 500 on the
    burn endpoint (#3566). This form never constructs a date beyond ``end``.
    """
    return [start + timedelta(days=offset) for offset in range((end - start).days + 1)]


def _daily_burn_series(
    by_task: dict[Any, list[dict[str, Any]]],
    days: Sequence[date],
    *,
    chart_type: str,
    metric: str,
    tz: tzinfo,
) -> list[dict[str, Any]]:
    """Reconstruct each day's scope/actual from the per-task history index.

    ``tz`` is the project's clock: a day ends at the project's midnight, the same clock
    the caller's window end was read on.

    ``by_task`` lists are newest-first, so the first row whose ``history_date``
    falls on or before the end of a day *is* that task's state on that day. A
    deleted or not-yet-created task contributes nothing rather than zero, which
    is what keeps ``scope`` a true "work committed as of this day" curve.
    """
    series: list[dict[str, Any]] = []
    for day in days:
        end_of_day = datetime.combine(day, datetime.max.time(), tzinfo=tz)
        scope, completed = _burn_totals_at(by_task, end_of_day, metric=metric)
        series.append(
            {
                "date": day.isoformat(),
                "scope": scope,
                "actual": (scope - completed) if chart_type == "burndown" else completed,
            }
        )
    return series


def _burn_totals_at(
    by_task: dict[Any, list[dict[str, Any]]],
    end_of_day: datetime,
    *,
    metric: str,
) -> tuple[int, int]:
    """Sum ``(scope, completed)`` across every task as of ``end_of_day``.

    A deleted or not-yet-created task contributes nothing rather than zero, which
    is what keeps ``scope`` a true "work committed as of this day" curve.

    Each task's row list is newest-first, so the state at ``end_of_day`` is the
    first row whose ``history_date`` is on or before it. That is found by a
    **linear scan** from the newest row, not a bisect: the scan stops at the first
    match, so it is shortest for the *latest* day of a window and longest for the
    *oldest*, which has to be walked past every later revision. Callers iterate
    days ascending, so the expensive days come first and the replay costs
    O(days × tasks × rows-per-task) — which is why the endpoint caps its window at
    ``MAX_BURN_WINDOW_DAYS`` (#3566). The cap makes the cost bounded, not small.
    """
    from trueppm_api.apps.projects.models import TaskStatus

    scope = 0
    completed = 0
    for rows in by_task.values():
        state = next((r for r in rows if r["history_date"] <= end_of_day), None)
        if state is None or state["history_type"] == "-" or state.get("is_deleted"):
            continue
        value = int(state.get("story_points") or 0) if metric == "points" else 1
        scope += value
        if state["status"] == TaskStatus.COMPLETE:
            completed += value
    return scope, completed


def _apply_ideal_curve(
    series: list[dict[str, Any]],
    *,
    chart_type: str,
    day_count: int,
    scope_key: str = "scope",
) -> None:
    """Overlay the linear ``ideal`` curve on an already-computed series, in place.

    Burndown anchors to the first day's scope (the commitment baseline draws down
    to zero); burnup anchors to the final day's scope (the team plans to complete
    *current* scope by the end). That asymmetry matches how PMs read each chart.

    ``scope_key`` names the row field holding the day's scope — the combined
    series spells it ``total``, and reads the burndown ideal off it.
    """
    initial_scope = series[0][scope_key] if series else 0
    final_scope = series[-1][scope_key] if series else 0
    span_days = max(day_count - 1, 1)
    for index, point in enumerate(series):
        progress = index / span_days
        if chart_type == "burndown":
            point["ideal"] = round(initial_scope * (1 - progress), 2)
        else:
            point["ideal"] = round(final_scope * progress, 2)


def _windowed_history_by_task(
    project_id: str | uuid.UUID,
    window_start: datetime,
    window_end: datetime,
    fields: Sequence[str],
    *,
    newest_first: bool,
) -> dict[Any, list[dict[str, Any]]]:
    """Group a project's history rows by task, bounded to ``[window_start, window_end]``.

    Two queries, merged per task: every row inside the window, plus each task's single
    latest row strictly *before* ``window_start`` (Postgres ``DISTINCT ON``). The
    carry-in row is what keeps a task whose last edit predates the window contributing
    its state to every day of it; a plain ``history_date >= window_start`` filter would
    silently drop such tasks. Rows older than the carry-in can never be the answer for
    a day inside the window, so they are never read into Python (#3579) — the database
    still walks the ``(project_id, history_date)`` index range, but the Python cost is
    O(rows-in-window + tasks) instead of O(all edits ever). The carry-in query itself
    returns one row per task that ever existed in the project, deleted ones included, so
    its cost is O(tasks ever existed).

    ``history_id`` is the tiebreak for equal ``history_date`` so both queries agree on
    which of two same-instant rows is "latest". The explicit ``order_by`` clears the
    history model's ``Meta.ordering``, which would otherwise precede ``DISTINCT ON``'s
    key and silently turn it into a no-op.
    """
    from trueppm_api.apps.projects.models import Task

    HistoricalTask = Task.history.model
    cols = list(dict.fromkeys(["id", "history_id", "history_date", *fields]))

    window_order = (
        ("-history_date", "-history_id") if newest_first else ("history_date", "history_id")
    )
    window_rows = list(
        HistoricalTask.objects.filter(
            project_id=project_id,
            history_date__gte=window_start,
            history_date__lte=window_end,
        )
        .order_by("id", *window_order)
        .values(*cols)
    )
    carry_in = list(
        HistoricalTask.objects.filter(project_id=project_id, history_date__lt=window_start)
        .order_by("id", "-history_date", "-history_id")
        .distinct("id")
        .values(*cols)
    )

    by_task: dict[Any, list[dict[str, Any]]] = {}
    for row in window_rows:
        by_task.setdefault(row["id"], []).append(row)
    for row in carry_in:
        rows = by_task.setdefault(row["id"], [])
        # The carry-in is older than every window row: last when newest-first, first
        # when oldest-first.
        if newest_first:
            rows.append(row)
        else:
            rows.insert(0, row)
    return by_task


def _burn_history_index(
    project_id: str | uuid.UUID, since: date, until: date, *, tz: tzinfo
) -> dict[Any, list[dict[str, Any]]]:
    """Index the project's history for ``[since, until]``, newest-first per task.

    The replay walks the returned lists in memory, so a caller that needs several
    curves over the same window must build this index once and share it rather than
    re-querying per curve (#3566).

    Bounded on both axes (#3579): the rows inside the window plus one carry-in row per
    task, via :func:`_windowed_history_by_task`. ``tz`` is the project's clock and must be
    the one the replay buckets days by, or the window cuts off the last day's edits.
    """
    return _windowed_history_by_task(
        project_id,
        datetime.combine(since, datetime.min.time(), tzinfo=tz),
        datetime.combine(until, datetime.max.time(), tzinfo=tz),
        ("status", "story_points", "history_type", "is_deleted"),
        newest_first=True,
    )


def burn_series_combined(
    project_id: str | uuid.UUID,
    *,
    since: date,
    until: date,
    metric: str = "tasks",
) -> dict[str, Any]:
    """Combined burn series — remaining *and* completed from a single replay.

    Same window semantics as :func:`burn_series`, but each day's ``remaining`` and
    ``completed`` come from one ``_burn_totals_at`` call instead of two full
    replays (one per chart type), which is what the two-call version cost before
    #3566. ``ideal`` is the burndown ideal, anchored to the first day's scope.

    Returns:
        Dict shaped like::

            {
              "chart_type": "combined",
              "metric": "tasks",
              "since": "...",
              "until": "...",
              "series": [{"date", "remaining", "completed", "total", "ideal"}, ...],
            }
    """
    if metric not in ("tasks", "points"):
        raise ValueError(f"Invalid metric: {metric}")
    if until < since:
        raise ValueError("`until` must be on or after `since`")
    # The cap lives with the cost, not only in the view that happens to call this
    # today: a service that will replay any span is one non-view caller away from
    # reintroducing the unbounded read the view was taught to refuse (#3566).
    if (until - since).days > MAX_BURN_WINDOW_DAYS:
        raise ValueError(
            f"The window between since and until may not exceed {MAX_BURN_WINDOW_DAYS} days."
        )

    days = _date_range_inclusive(since, until)
    tz = _project_zone_by_id(project_id)
    by_task = _burn_history_index(project_id, since, until, tz=tz)

    series: list[dict[str, Any]] = []
    for day in days:
        end_of_day = datetime.combine(day, datetime.max.time(), tzinfo=tz)
        scope, completed = _burn_totals_at(by_task, end_of_day, metric=metric)
        series.append(
            {
                "date": day.isoformat(),
                "remaining": scope - completed,
                "completed": completed,
                "total": scope,
            }
        )
    _apply_ideal_curve(series, chart_type="burndown", day_count=len(days), scope_key="total")

    return {
        "chart_type": "combined",
        "metric": metric,
        "since": since.isoformat(),
        "until": until.isoformat(),
        "series": series,
    }


def burn_series(
    project_id: str | uuid.UUID,
    *,
    chart_type: str,
    since: date,
    until: date,
    metric: str = "tasks",
) -> dict[str, Any]:
    """Compute a daily burn series for a project from HistoricalTask snapshots.

    Replays the HistoricalTask table to reconstruct task state on each day
    in ``[since, until]``. For each task we keep its most recent state
    (status + story_points) whose ``history_date`` is on or before that
    day. From those daily snapshots we derive ``actual`` (remaining for
    burndown, completed for burnup), ``scope`` (total committed work), and
    a linear ``ideal`` curve.

    Args:
        project_id: Project UUID.
        chart_type: ``burndown`` or ``burnup``. Drives which actual curve
            is returned (remaining vs completed).
        since: Window start (inclusive).
        until: Window end (inclusive).
        metric: ``tasks`` (default; counts) or ``points`` (sums
            ``story_points`` — null points contribute zero).

    Returns:
        Dict shaped like::

            {
              "chart_type": "burndown",
              "metric": "tasks",
              "since": "...",
              "until": "...",
              "series": [{"date", "actual", "ideal", "scope"}, ...],
            }

    There is deliberately no baseline overlay: a ``baseline_series`` key was computed
    here until #3246 and no client ever read it, so every burn request paid for a
    baseline lookup and a per-day replay nobody parsed. A planned curve, if the UI
    ever draws one, should be a new, consumed field rather than this resurrected.
    """
    if chart_type not in ("burndown", "burnup"):
        raise ValueError(f"Invalid chart_type: {chart_type}")
    if metric not in ("tasks", "points"):
        raise ValueError(f"Invalid metric: {metric}")
    if until < since:
        raise ValueError("`until` must be on or after `since`")
    # The cap lives with the cost, not only in the view that happens to call this
    # today: a service that will replay any span is one non-view caller away from
    # reintroducing the unbounded read the view was taught to refuse (#3566).
    if (until - since).days > MAX_BURN_WINDOW_DAYS:
        raise ValueError(
            f"The window between since and until may not exceed {MAX_BURN_WINDOW_DAYS} days."
        )

    days = _date_range_inclusive(since, until)
    tz = _project_zone_by_id(project_id)
    by_task = _burn_history_index(project_id, since, until, tz=tz)

    series = _daily_burn_series(by_task, days, chart_type=chart_type, metric=metric, tz=tz)
    _apply_ideal_curve(series, chart_type=chart_type, day_count=len(days))

    payload: dict[str, Any] = {
        "chart_type": chart_type,
        "metric": metric,
        "since": since.isoformat(),
        "until": until.isoformat(),
        "series": series,
    }

    return payload


# ---------------------------------------------------------------------------
# Carry-over executor (used by drain task)
# ---------------------------------------------------------------------------


# ON_HOLD is the legacy status (ADR-0039): the API no longer accepts it on a write,
# but rows that still carry it are real incomplete work the board already shows in
# the Backlog column. Leaving them out of this tuple stranded them in the closed
# sprint under every policy, FK'd to a sprint nobody will reopen (#1781). They carry
# over exactly like the BACKLOG cards they render as.
_CARRY_OVER_INCOMPLETE_STATUSES = ("BACKLOG", "NOT_STARTED", "IN_PROGRESS", "REVIEW", "ON_HOLD")

# Statuses that mean "committed to this sprint but not begun", and therefore stop being
# true the moment ``carry_over_to="backlog"`` takes the task out of every sprint. Only
# these are rewritten to BACKLOG; IN_PROGRESS and REVIEW describe what a person is
# actually doing and survive the move (#2913 — see ``apply_carry_over``). ON_HOLD is
# rewritten for the same reason NOT_STARTED is: a sprint-less row only reaches the
# product-backlog grooming list as ``status=BACKLOG``, and ON_HOLD already folds into
# BACKLOG everywhere it is displayed, so the rewrite loses nothing a user could see.
_DECOMMITTED_ON_CARRY_OVER_TO_BACKLOG = ("NOT_STARTED", "ON_HOLD")


def apply_carry_over(
    sprint: Any,
    carry_over_to: str,
    *,
    warnings_out: list[dict[str, Any]] | None = None,
) -> list[str]:
    """Reassign incomplete tasks per the carry-over policy.

    Called from inside ``close_sprint`` after ``completed_*`` is snapshotted and the
    sprint state has been advanced. ``completed_*`` reflects only tasks that completed
    within the sprint window.

    **The two policies are not symmetric, and the asymmetry is deliberate (#2913).**
    A sprint target is a re-commitment — the task moves to another sprint and keeps
    everything else, so that branch is a pure FK reassignment. ``backlog`` is a
    *de*-commitment, and one status has to change to record it:

    * ``NOT_STARTED`` -> ``BACKLOG``. NOT_STARTED means "committed, not begun"; once
      the task is out of every sprint that is no longer true. It also keeps the row in
      the product-backlog grooming list, which is scoped ``status=BACKLOG AND
      sprint IS NULL`` (``product_backlog_services._backlog_stories``) — preserving
      NOT_STARTED would drop uncommitted work out of the one surface built to
      re-prioritize it.
    * ``IN_PROGRESS`` and ``REVIEW`` are **preserved**. These are a contributor's
      real state, not a commitment level, and sprint housekeeping they did not perform
      must not silently discard them. This branch used to overwrite both with BACKLOG,
      so somebody came back to find their own card moved out from under them with no
      notice they could act on. The board is project-scoped by status
      (``useScheduleTasks`` fetches every live task, unfiltered), so a sprint-less
      IN_PROGRESS task still renders in its real column.
    * ``BACKLOG`` is already BACKLOG and is untouched either way.
    * Legacy ``ON_HOLD`` (#1781) carries over under either policy and becomes
      ``BACKLOG`` under the backlog policy, the column it already renders in.

    Nothing is lost in either direction regardless: ``snapshot_sprint_task_outcomes``
    runs *before* this and records every task's pre-close ``final_status``.

    **A sprint target runs the ADR-0101 guardrails per task (#5401).** The move used to be
    a bare FK write that skipped the evaluator ``TaskSerializer`` applies to every other
    user-initiated assignment, so a close could land a task outside the target's window
    past an Owner BLOCK, or carry a task that has since become a phase. Refusing the
    whole close over one row would strand the sprint, so each task is judged alone:
    clean and WARN-level tasks carry; a task that trips a BLOCK (or the unconditional
    phase rule) stays in the closing sprint. Every tripped rule is appended to
    ``warnings_out`` as ``{task_id, task_name, rule, detail, blocked}`` so the close
    request can report it. Backlog moves are a de-commitment and are not evaluated.

    Returns the IDs of the tasks that were moved, so the caller can broadcast a
    single ``tasks_bulk_mutated`` event — without it, connected clients keep
    showing the carried-over tasks under the just-closed sprint until a refetch.
    """
    from trueppm_api.apps.projects.models import Sprint, Task
    from trueppm_api.apps.projects.serializers import TaskSerializer

    if carry_over_to == "none":
        return []

    incomplete = Task.objects.filter(
        sprint_id=sprint.pk,
        status__in=_CARRY_OVER_INCOMPLETE_STATUSES,
        is_deleted=False,
    ).select_related("project")
    if carry_over_to == "backlog":
        return _decommit_to_backlog(incomplete)

    # Otherwise treat as a UUID string referencing another sprint in the same
    # project. Caller is expected to have validated this upstream.
    target = Sprint.objects.get(pk=carry_over_to)
    evaluator = TaskSerializer()
    moved_ids: list[str] = []
    for task in incomplete:
        tripped, blocked = _carry_guardrail_verdict(evaluator, task, target)
        if warnings_out is not None:
            warnings_out.extend(_carry_warnings(task, tripped, blocked))
        if blocked is not None:
            continue
        task.sprint_id = carry_over_to
        task.save(update_fields=["sprint"])
        moved_ids.append(str(task.pk))
    return moved_ids


def _decommit_to_backlog(incomplete: Any) -> list[str]:
    """The ``backlog`` carry-over policy of :func:`apply_carry_over`."""
    from trueppm_api.apps.projects.models import TaskStatus

    moved_ids: list[str] = []
    # Iterate to call .save() so VersionedModel bumps server_version on each
    # task — queryset.update() bypasses the model and mobile sync misses it.
    for task in incomplete:
        task.sprint = None
        fields = ["sprint"]
        if task.status in _DECOMMITTED_ON_CARRY_OVER_TO_BACKLOG:
            task.status = TaskStatus.BACKLOG
            fields.append("status")
        task.save(update_fields=fields)
        moved_ids.append(str(task.pk))
    return moved_ids


def _carry_guardrail_verdict(
    evaluator: Any, task: Any, target: Any
) -> tuple[list[str], tuple[str, str] | None]:
    """Judge one carried task against the target sprint's ADR-0101 guardrails.

    Returns ``(tripped_rules, blocked)``, where ``blocked`` is ``(rule, detail)`` when
    the task must stay in the closing sprint and ``None`` when it may carry. A refusal
    is returned rather than raised so one row cannot strand the whole close.
    """
    from rest_framework.exceptions import ValidationError as DRFValidationError

    from trueppm_api.apps.projects.serializers import (
        GUARDRAIL_WARNING_COPY,
        GuardrailBlockedError,
    )

    try:
        return evaluator._evaluate_task_guardrails(task, target), None
    except GuardrailBlockedError as exc:
        return [], (exc.rule, exc.message)
    except DRFValidationError:
        # Phase in sprint (ADR-0293): unconditional, not owner-escalatable.
        return [], ("phase_in_sprint", GUARDRAIL_WARNING_COPY["phase_in_sprint"])


def _carry_warnings(
    task: Any, tripped: list[str], blocked: tuple[str, str] | None
) -> list[dict[str, Any]]:
    """The close response's warning rows for one task: its refusal, or its WARN rules."""
    from trueppm_api.apps.projects.models import format_qualified_task_ref
    from trueppm_api.apps.projects.serializers import GUARDRAIL_WARNING_COPY

    if blocked is not None:
        rules = [(blocked[0], blocked[1])]
    else:
        rules = [(rule, GUARDRAIL_WARNING_COPY.get(rule, "")) for rule in tripped]
    return [
        {
            "task_id": str(task.pk),
            "task_qualified_id": format_qualified_task_ref(task),
            "task_name": task.name,
            "rule": rule,
            "detail": detail,
            "blocked": blocked is not None,
        }
        for rule, detail in rules
    ]


def drop_blocked_carry_outcomes(sprint: Any, blocked_task_ids: list[str]) -> None:
    """Flip the snapshot rows of tasks a carry-over left behind from carried to dropped.

    The snapshot runs before the carry-over and optimistically marks every incomplete
    task carried; a task the ADR-0101 guardrails refused stays in ``sprint``, so its
    row must not claim a destination (#5401). Shared by the live close and seed replay.
    """
    from trueppm_api.apps.projects.models import SprintTaskDisposition, SprintTaskOutcome

    if blocked_task_ids:
        SprintTaskOutcome.objects.filter(sprint=sprint, task_id__in=blocked_task_ids).update(
            disposition=SprintTaskDisposition.DROPPED, next_sprint=None
        )


def snapshot_sprint_task_outcomes(sprint: Any, *, carry_over_to: str) -> None:
    """Record per-task membership-at-close for sprint review (ADR-0176 §2, #982).

    Writes one ``SprintTaskOutcome`` row for every task linked to ``sprint`` at
    close. MUST be called inside the close transaction, AFTER
    ``snapshot_completed_metrics`` (so ``final_status`` matches the state the
    completed_* snapshot used) and BEFORE ``apply_carry_over`` (which mutates
    ``Task.sprint`` and would otherwise erase the membership set).

    Disposition is derived from ``final_status`` + the carry-over *policy* (not
    post-hoc from the moved-ID list) so it stays faithful even if #871 later
    restructures the move: COMPLETE -> ``completed``; incomplete + a sprint
    target -> ``carried`` (with ``next_sprint``); incomplete + ``backlog`` /
    ``none`` -> ``dropped``. Idempotent: ``bulk_create(ignore_conflicts=True)``
    against the ``(sprint, task)`` unique constraint, so an outbox re-drain is a
    no-op. The caller does NOT wrap this in try/except — capturing the audit is
    part of the close's definition of done, so a failure must roll the close back
    and let the drain re-queue the request, which it does for a bounded number of
    attempts before abandoning it (#2894: the retry this sentence promised did
    not exist until then — the request was marked FAILED and never picked up).
    """
    from trueppm_api.apps.projects.models import (
        SprintTaskDisposition,
        SprintTaskOutcome,
        Task,
        TaskStatus,
    )

    # "none" leaves incomplete tasks in the closed sprint; "backlog" nulls the FK;
    # any other value is a destination sprint UUID. Only the last is a carry.
    carries_to_sprint = carry_over_to not in ("none", "backlog")
    next_sprint_id = carry_over_to if carries_to_sprint else None

    rows = []
    for task in Task.objects.filter(sprint_id=sprint.pk, is_deleted=False):
        if task.status == TaskStatus.COMPLETE:
            disposition = SprintTaskDisposition.COMPLETED
            row_next_sprint_id = None
        elif carries_to_sprint and task.status in _CARRY_OVER_INCOMPLETE_STATUSES:
            # Only tasks apply_carry_over actually moves count as carried. Every
            # non-COMPLETE status is in the carry-over filter now (legacy ON_HOLD
            # joined it in #1781), but the check stays keyed on the shared tuple so
            # the two functions cannot disagree if a status is ever added.
            disposition = SprintTaskDisposition.CARRIED
            row_next_sprint_id = next_sprint_id
        else:
            disposition = SprintTaskDisposition.DROPPED
            row_next_sprint_id = None
        rows.append(
            SprintTaskOutcome(
                sprint=sprint,
                task=task,
                task_short_id=f"T-{task.short_id}" if task.short_id else "",
                task_title=task.name,
                story_points=task.story_points,
                final_status=task.status,
                disposition=disposition,
                next_sprint_id=row_next_sprint_id,
                was_pending=task.sprint_pending,
            )
        )
    if rows:
        SprintTaskOutcome.objects.bulk_create(rows, ignore_conflicts=True)


def incoming_carryover(sprint: Any) -> dict[str, Any]:
    """Read-only "what rolled forward from the prior sprint" preview (#865, ADR-0094 §3).

    Re-derives, for a PLANNED ``sprint``, the prior *closed* sprint's unfinished
    tasks and whether each one was pulled into this sprint — surfacing the
    close-time ``apply_carry_over`` decision as a Planning-side hint without
    mutating anything.

    The prior sprint is the most-recently-finished COMPLETED sprint in the same
    project whose ``finish_date`` precedes this sprint's ``start_date``. Its
    unfinished set is read from the immutable ``SprintTaskOutcome`` snapshot
    (``final_status != COMPLETE``) rather than the live ``Sprint.tasks`` set:
    carry-over reassigns the task ``sprint`` FK at close, so the closed sprint no
    longer holds the carried tasks — only the snapshot does. The snapshot also
    survives a later task hard-delete (``task`` FK is SET_NULL), so the preview
    stays faithful. ``pulled_in_to_current`` is True when the live task is now
    linked to *this* PLANNED sprint.

    Returns ``{"prior_sprint": {...} | None, "tasks": [...]}`` — an empty
    ``tasks`` list (and ``prior_sprint": None``) when there is no prior closed
    sprint, which the Planning sidebar uses to suppress itself.
    """
    from trueppm_api.apps.projects.models import (
        Sprint,
        SprintState,
        TaskStatus,
        format_qualified_ref,
        format_short_id_display,
        format_stored_task_display,
    )

    prior = (
        Sprint.objects.filter(
            project_id=sprint.project_id,
            state=SprintState.COMPLETED,
            finish_date__lt=sprint.start_date,
            is_deleted=False,
        )
        .order_by("-finish_date")
        .first()
    )
    if prior is None:
        return {"prior_sprint": None, "tasks": []}

    outcomes = (
        prior.task_outcomes.exclude(final_status=TaskStatus.COMPLETE)
        .select_related("task")
        .order_by("task_short_id")
    )
    # The prior sprint and every outcome row share this sprint's project, so one
    # key prefixes them all (a snapshot row has no live task to read it from).
    code = sprint.project.code
    tasks: list[dict[str, Any]] = []
    for o in outcomes:
        live = o.task if (o.task is not None and not o.task.is_deleted) else None
        tasks.append(
            {
                "id": str(o.task_id) if o.task_id else None,
                "short_id": o.task_short_id,
                # #2671: the carryover row rendered this raw hex short_id
                # directly (`t.short_id` in IncomingCarryoverCard) — the same
                # leak #2430 fixed on board cards, never applied here.
                # The outcome row stores "T-<hex>", so decode it with the
                # stored-form helper: format_short_id_display on the stored value
                # rendered "T-T-0000000A" (#3888).
                "short_id_display": format_stored_task_display(o.task_short_id),
                "qualified_id": format_qualified_ref(
                    code, format_stored_task_display(o.task_short_id)
                ),
                "name": o.task_title,
                "story_points": o.story_points,
                "type": live.type if live is not None else None,
                "pulled_in_to_current": bool(live is not None and live.sprint_id == sprint.pk),
            }
        )
    return {
        "prior_sprint": {
            "id": str(prior.pk),
            # #2671: was a naive f"SP-{prior.short_id}" that never decoded the
            # hex object_sequence — the same bug the Sprint serializer had.
            "short_id_display": format_short_id_display(prior.short_id, "SP"),
            "qualified_id": format_qualified_ref(
                code, format_short_id_display(prior.short_id, "SP")
            ),
            "name": prior.name,
            "start_date": prior.start_date.isoformat(),
            "finish_date": prior.finish_date.isoformat(),
        },
        "tasks": tasks,
    }


def compute_sprint_burn_status(sprint: Any, snapshots: list[Any]) -> dict[str, Any]:
    """Server-compute a sprint's burn pace (#984).

    Moves the burn math that lived in the web ``BurnChart`` server-side so MCP /
    mobile / any REST consumer can read the pace verdict and projected finish
    without re-deriving them. Uses the same linear-ideal + trend formula as the
    ``my-active-sprints`` feed so the two never drift.

    Returns ``{burn_status, trend_points, projected_finish_date}``:
      - ``no_data`` — no points commitment baseline, or no snapshots yet;
      - ``ahead`` — more than ~10% of committed ahead of the ideal line;
      - ``behind`` — more than ~10% behind;
      - ``on_track`` — within +/-10% of ideal.
    ``trend_points`` is signed (positive = ahead of ideal). ``snapshots`` must be
    ordered ascending by date (the caller passes the burndown series).

    ``burn_status_reason`` says why a ``no_data`` status is not computable (rule 119,
    #4778): ``no_commitment`` (nothing committed at activation) or ``no_snapshots``
    (no burn snapshot written yet); null whenever a pace was computed.
    """
    import math
    from datetime import timedelta

    committed = sprint.committed_points or 0
    if committed <= 0 or not snapshots:
        return {
            "burn_status": "no_data",
            "burn_status_reason": "no_commitment" if committed <= 0 else "no_snapshots",
            "trend_points": None,
            "projected_finish_date": None,
        }

    today = project_today(sprint.project)
    remaining = snapshots[-1].remaining_points
    day, trend_points = sprint_trend_points(sprint, remaining, today)

    threshold = max(1, round(committed * 0.1))
    if trend_points > threshold:
        burn_status = "ahead"
    elif trend_points < -threshold:
        burn_status = "behind"
    else:
        burn_status = "on_track"

    # Projected finish: today + remaining / (points burned per day so far).
    burn_rate = (committed - remaining) / day if day > 0 else 0
    projected_finish_date = None
    if burn_rate > 0 and remaining > 0:
        forecast_days = math.ceil(remaining / burn_rate)
        projected_finish_date = (today + timedelta(days=forecast_days)).isoformat()

    return {
        "burn_status": burn_status,
        "burn_status_reason": None,
        "trend_points": trend_points,
        "projected_finish_date": projected_finish_date,
    }


def sprint_trend_points(sprint: Any, remaining: int, today: date) -> tuple[int, int]:
    """The sprint day and the signed points ahead of the linear ideal line.

    The one formula for sprint pace (ADR-1314 amendment, #4778). The burndown owner
    (:func:`compute_sprint_burn_status`) and the ``/me/active-sprints/`` card both
    call it, so the two cannot drift — they used to carry two copies. ``day`` is
    clamped to ``[1, window]``. Returns ``(day, trend_points)``; positive is ahead.
    """
    committed = sprint.committed_points or 0
    window = (sprint.finish_date - sprint.start_date).days + 1
    elapsed = (today - sprint.start_date).days + 1
    day = max(1, min(elapsed, window))
    ideal_now = committed * (1 - day / window) if window > 0 else 0
    return day, round(ideal_now - remaining)


def me_work_signals(
    user: Any,
    active_sprints: Iterable[Any],
    today: date | None = None,
    mcp_excluded: Any | None = None,
) -> dict[str, Any]:
    """Cross-program aggregate signals for the My Work focus cards (#1236, ADR-0221).

    Rolls up, over the requesting user's *own* member projects (the same scope as
    the ``/me/work/`` task queryset), minus any project that opted out of agent
    reads when the caller is an agent token, the signals for which a real
    server-side computation already exists — and honestly omits the rest (rule 120: never
    fabricate a number). Each key below is present **only** when it has real data;
    an absent key tells the web to render that card as-is.

    Backable signals surfaced here:
      - ``schedule_health`` — worst-first reduce of the per-project SPI-proxy band
        (:func:`program_rollup._schedule_health_by_project`). Omitted when every
        member project is ``unknown`` (no baseline / CPM basis yet).
      - ``forecast`` — the latest (max) Monte-Carlo P80 finish across the member
        projects, each read from the forecast owner's latest result (cache entry,
        else newest persisted run; ADR-1314). Omitted when no project has a P80.
      - ``sprint_burndown`` — the real :class:`SprintBurnSnapshot` series for the
        user's soonest-ending active sprint (the clock that matters most), plus the
        server-computed burn pace. Omitted when the user has no active sprint with a
        snapshot.
      - ``utilization`` — the requesting user's OWN load vs their OWN capacity for
        the soonest-ending active sprint (#1912). Load and target both come from the
        one existing capacity source of truth, :func:`capacity_summary` (load = Sigma
        ``units x task_working_days x hours/day``; target = ``max_units x
        sprint_working_days x hours/day``), scoped to the resource(s) that
        ``Resource.user`` links to this user. Omitted when the user has no linked
        resource, is not allocated on the lead sprint, or the window has zero
        capacity (no divide-by-zero). This is a **single-user, single-program**
        signal — the user's own allocation on their own work — NOT cross-program
        resource leveling or a cross-portfolio heat map (those are Enterprise).

    ``active_sprints`` is the already-materialized active-sprint queryset from the
    view, passed in to avoid re-querying; the lead sprint is chosen from it. Pure
    read — deterministic for a given DB state, safe to call on every GET.
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.projects.lifecycle import exclude_draft_projects

    signals: dict[str, Any] = {}

    # The user's member projects — the aggregate scope. One query, reused below.
    # Excludes soft-deleted projects so the signal scope mirrors the /me/work/
    # task queryset exactly (a project dropped from the task list must not linger
    # in its schedule-health / forecast rollup).
    membership = ProjectMembership.objects.filter(
        user=user, is_deleted=False, project__is_deleted=False
    )
    # ADR-0678 (#3001): ``schedule_health`` and ``forecast`` reduce over the
    # membership set directly, NOT over ``active_sprints`` — so scoping the sprint
    # list upstream does not scope them, and an opted-out project would still steer
    # the worst-first health band and could supply the literal P80 date the forecast
    # reports. An aggregate is still that project's data: ``due_today_count`` on the
    # same response is scoped for exactly this reason.
    if mcp_excluded is not None:
        membership = membership.exclude(project_id__in=mcp_excluded)
    if not membership.exists():
        return signals

    # Drafts are excluded (#2962/#3128). Same argument as the ADR-0678 note above,
    # for a different reason: these two signals reduce WORST-first over the whole
    # membership set, so one half-built plan sets the band the user reads, and its
    # Monte-Carlo run can supply the literal P80 date reported as "when is
    # everything I'm on done".
    #
    # Scoped to these two signals ONLY, and deliberately not applied to
    # ``membership`` itself. The exclusion belongs to the cross-project
    # *aggregates*; ``sprint_burndown`` and ``utilization`` below are the caller's
    # own sprint and their own allocation — their own work, which a draft does not
    # make secret. Narrowing the shared queryset would have blanked those two cards
    # for a user whose only project is a draft, which is the opposite of what the
    # exclusion list asks for.
    member_project_ids = list(
        exclude_draft_projects(membership).values_list("project_id", flat=True).distinct()
    )

    # Each signal is omitted (rule 120: never fabricate a number) rather than
    # zero-filled when it has no real basis, so an absent key tells the web to
    # render that card as-is. Both helpers already return ``None`` for an empty
    # id list, which is the draft-only case.
    for key, value in (
        ("schedule_health", _schedule_health_signal(member_project_ids, today)),
        ("forecast", _forecast_signal(member_project_ids)),
    ):
        if value is not None:
            signals[key] = value

    lead_sprint = min(list(active_sprints), key=lambda s: s.finish_date, default=None)
    if lead_sprint is None:
        return signals

    for key, value in (
        ("sprint_burndown", _sprint_burndown_signal(lead_sprint)),
        ("utilization", _utilization_signal(user, lead_sprint)),
    ):
        if value is not None:
            signals[key] = value

    return signals


def _schedule_health_signal(
    member_project_ids: list[Any], today: date | None = None
) -> dict[str, Any] | None:
    """Worst-first reduce of the per-project SPI-proxy band.

    ``None`` when every member project is ``unknown`` — no baseline or CPM basis
    yet, so there is no health to report.
    """
    from trueppm_api.apps.projects.models import AggregationPolicy
    from trueppm_api.apps.projects.program_rollup import (
        _reduce_health,
        _schedule_health_by_project,
    )

    bands_by_project = _schedule_health_by_project(member_project_ids, today)
    band = _reduce_health(
        list(bands_by_project.values()),
        AggregationPolicy.WORST.value,
        {},  # weights unused for the WORST policy
        member_project_ids,
    )
    real_bands = sum(1 for b in bands_by_project.values() if b != "unknown")
    if band == "unknown" or real_bands == 0:
        return None
    return {"band": band, "project_count": real_bands}


def _forecast_signal(member_project_ids: list[Any]) -> dict[str, Any] | None:
    """Latest Monte-Carlo P80 finish across the user's member projects.

    An ECHO of the forecast owner, ``GET /projects/{id}/monte-carlo/latest/``
    (ADR-1314, amended by #4778): each project's P80 is the owner's latest result —
    the cache entry first, then the newest persisted run — read through
    :func:`latest_forecast_p80_by_project`. This used to read the persisted
    ``MonteCarloRun`` only, so whenever the cache entry was fresher than the
    persisted row the My Work card showed a different date from the project's own
    forecast. The max across projects is the honest "when is
    everything I'm on done at 80% confidence"; ``as_of`` is the driving project's
    ``last_run_at``, the owner's as_of. Projects with no P80 contribute nothing.
    """
    from trueppm_api.apps.projects.metric_provenance import (
        MY_WORK_FORECAST_DEFINED,
        definitions_by_field,
        latest_forecast_p80_by_project,
    )
    from trueppm_api.apps.projects.models import Project

    latest = latest_forecast_p80_by_project(member_project_ids)
    if not latest:
        return None
    # Tie on the date breaks on project id so the driving project is deterministic.
    lead_id, (p80, last_run_at) = max(latest.items(), key=lambda kv: (kv[1][0], kv[0]))
    project_name = Project.objects.filter(pk=lead_id).values_list("name", flat=True).first()
    if project_name is None:
        return None
    return {
        "p80_finish": p80.isoformat(),
        "project_id": lead_id,
        "project_name": project_name,
        "as_of": last_run_at,
        "definitions": definitions_by_field(MY_WORK_FORECAST_DEFINED),
    }


def _sprint_burndown_signal(lead_sprint: Any) -> dict[str, Any] | None:
    """The lead sprint's burn series and pace: an ECHO of ``/sprints/{id}/burndown/``.

    ADR-1314 (amended by #4778) names the sprint burndown endpoint the owner of the
    sprint burn figures. This reads the same snapshot rows in the same order and calls
    the same :func:`compute_sprint_burn_status`, so the card and the sprint's own
    chart cannot disagree; it carries the same ``as_of`` and ``definitions``.
    """
    from trueppm_api.apps.projects.metric_provenance import (
        MY_WORK_SPRINT_BURN_DEFINED,
        definitions_by_field,
    )
    from trueppm_api.apps.projects.models import SprintBurnSnapshot

    snapshots = list(
        SprintBurnSnapshot.objects.filter(sprint_id=lead_sprint.pk).order_by("snapshot_date")
    )
    if not snapshots:
        return None
    burn = compute_sprint_burn_status(lead_sprint, snapshots)
    return {
        "sprint_id": str(lead_sprint.pk),
        "sprint_name": lead_sprint.name,
        "committed_points": lead_sprint.committed_points or 0,
        "series": [
            {"date": s.snapshot_date.isoformat(), "remaining_points": s.remaining_points}
            for s in snapshots
        ],
        "burn_status": burn["burn_status"],
        "burn_status_reason": burn["burn_status_reason"],
        "trend_points": burn["trend_points"],
        "projected_finish_date": burn["projected_finish_date"],
        "as_of": timezone.now().isoformat(),
        "definitions": definitions_by_field(MY_WORK_SPRINT_BURN_DEFINED),
    }


def _utilization_signal(user: Any, lead_sprint: Any) -> dict[str, Any] | None:
    """The requesting user's OWN load vs their OWN capacity on the lead sprint (#1912).

    The one capacity source of truth (:func:`capacity_summary`) is sprint-scoped and
    keyed by ``TaskResource.resource`` — a different assignment axis than the
    ``Task.assignee`` that drives the My Work list — so we bridge to the caller via
    ``Resource.user`` and reuse the SAME lead sprint the burndown uses. Reusing
    ``capacity_summary`` keeps this byte-identical to the Sprints capacity panel
    rather than inventing a parallel capacity model.

    Only the requesting user's own resource rows are read, so this never leaks
    another member's or another program's load. It is a **single-user,
    single-program** signal — not cross-program leveling or a portfolio heat map,
    both of which are Enterprise.

    ``None`` when the user has no linked resource, is not allocated on the lead
    sprint, or has neither hours assigned nor capacity in it. Hours assigned against no
    capacity (0% availability) have no ratio either, but they are over capacity, so
    they are reported as such with ``ratio`` 0, as :func:`capacity_summary` reports
    its totals.
    """
    from trueppm_api.apps.projects.metric_provenance import (
        MY_WORK_UTILIZATION_DEFINED,
        definitions_by_field,
    )
    from trueppm_api.apps.resources.capacity import BaselineAccess
    from trueppm_api.apps.resources.models import Resource

    my_resource_ids = {
        str(rid) for rid in Resource.objects.filter(user=user).values_list("id", flat=True)
    }
    if not my_resource_ids:
        return None

    # Their own row is the only one read, so their own baseline is the only one needed.
    summary = capacity_summary(lead_sprint, BaselineAccess(user_id=user.pk))
    mine = [m for m in summary["members"] if m["member_id"] in my_resource_ids]
    committed = sum(float(m["committed_hours"]) for m in mine)
    available = sum(float(m["available_hours"]) for m in mine)
    if not mine or (available <= 0 and committed <= 0):
        return None

    no_capacity = available <= 0
    ratio = 0.0 if no_capacity else committed / available
    return {
        "sprint_id": str(lead_sprint.pk),
        "sprint_name": lead_sprint.name,
        "committed_hours": round(committed, 2),
        "available_hours": round(available, 2),
        "ratio": round(ratio, 4),
        "is_over": committed > available,
        "label": _capacity_label(float("inf") if no_capacity else ratio),
        "as_of": timezone.now().isoformat(),
        "definitions": definitions_by_field(MY_WORK_UTILIZATION_DEFINED),
    }


def _milestone_slip_for_sprint(sprint: Any) -> dict[str, Any] | None:
    """Realized schedule slip of the bound milestone vs its active baseline (#1098).

    Pairs the sprint's points miss with its days-of-slip so the closed-sprint card
    answers "what did this sprint do to my milestone date" in one read, instead of
    leaving the PM to leave for the Schedule view and eyeball it.

    This is the *realized* consequence, deliberately NOT the milestone rollup's
    planned ``variance_days`` (which compares sprint plan dates to CPM): the
    milestone's actual finish (once hit) or its current CPM forecast, measured
    against the baseline finish committed at plan time. Positive ``slip_days`` = late.

    Schedule facts are not velocity-private (mirrors the milestone-health carve-out),
    so this is never ADR-0104-gated — only the points half of the rendered line is.
    Returns None (the card hides the line) unless the sprint is bound to a live
    milestone with a computable forecast finish AND an active baseline carries a
    finish date for that milestone.
    """
    from trueppm_api.apps.projects.models import (
        Baseline,
        BaselineTask,
        format_qualified_ref,
        format_short_id_display,
    )
    from trueppm_api.apps.scheduling.finish_reading import (
        actual_finish_reading,
        finish_shift_days,
        milestones_without_work_predecessor,
        task_finish_at_day_start,
    )

    milestone = sprint.target_milestone
    if milestone is None or milestone.is_deleted:
        return None
    # actual_finish once the milestone is hit, else the live CPM forecast spine
    # (consistent with ForecastSnapshot.cpm_finish / reforecast-on-close, #860).
    forecast_finish = milestone.actual_finish or milestone.early_finish
    if forecast_finish is None:
        return None

    active_baseline = Baseline.objects.filter(
        project_id=sprint.project_id, is_active=True, is_deleted=False
    ).first()
    if active_baseline is None:
        return None
    # .first() returns None both when there is no row and when the row's finish is
    # null — either way the slip is uncomputable and the line is hidden.
    baseline_row = (
        BaselineTask.objects.filter(baseline=active_baseline, task_id=milestone.pk)
        .values_list("finish", "finish_at_day_start")
        .first()
    )
    baseline_finish = baseline_row[0] if baseline_row is not None else None
    if baseline_row is None or baseline_finish is None:
        return None

    # Measured in working time (#4197): a milestone baselined at the end of a
    # Friday and now forecast at the start of the next Monday has not slipped. An
    # actual finish is a recorded day, read as its end -- the schedule-variance
    # convention get_schedule_variance_days and
    # program_rollup._schedule_variance_by_project share, via
    # actual_finish_reading -- except a milestone with no work predecessor, which is
    # read at the start of its day to match its baseline capture (#4460). A live
    # forecast carries the engine's edge of the day.
    base = (baseline_finish, baseline_row[1])
    if milestone.actual_finish is not None:
        forecast = actual_finish_reading(
            milestone.actual_finish,
            is_milestone=True,
            has_work_predecessor=not milestones_without_work_predecessor([milestone.pk]),
        )
    else:
        forecast = (forecast_finish, task_finish_at_day_start(milestone))
    slip_days = finish_shift_days(
        base,
        forecast,
        _project_sched_calendar(sprint.project_id) if (base[1] or forecast[1]) else None,
    )

    return {
        "milestone_id": str(milestone.pk),
        "milestone_name": milestone.name,
        "milestone_short_id": f"T-{milestone.short_id}" if milestone.short_id else "",
        # #3888: the citable form; milestone_short_id above stays the raw-hex
        # shape it always had, for existing clients.
        "milestone_qualified_id": format_qualified_ref(
            sprint.project.code, format_short_id_display(milestone.short_id, "T")
        ),
        "slip_days": slip_days,
        "baseline_finish": baseline_finish.isoformat(),
        "forecast_finish": forecast_finish.isoformat(),
        "basis": "actual" if milestone.actual_finish is not None else "forecast",
    }


def sprint_outcome_payload(sprint: Any, request: Any) -> dict[str, Any]:
    """Assemble the consolidated sprint-review read (#985, ADR-0176 §3).

    Composes the closing membership ("what didn't ship", #982), the goal verdict
    (#983), the velocity delta + burn status (#984), the commitment aggregates,
    a retro summary, and the realized milestone slip (#1098) into one read so the
    #567 UI and the MCP adapter bind to a single endpoint instead of stitching five
    calls or deriving review numbers client-side (the API-first contract).

    Privacy (ADR-0104) is enforced here, once: when the requester's tier is below
    the velocity audience, the whole ``velocity`` block is omitted AND the
    per-task ``story_points`` in ``didnt_ship`` are nulled (so the suppressed
    point total can't be reconstructed by summing line items) — titles, counts,
    and dispositions stay. The commitment completion ratios stay (the
    "milestone-health %" carve-out). Retro free text rides the RetroVisibility
    gate.

    Works for any state: CLOSED returns the snapshotted membership; ACTIVE/PLANNED
    return a ``provisional`` live derivation (current incomplete tasks, disposition
    not yet decided). ``outcome_recorded`` is False for sprints closed before #982
    shipped (no SprintTaskOutcome rows) so the client can say so honestly.
    """
    from trueppm_api.apps.projects.models import SprintState
    from trueppm_api.apps.projects.signal_privacy_services import can_read_signal

    is_closed = sprint.state == SprintState.COMPLETED
    velocity_readable = can_read_signal(request, sprint.project_id, "velocity")

    outcome_recorded, didnt_ship, epic_task_ids = _didnt_ship_rows(
        sprint, is_closed=is_closed, velocity_readable=velocity_readable
    )

    return {
        "sprint_id": str(sprint.pk),
        "state": sprint.state,
        "provisional": not is_closed,
        "outcome_recorded": outcome_recorded,
        "name": sprint.name,
        "start_date": sprint.start_date.isoformat(),
        "finish_date": sprint.finish_date.isoformat(),
        "closed_at": sprint.closed_at.isoformat() if sprint.closed_at else None,
        "goal": sprint.goal,
        "goal_outcome": sprint.goal_outcome,
        "commitment": _commitment_block(sprint),
        # velocity-unfiltered-ok: emitted only when velocity_readable (next line).
        "velocity": _velocity_block(sprint) if velocity_readable else None,
        "didnt_ship": didnt_ship,
        "didnt_ship_summary": _didnt_ship_summary(
            didnt_ship, epic_task_ids=epic_task_ids, velocity_readable=velocity_readable
        ),
        "retro_summary": _retro_summary_block(sprint, request),
        "review": _sprint_review_block(
            sprint, is_closed=is_closed, velocity_readable=velocity_readable
        ),
        # Realized milestone slip (#1098) — only on the CLOSED card; the
        # "what did this sprint do to my date" question resolves at close.
        "milestone_slip": _milestone_slip_for_sprint(sprint) if is_closed else None,
    }


def _didnt_ship_rows(
    sprint: Any, *, is_closed: bool, velocity_readable: bool
) -> tuple[bool, list[dict[str, Any]], set[str]]:
    """The "what didn't ship" list (#982), whether outcomes were recorded, and epic ids.

    A CLOSED sprint reads its snapshotted ``SprintTaskOutcome`` rows; ACTIVE/PLANNED
    derive a *provisional* list from the currently-incomplete tasks, whose disposition
    is not decided until close.

    ``outcome_recorded`` is False for sprints closed before #982 shipped (no outcome
    rows at all), so the client can say so honestly rather than imply an empty sprint.

    Privacy (ADR-0104): when the requester may not read velocity, each row's
    ``story_points`` is nulled — titles, counts, and dispositions stay.

    The third value is the ids of the listed rows that are epics. An epic stays in
    the list (it was in the sprint and did not ship, which is what the list says),
    but its points are its stories' points, so ``_didnt_ship_summary`` leaves it out
    of the carried/dropped point totals the way ``committed_sprint_tasks`` leaves it
    out of the commitment (#1781). Without that, completed + carried + dropped
    points exceed the committed figure. An outcome row whose task was hard-deleted
    has no type to read and counts as a non-epic.
    """
    from trueppm_api.apps.projects.models import (
        SprintTaskDisposition,
        SprintTaskOutcome,
        Task,
        TaskStatus,
        TaskType,
        format_qualified_ref,
        format_short_id_display,
        format_stored_task_display,
    )

    # Every row is this sprint's project's task (a snapshot row may have lost its
    # live task), so one key qualifies them all at read time — which also covers
    # outcome rows snapshotted before the qualified form existed (#3888).
    code = sprint.project.code
    if not is_closed:
        # Provisional: current incomplete tasks; disposition is decided at close.
        live = list(
            Task.objects.filter(sprint_id=sprint.pk, is_deleted=False).exclude(
                status=TaskStatus.COMPLETE
            )
        )
        provisional_rows = [
            {
                "task_id": str(t.pk),
                "task_short_id": f"T-{t.short_id}" if t.short_id else "",
                "task_qualified_id": format_qualified_ref(
                    code, format_short_id_display(t.short_id, "T")
                ),
                "task_title": t.name,
                "story_points": t.story_points if velocity_readable else None,
                "final_status": t.status,
                "disposition": None,  # not decided until close
                "next_sprint_id": None,
                "next_sprint_name": None,
                "was_pending": t.sprint_pending,
            }
            for t in live
        ]
        return False, provisional_rows, {str(t.pk) for t in live if t.type == TaskType.EPIC}

    rows = list(
        SprintTaskOutcome.objects.filter(sprint=sprint).select_related("next_sprint", "task")
    )
    didnt_ship = [
        {
            "task_id": str(r.task_id) if r.task_id else None,
            "task_short_id": r.task_short_id,
            "task_qualified_id": format_qualified_ref(
                code, format_stored_task_display(r.task_short_id)
            ),
            "task_title": r.task_title,
            "story_points": r.story_points if velocity_readable else None,
            "final_status": r.final_status,
            "disposition": r.disposition,
            "next_sprint_id": str(r.next_sprint_id) if r.next_sprint_id else None,
            "next_sprint_name": r.next_sprint.name if r.next_sprint else None,
            "was_pending": r.was_pending,
        }
        for r in rows
        if r.disposition != SprintTaskDisposition.COMPLETED
    ]
    epic_ids = {str(r.task_id) for r in rows if r.task is not None and r.task.type == TaskType.EPIC}
    return len(rows) > 0, didnt_ship, epic_ids


def _didnt_ship_summary(
    didnt_ship: list[dict[str, Any]], *, epic_task_ids: set[str], velocity_readable: bool
) -> dict[str, Any]:
    """Carried/dropped counts and point totals.

    Counts always render; the point totals are nulled when velocity is gated, so the
    suppressed total can't be reconstructed by summing the line items (ADR-0104).
    Counts are of the listed rows, epics included; the point totals skip epics so
    they add up against the committed figure, which never held an epic (#1781).
    """
    from trueppm_api.apps.projects.models import SprintTaskDisposition

    def _count(disposition: str) -> int:
        return sum(1 for d in didnt_ship if d["disposition"] == disposition)

    def _points(disposition: str) -> int | None:
        if not velocity_readable:
            return None
        return sum(
            d["story_points"] or 0
            for d in didnt_ship
            if d["disposition"] == disposition and d["task_id"] not in epic_task_ids
        )

    return {
        "carried_count": _count(SprintTaskDisposition.CARRIED),
        "carried_points": _points(SprintTaskDisposition.CARRIED),
        "dropped_count": _count(SprintTaskDisposition.DROPPED),
        "dropped_points": _points(SprintTaskDisposition.DROPPED),
    }


def _commitment_block(sprint: Any) -> dict[str, Any]:
    """Commitment aggregates — always rendered.

    The completion ratios are the "milestone-health %" carve-out from the ADR-0104
    velocity gate: they stay visible even when the point figures behind them do not.
    """
    committed_p = sprint.committed_points
    completed_p = sprint.completed_points
    committed_t = sprint.committed_task_count
    completed_t = sprint.completed_task_count
    return {
        "committed_points": committed_p,
        "committed_task_count": committed_t,
        "completed_points": completed_p,
        "completed_task_count": completed_t,
        "completion_ratio_points": round((completed_p or 0) / committed_p, 4)
        if committed_p
        else None,
        "completion_ratio_tasks": round((completed_t or 0) / committed_t, 4)
        if committed_t
        else None,
    }


def _velocity_block(sprint: Any) -> dict[str, Any]:
    """Velocity delta + burn status. Callers gate this on ``can_read_signal`` (ADR-0104).

    The burn fields echo the sprint burndown owner (ADR-1314 amendment, #4778): the
    same computation, its ``burn_status_reason`` (so a ``no_data`` here names its
    cause as the owner does), and the owner's sentences for those three figures.
    """
    from trueppm_api.apps.projects.metric_provenance import definitions_for

    snapshot_list = list(sprint.burn_snapshots.all().order_by("snapshot_date"))
    burn = compute_sprint_burn_status(sprint, snapshot_list)
    # velocity-unfiltered-ok: the only caller emits this block iff velocity_readable.
    summary_v = velocity_summary_unfiltered(sprint.project_id)
    entry = next((e for e in summary_v["sprints"] if e["id"] == str(sprint.pk)), None)
    return {
        "completed_points": sprint.completed_points,
        "velocity_delta_points": entry["delta_vs_prior_points"] if entry else None,
        "rolling_avg_points": summary_v["rolling_avg_points"],
        "burn_status": burn["burn_status"],
        "burn_status_reason": burn["burn_status_reason"],
        "trend_points": burn["trend_points"],
        "projected_finish_date": burn["projected_finish_date"],
        "definitions": definitions_for(["burn_status", "trend_points", "projected_finish_date"]),
    }


def _retro_summary_block(sprint: Any, request: Any) -> dict[str, Any] | None:
    """Retro counts, with the free-text flag behind the RetroVisibility gate.

    ADR-0071 §3: notes are readable at PROJECT visibility for any member, or to
    MEMBER+ when TEAM_ONLY. Counts are always visible.

    The role comes from :func:`~trueppm_api.apps.access.permissions._membership_role`
    (#3411), which is the request-cached seam every other gate on this payload already
    uses — ``sprint_outcome_payload`` has resolved it once through ``can_read_signal``
    before this runs, so this is now a cache hit rather than a second query. It replaces
    a local ``ProjectMembership`` lookup that omitted ``is_deleted``: revocation
    soft-deletes the row against an unconditional ``(project, user)`` constraint, so a
    revoked Admin kept their ordinal and cleared the ``>= MEMBER`` arm below. That was
    defense in depth rather than a live leak — ``SprintViewSet.outcome`` sits behind
    ``IsProjectMember`` and a membership-scoped queryset, both floored, so a revoked
    caller never reached this function — but resolving the caller's role two different
    ways in one payload is exactly how the two drifted apart.
    """
    from trueppm_api.apps.access.models import Role
    from trueppm_api.apps.access.permissions import _membership_role
    from trueppm_api.apps.projects.models import RetroVisibility, SprintRetro

    retro = SprintRetro.objects.filter(sprint=sprint).prefetch_related("action_items").first()
    if retro is None:
        return None

    caller_role = _membership_role(request, sprint.project_id)
    can_read_notes = retro.team_visibility == RetroVisibility.PROJECT or (
        caller_role is not None and caller_role >= Role.MEMBER
    )
    return {
        "retro_id": str(retro.pk),
        "action_item_count": sum(1 for i in retro.action_items.all() if not i.is_deleted),
        "has_notes": bool(retro.notes) and can_read_notes,
    }


def _sprint_review_block(
    sprint: Any, *, is_closed: bool, velocity_readable: bool
) -> dict[str, Any]:
    """Accepted-vs-not breakdown + demo-ready list for the Sprint Review (ADR-0118, #924).

    Composes onto the consolidated outcome read. Acceptance is derived **live** from
    ``AcceptanceCriterion.met`` (the review *is* when the PO ticks acceptance), over
    the committed / at-close membership: ``SprintTaskOutcome`` rows for a closed
    sprint, the live committed task set for a provisional one. Three buckets —
    accepted (≥1 criterion, all met), not_accepted (≥1 criterion, not all met),
    no_criteria (zero criteria, a coverage-gap signal, never silently "accepted").
    Counts always render; ``*_points`` ride the same ADR-0104 velocity gate as the
    rest of the read. ``shipped`` is the completed subset (the demo/acceptance
    candidates) and ``demo_list`` the team-curated walkthrough (closed only — a
    provisional sprint has no outcome rows to flag yet).
    """
    from trueppm_api.apps.projects.models import SprintTaskDisposition

    entries = _review_entries(sprint, is_closed=is_closed)
    accept, unmet = _acceptance_by_task(entries)

    tally, accepted_points, not_accepted_points, shipped, demo_entries = _tally_review_entries(
        entries, accept, unmet, velocity_readable=velocity_readable
    )

    # #1130: order the demo walkthrough by demo_order (0 = unset sorts last but
    # stable), then short_id for a deterministic tie-break.
    demo_entries.sort(key=lambda e: (e["demo_order"] or 10**9, e["short_id"]))

    # #1129: committed-at-planning → shipped COUNT delta. Counts are ceremony-critical
    # and ALWAYS visible — the team knows what it committed, so this line is NOT behind
    # the ADR-0104 velocity/points gate (only points stay gated). Disposition isn't
    # decided until close, so the live incomplete set of a provisional sprint isn't yet
    # "carried" vs "dropped" — carried is omitted gracefully (null) there.
    # committed_count never held an epic (committed_sprint_tasks, #1781), so the
    # two counts set against it leave epics out too, or a completed epic reads as
    # shipping more than was committed.
    commitment_block = {
        "committed_count": sprint.committed_task_count,
        "shipped_count": sum(1 for e in entries if e["shipped"] and not e["is_epic"]),
        "carried_count": sum(
            1
            for e in entries
            if e["disposition"] == SprintTaskDisposition.CARRIED and not e["is_epic"]
        )
        if is_closed
        else None,
    }

    return {
        "accepted_count": tally["accepted"],
        "not_accepted_count": tally["not_accepted"],
        "no_criteria_count": tally["no_criteria"],
        "accepted_points": accepted_points if velocity_readable else None,
        "not_accepted_points": not_accepted_points if velocity_readable else None,
        "shipped": shipped,
        "demo_list": [e["short_id"] for e in demo_entries],
        "commitment": commitment_block,
    }


def _tally_review_entries(
    entries: list[dict[str, Any]],
    accept: dict[Any, Any],
    unmet: Any,
    *,
    velocity_readable: bool,
) -> tuple[dict[str, int], int, int, list[dict[str, Any]], list[dict[str, Any]]]:
    """Bucket every entry into accepted / not_accepted / no_criteria.

    A task with zero acceptance criteria gets its own bucket rather than defaulting
    into "accepted" — that coverage gap is a signal the review needs to see, not one
    to swallow silently.

    Returns ``(tally, accepted_points, not_accepted_points, shipped, demo_entries)``.
    """
    tally = {"accepted": 0, "not_accepted": 0, "no_criteria": 0}
    points = dict.fromkeys(tally, 0)
    shipped: list[dict[str, Any]] = []
    demo_entries: list[dict[str, Any]] = []

    for e in entries:
        a = accept.get(e["task_id"]) if e["task_id"] else None
        met, total = (a["met"], a["total"]) if a else (0, 0)
        bucket = _acceptance_bucket(met, total)
        tally[bucket] += 1
        # An epic is listed (and can be demoed) but its points are its stories'
        # points, so it adds nothing to the accepted/not-accepted totals (#1781).
        pts = 0 if e["is_epic"] else (e["points"] or 0)
        points[bucket] += pts
        if e["shipped"]:
            shipped.append(
                _shipped_entry(
                    e, met=met, total=total, unmet=unmet, velocity_readable=velocity_readable
                )
            )
        if e["demo_ready"]:
            demo_entries.append(e)

    return tally, points["accepted"], points["not_accepted"], shipped, demo_entries


def _acceptance_bucket(met: int, total: int) -> str:
    """The tally key for a task with ``met`` of ``total`` acceptance criteria."""
    if total == 0:
        return "no_criteria"
    return "accepted" if met == total else "not_accepted"


def _review_entries(sprint: Any, *, is_closed: bool) -> list[dict[str, Any]]:
    """The review's membership set, normalized to one shape.

    A closed sprint reads its ``SprintTaskOutcome`` rows; a provisional one reads the
    live committed task set. ``outcome_id`` is the toggle-demo endpoint key and is
    ``None`` for provisional entries — there is no row yet, so demo curation is
    closed-only. ``is_epic`` is internal (never emitted): epics stay listed but out
    of every point and commitment-count sum (#1781); a hard-deleted task's row reads
    as a non-epic.
    """
    from trueppm_api.apps.projects.models import (
        SprintTaskDisposition,
        SprintTaskOutcome,
        Task,
        TaskStatus,
        TaskType,
        format_qualified_ref,
        format_short_id_display,
        format_stored_task_display,
    )

    code = sprint.project.code
    if is_closed:
        return [
            {
                "outcome_id": str(r.id),
                "task_id": r.task_id,
                "short_id": r.task_short_id,
                "qualified_id": format_qualified_ref(
                    code, format_stored_task_display(r.task_short_id)
                ),
                "title": r.task_title,
                "points": r.story_points,
                "demo_ready": r.demo_ready,
                "demo_order": r.demo_order,
                "presenter": r.presenter,
                "review_note": r.review_note,
                "flagged_to_backlog": r.flagged_to_backlog_task_id is not None,
                "disposition": r.disposition,
                "shipped": r.disposition == SprintTaskDisposition.COMPLETED,
                "is_epic": r.task is not None and r.task.type == TaskType.EPIC,
            }
            for r in SprintTaskOutcome.objects.filter(sprint=sprint).select_related("task")
        ]
    return [
        {
            "outcome_id": None,
            "task_id": t.pk,
            "short_id": f"T-{t.short_id}" if t.short_id else "",
            "qualified_id": format_qualified_ref(code, format_short_id_display(t.short_id, "T")),
            "title": t.name,
            "points": t.story_points,
            "demo_ready": False,  # no outcome row pre-close; curate at review
            "demo_order": 0,
            "presenter": "",
            "review_note": "",
            "flagged_to_backlog": False,
            "disposition": None,
            "shipped": t.status == TaskStatus.COMPLETE,
            "is_epic": t.type == TaskType.EPIC,
        }
        for t in Task.objects.filter(sprint_id=sprint.pk, is_deleted=False)
    ]


def _acceptance_by_task(
    entries: list[dict[str, Any]],
) -> tuple[dict[Any, dict[str, int]], dict[Any, list[dict[str, Any]]]]:
    """Per-task acceptance (met/total) and the *unmet* criteria names, in one query.

    No N+1 over the set. The unmet list powers the #1131 click-through ("which
    criterion failed?") on a criteria-incomplete story; ordered by
    ``AcceptanceCriterion.position`` so the disclosure reads in author order.
    """
    from trueppm_api.apps.projects.models import AcceptanceCriterion

    accept: dict[Any, dict[str, int]] = {}
    unmet: dict[Any, list[dict[str, Any]]] = {}
    task_ids = [e["task_id"] for e in entries if e["task_id"]]
    if not task_ids:
        return accept, unmet

    for ac in AcceptanceCriterion.objects.filter(task_id__in=task_ids, is_deleted=False).order_by(
        "position"
    ):
        d = accept.setdefault(ac.task_id, {"met": 0, "total": 0})
        d["total"] += 1
        if ac.met:
            d["met"] += 1
        else:
            unmet.setdefault(ac.task_id, []).append({"id": str(ac.id), "text": ac.text})
    return accept, unmet


def _shipped_entry(
    e: dict[str, Any],
    *,
    met: int,
    total: int,
    unmet: dict[Any, list[dict[str, Any]]],
    velocity_readable: bool,
) -> dict[str, Any]:
    """One row of the shipped/demo-candidate list."""
    return {
        "outcome_id": e["outcome_id"],  # toggle-demo key (null if provisional)
        "task_id": str(e["task_id"]) if e["task_id"] else None,
        "task_short_id": e["short_id"],
        "task_qualified_id": e["qualified_id"],
        "task_title": e["title"],
        "story_points": e["points"] if velocity_readable else None,
        "acceptance": {"met": met, "total": total},
        # #1131: the specific unmet criteria (names only) for the disclosure;
        # empty when fully accepted or no criteria.
        "unmet_criteria": unmet.get(e["task_id"], []) if e["task_id"] else [],
        # #1131 contributor note + #1132 carry-forward flag.
        "review_note": e["review_note"],
        "flagged_to_backlog": e["flagged_to_backlog"],
        "demo_ready": e["demo_ready"],
        # #1130: per-story demo curation (order + presenter).
        "demo_order": e["demo_order"],
        "presenter": e["presenter"],
    }


def toggle_demo_ready(outcome: Any, *, demo_ready: bool) -> Any:
    """Set a SprintTaskOutcome's review demo flag and broadcast (ADR-0118 §2).

    Idempotent: sets the boolean to the requested value (PUT-like). Best-effort
    board broadcast deferred to commit so co-viewers' review refetches; the model
    is unsynced, so the online refetch is the sole propagation.
    """
    from django.db import transaction

    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    if outcome.demo_ready != demo_ready:
        outcome.demo_ready = demo_ready
        outcome.save(update_fields=["demo_ready"])
        pid = str(outcome.sprint.project_id)
        sid = str(outcome.sprint_id)
        oid = str(outcome.id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                pid, "demo_toggled", {"id": oid, "sprint_id": sid, "demo_ready": demo_ready}
            )
        )
    return outcome


def set_demo_presenter(outcome: Any, *, presenter: str) -> Any:
    """Set the per-story demo presenter on a SprintTaskOutcome and broadcast (#1130).

    Free-text, capped at the model max (120). Idempotent (PUT-like). Best-effort
    board broadcast deferred to commit so co-viewers' review refetches; the model is
    unsynced, so the online refetch is the sole propagation.
    """
    from django.db import transaction

    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    presenter = (presenter or "")[:120]
    if outcome.presenter != presenter:
        outcome.presenter = presenter
        outcome.save(update_fields=["presenter"])
        pid = str(outcome.sprint.project_id)
        sid = str(outcome.sprint_id)
        oid = str(outcome.id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                pid, "demo_presenter_set", {"id": oid, "sprint_id": sid, "presenter": presenter}
            )
        )
    return outcome


def set_review_note(outcome: Any, *, note: str) -> Any:
    """Set the optional contributor review note on a SprintTaskOutcome (#1131).

    The note is "visible to reviewers" context on a criteria-incomplete / criteria-
    not-set story — always optional (Priya's no-required-data-entry constraint), so
    an empty string clears it. Capped at the model max (200). Idempotent; best-effort
    board broadcast on commit (unsynced model → online refetch propagates).
    """
    from django.db import transaction

    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    note = (note or "")[:200]
    if outcome.review_note != note:
        outcome.review_note = note
        outcome.save(update_fields=["review_note"])
        pid = str(outcome.sprint.project_id)
        sid = str(outcome.sprint_id)
        oid = str(outcome.id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                pid, "review_note_set", {"id": oid, "sprint_id": sid, "note": note}
            )
        )
    return outcome


class DemoReorderConflict(Exception):
    """Raised when the supplied demo-order list doesn't match the sprint's live
    demo-flagged set (a flag was toggled concurrently) — a 409, write nothing."""

    def __init__(self, ids: list[str]) -> None:
        super().__init__("Demo list changed — reload and retry.")
        self.ids = ids


def reorder_demo_list(sprint: Any, ordered_ids: list[str]) -> int:
    """Apply a manual drag reorder of the Sprint Review demo list (#1130, ADR-0110 shape).

    ``ordered_ids`` is the *complete* set of demo-flagged SprintTaskOutcome ids for this
    sprint, in the new walkthrough order. Writes dense ``demo_order`` 1..N. The model is
    NOT a VersionedModel (no ``server_version``), so optimistic locking is on
    set-completeness only: rows are ``select_for_update``-locked to serialise concurrent
    reorders, and if the supplied set differs from the live demo-flagged set (a flag was
    toggled concurrently) it raises :class:`DemoReorderConflict` (409) and writes nothing.
    Idempotent: re-applying the same order writes nothing. Returns the count of rows whose
    order changed. Broadcasts ``demo_reordered`` on commit (unsynced → online refetch).
    """
    from django.db import transaction

    from trueppm_api.apps.projects.models import SprintTaskOutcome
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    changed = 0
    with transaction.atomic():
        live = SprintTaskOutcome.objects.select_for_update().filter(sprint=sprint, demo_ready=True)
        by_id = {str(r.id): r for r in live}
        supplied = list(ordered_ids)

        # Completeness + membership: the client must hold exactly the current demo set.
        drift = sorted((set(supplied) - by_id.keys()) | (by_id.keys() - set(supplied)))
        if drift:
            raise DemoReorderConflict(drift)

        for new_order, oid in enumerate(supplied, start=1):
            row = by_id[oid]
            if row.demo_order != new_order:
                row.demo_order = new_order
                row.save(update_fields=["demo_order"])
                changed += 1

        if changed:
            pid = str(sprint.project_id)
            sid = str(sprint.pk)
            transaction.on_commit(
                lambda: broadcast_board_event(pid, "demo_reordered", {"id": sid, "sprint_id": sid})
            )
    return changed


class QueueReorderValidation(Exception):
    """Raised when a supplied queue-reorder id is unknown to the project or is not a
    priority-reorderable task (400) — write nothing. ``ids`` lists the offenders."""

    def __init__(self, ids: list[str]) -> None:
        self.ids = ids
        super().__init__(f"Not reorderable in the queue: {', '.join(ids)}")


class QueueReorderConflict(Exception):
    """Raised when a supplied task's ``server_version`` is stale (409) — write nothing.

    The board queue reorders one status group at a time, so — unlike the product
    backlog — there is no set-completeness check: the client may hold a partial view
    (filters, "My tasks"). Correctness rides on the per-row optimistic lock alone.
    """

    def __init__(self, ids: list[str]) -> None:
        self.ids = ids
        super().__init__(f"Stale queue snapshot for tasks: {', '.join(ids)}")


def reorder_queue_priority(project: Any, ordered: list[tuple[str, int]], actor: Any) -> int:
    """Persist a promote/demote of the board queue (issue 1610, ADR-0110 shape).

    ``ordered`` is one queue group — *Next up* (NOT_STARTED) or *In flight*
    (IN_PROGRESS / REVIEW) — as ``[(task_id, server_version), ...]`` in the new
    display order. Writes dense ``priority_rank = position * 10`` on each row so the
    queue's ``comparePriority`` sort reflects the drag; the ``* 10`` gap matches the
    phase-reorder idiom and keeps single-row nudges cheap.

    Why no set-completeness check (unlike ``reorder_backlog``): the queue is an IC
    pull surface that may be filtered ("My tasks"), so the client legitimately holds a
    subset of the group. Reordering a subset is a valid, intentional action, so
    correctness rides on the per-row optimistic lock alone — a stale ``server_version``
    raises :class:`QueueReorderConflict` (409) and writes nothing.

    Only NOT_STARTED / IN_PROGRESS / REVIEW tasks are reorderable here — BACKLOG rank is
    owned by ``product_backlog_reorder`` and COMPLETE / ON_HOLD carry no pull priority;
    any id outside that scope (or outside the project) raises
    :class:`QueueReorderValidation` (400). Writes only changed rows via ``save()`` so
    each bumps ``server_version`` and writes ``HistoricalTask`` (audit). Broadcasts
    ``queue_reordered`` on commit so other board clients refetch. Returns the count of
    rows whose rank changed; re-applying the same order is a no-op (returns 0).
    """
    from django.db.models import Exists, OuterRef

    from trueppm_api.apps.projects.models import Task, TaskStatus
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    reorderable = (TaskStatus.NOT_STARTED, TaskStatus.IN_PROGRESS, TaskStatus.REVIEW)

    # A summary (WBS parent) has a descendant whose wbs_path is prefixed by its own —
    # the same containment test the model uses to gather descendants. Summaries never
    # render as queue rows (``groupTasksForQueue`` drops them) and their priority_rank
    # doubles as the phase-column order (``PhaseReorderView``), so excluding them here
    # keeps a stray summary id from silently reshuffling phases.
    has_descendant = Task.objects.filter(
        project=project,
        is_deleted=False,
        wbs_path__descendant=OuterRef("wbs_path"),
    )

    changed = 0
    with transaction.atomic():
        # Lock the candidate rows first to serialise concurrent reorders.
        live = (
            Task.objects.select_for_update()
            .filter(project=project, is_deleted=False, status__in=reorderable)
            .annotate(_is_summary=Exists(has_descendant))
            .filter(_is_summary=False)
        )
        by_id = {str(t.pk): t for t in live}

        # Membership + status gate: every supplied id must be a live, reorderable task
        # of this project. An unknown or wrong-status id is a client error (400), never
        # a partial write.
        invalid = sorted(tid for tid, _ in ordered if tid not in by_id)
        if invalid:
            raise QueueReorderValidation(invalid)

        # Per-row optimistic lock — the only correctness gate (see docstring).
        stale = [tid for tid, sv in ordered if by_id[tid].server_version != sv]
        if stale:
            raise QueueReorderConflict(stale)

        for position, (tid, _) in enumerate(ordered, start=1):
            task = by_id[tid]
            new_rank = position * 10
            if task.priority_rank != new_rank:
                task.priority_rank = new_rank
                task.save(update_fields=["priority_rank", "server_version"])
                changed += 1

        if changed:
            pid = str(project.id)
            transaction.on_commit(lambda: broadcast_board_event(pid, "queue_reordered", {}))
    return changed


def flag_outcome_for_backlog(outcome: Any, *, actor: Any) -> Any:
    """Carry a not-shipped review story forward to the backlog in one tap (#1132).

    Creates a ``BACKLOG`` Task in the same project, carrying the story's title and
    points from the immutable close-snapshot. Idempotent: a second tap is a no-op —
    the created task is recorded on ``flagged_to_backlog_task`` and re-checked first,
    so two clicks never create two backlog items. Broadcasts ``task_created`` (and
    ``flagged_for_backlog`` so the review surface flips to a flagged state) on commit.
    Keeps the review otherwise read-only/retrospective: this is the only write that
    spawns new work, and it is a deliberate one-tap carry-forward signal.
    """
    from django.db import transaction

    from trueppm_api.apps.projects.models import SprintTaskOutcome, Task, TaskStatus
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    with transaction.atomic():
        # Idempotency guard under a row lock — re-read the outcome FK inside the
        # transaction so two concurrent taps cannot both pass the check and each
        # create a backlog task (TOCTOU). Mirrors reorder_demo_list's locking.
        locked = SprintTaskOutcome.objects.select_for_update().get(pk=outcome.pk)
        if locked.flagged_to_backlog_task_id is not None:
            existing = Task.objects.filter(
                pk=locked.flagged_to_backlog_task_id, is_deleted=False
            ).first()
            if existing is not None:
                return locked

        task = Task.objects.create(
            project_id=locked.sprint.project_id,
            name=locked.task_title,
            duration=1,
            status=TaskStatus.BACKLOG,
            sprint=None,
            story_points=locked.story_points,
        )
        locked.flagged_to_backlog_task = task
        locked.save(update_fields=["flagged_to_backlog_task"])

        pid = str(locked.sprint.project_id)
        sid = str(locked.sprint_id)
        oid = str(locked.id)
        cid = str(task.id)
        transaction.on_commit(lambda: broadcast_board_event(pid, "task_created", {"id": cid}))
        transaction.on_commit(
            lambda: broadcast_board_event(
                pid,
                "flagged_for_backlog",
                {"id": oid, "sprint_id": sid, "task_id": cid},
            )
        )
    return locked


def _history_is_flagged(history_row: Any) -> bool:
    """A history row is 'blocked' iff its blocked_reason is non-empty (#1125)."""
    return bool((getattr(history_row, "blocked_reason", "") or "").strip())


def _status_move_entry(
    row: Any, prev: Any, short_id: str, actor: Any, qualified_id: str = ""
) -> dict[str, Any]:
    """One ``task_changes`` row for a status transition between two history rows."""
    return {
        "task_id": str(row.id),
        "task_short_id": short_id,
        "task_qualified_id": qualified_id,
        "task_title": row.name,
        "kind": "status",
        "from": prev.status,
        "to": row.status,
        "actor_id": actor.pk if actor else None,
        "actor_username": getattr(actor, "username", None) if actor else None,
        "at": row.history_date.isoformat(),
    }


def _new_blocker_entry(
    row: Any, short_id: str, actor: Any, until: Any, qualified_id: str = ""
) -> dict[str, Any]:
    """One ``new_blockers`` row for a blocked_reason empty→non-empty transition.

    Carries blocker type and age but NEVER the free-text reason: the standup is a
    shared screen and the reason stays contributor-private (ADR-0124, #1125).
    """
    age_seconds: int | None = None
    if row.blocked_since is not None:
        age_seconds = max(0, int((until - row.blocked_since).total_seconds()))
    btype = (getattr(row, "blocker_type", "") or "").strip() or None
    return {
        "task_id": str(row.id),
        "task_short_id": short_id,
        "task_qualified_id": qualified_id,
        "task_title": row.name,
        "actor_username": getattr(actor, "username", None) if actor else None,
        "at": row.history_date.isoformat(),
        "blocker_type": btype,
        "blocked_age_seconds": age_seconds,
        # The split the standup renders: impediment = a triageable type is
        # recorded; paused = a bare flag with no type.
        "kind": "impediment" if btype else "paused",
    }


def _collect_history_deltas(
    task_ids: Sequence[Any],
    effective_since: Any,
    until: Any,
    bump: Callable[[Any, str], None],
    code: str = "",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Replay sprint task history into (status moves, new blockers).

    Rows are pulled oldest-first per task so each in-window row can be diffed
    against its true predecessor, which may pre-date the window — a row with no
    predecessor is the task's creation and is not a transition. Bounded by sprint
    size; one query (ADR-0121 §1).
    """
    from trueppm_api.apps.projects.models import (
        Task,
        TaskStatus,
        format_qualified_ref,
        format_short_id_display,
    )

    task_changes: list[dict[str, Any]] = []
    new_blockers: list[dict[str, Any]] = []
    if not task_ids:
        return task_changes, new_blockers

    rows = list(
        Task.history.filter(id__in=list(task_ids))
        .select_related("history_user")
        .order_by("id", "history_date")
    )
    prev_by_task: dict[Any, Any] = {}
    for r in rows:
        prev = prev_by_task.get(r.id)
        prev_by_task[r.id] = r
        if prev is None or r.history_date < effective_since:
            continue
        actor = r.history_user
        short_id = f"T-{r.short_id}" if r.short_id else ""
        # ``code`` is the sprint's project key: every task in the window is its.
        qualified_id = format_qualified_ref(code, format_short_id_display(r.short_id, "T"))

        # Status moves ("moved cards" — the issue's core signal). Tracked
        # independently of the blocker flag so a task can both move and be
        # flagged in the same window.
        if r.status != prev.status:
            task_changes.append(_status_move_entry(r, prev, short_id, actor, qualified_id))
            bump(actor, "moved")
            if r.status == TaskStatus.COMPLETE:
                bump(actor, "completed")

        # ADR-0124 (#1125): a "new blocker" is the blocked_reason empty→non-empty
        # transition — the intentional human flag — NOT a move into the deprecated
        # ON_HOLD status (which conflated blocked / deprioritized / parked).
        if _history_is_flagged(r) and not _history_is_flagged(prev):
            new_blockers.append(_new_blocker_entry(r, short_id, actor, until, qualified_id))
            bump(actor, "blocked")

    return task_changes, new_blockers


def _scope_added_entry(sc: Any, *, velocity_readable: bool, code: str = "") -> dict[str, Any]:
    """One ``scope_added`` row for a mid-sprint ``SprintScopeChange``.

    ADR-0104 points gate: a below-audience reader sees the row (and its epic), but
    never the point cost.
    """
    from trueppm_api.apps.projects.models import format_qualified_ref, format_short_id_display

    task = sc.task
    epic = task.parent_epic if task is not None else None
    return {
        "task_id": str(sc.task_id) if sc.task_id else None,
        "task_short_id": f"T-{task.short_id}" if task and task.short_id else "",
        "task_qualified_id": (
            format_qualified_ref(code, format_short_id_display(task.short_id, "T"))
            if task is not None
            else ""
        ),
        "task_title": task.name if task else "",
        "added_by_username": getattr(sc.added_by, "username", None) if sc.added_by else None,
        "at": sc.added_at.isoformat(),
        "status": sc.status,
        "story_points": (task.story_points if task is not None else None)
        if velocity_readable
        else None,
        "epic": ({"id": str(epic.pk), "name": epic.name} if epic is not None else None),
    }


def _collect_scope_added(
    sprint: Any,
    effective_since: Any,
    *,
    velocity_readable: bool,
    bump: Callable[[Any, str], None],
) -> list[dict[str, Any]]:
    """Scope injected since the window opened (ADR-0102 ``SprintScopeChange``).

    Each item carries its point cost (velocity-gated per ADR-0104: a below-audience
    reader sees the row and its epic, but never the point cost) and epic grouping
    label, so the standup reads "what landed mid-sprint and what it costs us" (#1127).
    """
    from trueppm_api.apps.projects.models import SprintScopeChange

    scope_added: list[dict[str, Any]] = []
    for sc in (
        # Slip rows (ADR-1485 D1) move dates, they add no scope.
        SprintScopeChange.objects.filter(
            sprint_id=sprint.pk, added_at__gte=effective_since, kind="injection"
        )
        .select_related("task", "added_by", "task__parent_epic")
        .order_by("added_at")
    ):
        scope_added.append(
            _scope_added_entry(sc, velocity_readable=velocity_readable, code=sprint.project.code)
        )
        bump(sc.added_by, "added")
    return scope_added


def _burndown_delta(sprint: Any) -> dict[str, Any] | None:
    """Burndown swing between the two most recent daily snapshots (ADR-0121 §1).

    ``None`` until a sprint has at least two snapshots — a single point is not a
    swing, and reporting a delta against nothing would read as "no change".
    """
    from trueppm_api.apps.projects.models import SprintBurnSnapshot

    snaps = list(
        SprintBurnSnapshot.objects.filter(sprint_id=sprint.pk).order_by("-snapshot_date")[:2]
    )
    if len(snaps) != 2:
        return None
    current, prior = snaps[0], snaps[1]
    return {
        "prior_date": prior.snapshot_date.isoformat(),
        "prior_remaining": prior.remaining_points,
        "current_date": current.snapshot_date.isoformat(),
        "current_remaining": current.remaining_points,
        "remaining_delta": current.remaining_points - prior.remaining_points,
        "completed_delta": current.completed_points - prior.completed_points,
    }


def _sprint_load(sprint: Any, *, velocity_readable: bool) -> dict[str, Any]:
    """Committed snapshot vs current committed load (#1127).

    ``pct_loaded`` is measured against capacity when the team set one (the
    meaningful "how full are we" read), else against the activation commitment.
    Every point figure is nulled for a reader who cannot see the velocity signal.
    """
    if not velocity_readable:
        return {
            "committed_points": None,
            "current_points": None,
            "delta_points": None,
            "pct_loaded": None,
        }

    committed_points = sprint.committed_points
    current_points = current_committed_points(sprint.pk)
    load_basis = sprint.capacity_points or committed_points
    return {
        "committed_points": committed_points,
        "current_points": current_points,
        "delta_points": (
            current_points - committed_points if committed_points is not None else None
        ),
        "pct_loaded": round(current_points / load_basis, 4) if load_basis else None,
    }


def _actor_sort_key(actor: dict[str, Any]) -> tuple[bool, str]:
    """Sort key for the standup's per-actor rows: by username, case-insensitive.

    Actors with no username (a deleted or system actor) sort last. A boolean first
    element does that; it replaces a sentinel string of the highest code point,
    which SonarCloud's Python parser rejects, leaving the whole file unanalyzed.
    """
    username = actor["actor_username"]
    return (not username, (username or "").lower())


def sprint_daily_delta(sprint: Any, since: Any, request: Any) -> dict[str, Any]:
    """Team standup "what changed since yesterday" read for a sprint (ADR-0121, #925).

    Computed entirely from existing data — NO model: status moves + new blockers
    from ``HistoricalTask``, scope injections from ``SprintScopeChange``, the
    burndown swing from ``SprintBurnSnapshot``, and a per-actor count rollup.
    Status-level only — never time entries, durations, or edit counts (Morgan's
    surveillance hard-NO holds by construction). Pull-only; no side effects.

    New blockers (ADR-0124, #1125): a "new blocker" is the ``blocked_reason``
    empty→non-empty transition — the intentional human flag — NOT a move into the
    deprecated ``ON_HOLD`` status (which conflated blocked / parked / deprioritized).
    Each entry is split ``impediment`` (a structured ``blocker_type`` is set) vs
    ``paused`` (flagged with no type) and carries type + age, NEVER the free-text
    reason (the standup is a shared screen — the reason stays contributor-private).
    A ``blocker_summary`` count of each is included for the panel headline.

    ``since`` is floored at ``sprint.activated_at`` so the window never reaches
    before the sprint started (and stays inside the 90-day history retention).

    Privacy (#1126, ADR-0119): the per-actor breakdown is a team-internal read.
    A **Viewer**-role member receives ``per_actor: []`` and only the
    ``actor_aggregate`` team totals — never a per-person breakdown that could be
    read as a leaderboard. Member-and-above get the full ``per_actor`` list AND the
    aggregate. Zero-activity actors are suppressed server-side so they never leave
    the server.

    Points gate (#1127, ADR-0104): ``story_points`` on injected scope and the
    ``sprint_load`` point figures are suppressed (null) for a requester who cannot
    read the velocity signal — exactly as ``sprint_outcome_payload`` does. Epic
    labels and all counts remain visible regardless of the velocity gate.
    """
    from django.utils import timezone

    from trueppm_api.apps.access.models import Role
    from trueppm_api.apps.access.permissions import _membership_role
    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.projects.signal_privacy_services import can_read_signal

    velocity_readable = can_read_signal(request, sprint.project_id, "velocity")

    until = timezone.now()
    floor = sprint.activated_at
    effective_since = max(since, floor) if floor is not None else since

    task_ids = list(
        Task.objects.filter(sprint_id=sprint.pk, is_deleted=False).values_list("pk", flat=True)
    )

    # Per-actor count rollup, keyed by actor id (None = system/unknown).
    actors: dict[Any, dict[str, Any]] = {}

    def _bump(user: Any, field: str) -> None:
        key = user.pk if user is not None else None
        row = actors.setdefault(
            key,
            {
                "actor_id": key,
                "actor_username": getattr(user, "username", None) if user else None,
                "moved": 0,
                "completed": 0,
                "added": 0,
                "blocked": 0,
            },
        )
        row[field] += 1

    task_changes, new_blockers = _collect_history_deltas(
        task_ids, effective_since, until, _bump, code=sprint.project.code
    )
    scope_added = _collect_scope_added(
        sprint, effective_since, velocity_readable=velocity_readable, bump=_bump
    )

    # Suppress zero-activity actors (#1126): a row with no moves/dones/adds/blocks is
    # noise on the standup and never leaves the server.
    active_actors = [
        a for a in actors.values() if (a["moved"] or a["completed"] or a["added"] or a["blocked"])
    ]

    # Team aggregate — the anti-scoreboard fallback for Viewers and the headline
    # total for Member+. Summed across the active actors (zero rows contribute zero).
    actor_aggregate = {
        "moved": sum(a["moved"] for a in active_actors),
        "completed": sum(a["completed"] for a in active_actors),
        "added": sum(a["added"] for a in active_actors),
        "blocked": sum(a["blocked"] for a in active_actors),
    }

    # Per-actor scoping (#1126, ADR-0119): a Viewer-role member gets the aggregate
    # only — no per-person breakdown that reads as a leaderboard. Member+ get both.
    role = _membership_role(request, sprint.project_id)
    viewer_only = role is not None and role < Role.MEMBER
    per_actor = [] if viewer_only else sorted(active_actors, key=_actor_sort_key)

    # ADR-0124 (#1125): the standup splits the blocker count into impediments
    # (a structured type is recorded — the SM can triage) vs paused (a bare flag).
    blocker_summary = {
        "impediment": sum(1 for b in new_blockers if b["kind"] == "impediment"),
        "paused": sum(1 for b in new_blockers if b["kind"] == "paused"),
    }

    return {
        "sprint_id": str(sprint.pk),
        "since": effective_since.isoformat(),
        "until": until.isoformat(),
        "task_changes": task_changes,
        "scope_added": scope_added,
        "new_blockers": new_blockers,
        "blocker_summary": blocker_summary,
        "burndown_delta": _burndown_delta(sprint),
        "per_actor": per_actor,
        "actor_aggregate": actor_aggregate,
        "sprint_load": _sprint_load(sprint, velocity_readable=velocity_readable),
    }


def snapshot_completed_metrics(sprint: Any) -> None:
    """Compute and store completed_points / completed_task_count from current task state.

    Called inside the close transaction before ``apply_carry_over``. Velocity
    is the count of tasks that completed within the sprint window; subsequent
    carry-over reassignment never inflates these values.
    """
    from trueppm_api.apps.projects.models import SprintGoalOutcome, Task, TaskStatus, TaskType

    # Epics are left out for the reason committed_sprint_tasks() leaves them out
    # (#1781): an epic's points are its stories' points, so a completed epic in the
    # sprint would count the same work twice and push velocity past the commitment.
    completed_qs = Task.objects.filter(
        sprint_id=sprint.pk, status=TaskStatus.COMPLETE, is_deleted=False
    ).exclude(type=TaskType.EPIC)
    completed_points = sum(
        p for p in completed_qs.values_list("story_points", flat=True) if p is not None
    )
    completed_count = completed_qs.count()
    sprint.completed_points = completed_points
    sprint.completed_task_count = completed_count

    # #983: default the goal verdict from the points completion ratio. SCHEDULER+
    # can override it afterward (the team's call beats the derived default), so
    # this only sets the starting value at close. Null when there's no points
    # commitment baseline to judge against.
    committed = sprint.committed_points or 0
    if committed > 0:
        ratio = completed_points / committed
        if ratio >= 0.8:
            sprint.goal_outcome = SprintGoalOutcome.MET
        elif ratio >= 0.5:
            sprint.goal_outcome = SprintGoalOutcome.PARTIAL
        else:
            sprint.goal_outcome = SprintGoalOutcome.MISSED
    else:
        sprint.goal_outcome = None


def snapshot_committed_metrics(sprint: Any) -> None:
    """Compute and store committed_points / committed_task_count on activation.

    Called inside the activate transaction. Snapshots the current sprint
    backlog as the commitment baseline; subsequent scope changes are tracked
    via ``SprintBurnSnapshot.scope_change_*``.
    """
    from django.db.models import Count, Sum
    from django.db.models.functions import Coalesce

    from trueppm_api.apps.projects.models import committed_sprint_tasks

    # ADR-0102 §2: exclude pending injections from the activation snapshot for
    # symmetry with the recompute-on-accept path (at activation there are no
    # pending tasks, but the filter keeps the helper correct under reuse).
    # ONE aggregate for both figures: the points and the task count must describe
    # the same row set, so a real count of 0 can never sit beside real points
    # (#4963). Two separate queries (sum in Python, then .count()) could read
    # different snapshots of a backlog being edited concurrently.
    agg = committed_sprint_tasks(sprint.pk).aggregate(
        points=Coalesce(Sum("story_points"), 0), count=Count("pk")
    )
    committed_points = agg["points"]
    committed_count = agg["count"]
    sprint.committed_points = committed_points
    sprint.committed_task_count = committed_count


def all_active_sprint_ids(project_id: str | uuid.UUID) -> Iterable[Any]:
    """Yield sprint IDs currently in ACTIVE state for a project."""
    from trueppm_api.apps.projects.models import Sprint, SprintState

    return Sprint.objects.filter(
        project_id=project_id, state=SprintState.ACTIVE, is_deleted=False
    ).values_list("pk", flat=True)


# ---------------------------------------------------------------------------
# Sprint scope-injection approve-gate (ADR-0102, #881)
# ---------------------------------------------------------------------------


class ScopeAcceptForbidden(Exception):
    """Raised when an actor without the team-owned accept gate attempts a
    scope-change accept/reject (ADR-0102 §3, VoC 🔴 #1 — the Enterprise back-door).

    Carries the stable ``code`` ``scope_accept_forbidden`` so the viewset emits a
    structured 403 the frontend maps without scraping the message. Raised
    *regardless of role ordinal* when the actor is not a real ProjectMembership
    holder at role>=ADMIN on the task's project — so a high-ordinal Enterprise
    custom role (ADR-0072) that is not a project member cannot force-accept.
    """

    code = "scope_accept_forbidden"
    detail = "Sprint scope acceptance is team-owned."


@dataclass(frozen=True)
class ScopeAuthority:
    """Proof that one actor passed the scope gate for one project, and in what capacity.

    Returned by :func:`assert_scope_gate_for_project`. ``decided_via`` is a
    ``ScopeDecisionAuthority`` value, stored on the row the actor decides. The actor and
    project travel with it so a bulk caller can hand it to the per-row services without
    being able to waive the gate for someone else or for another project.
    """

    project_id: str
    actor_id: str
    decided_via: str

    def covers(self, project_id: Any, by: Any) -> bool:
        """Whether this proof answers the gate for ``by`` on ``project_id``."""
        return self.project_id == str(project_id) and self.actor_id == str(getattr(by, "pk", None))


def assert_scope_gate_for_project(project_id: Any, by: Any) -> ScopeAuthority:
    """Enforce the team-owned scope accept/reject gate (ADR-0102 §3, ADR-0123 §3) for a project.

    The actor passes if they are an authenticated user who **either** holds a real,
    non-soft-deleted ``ProjectMembership`` at role>=ADMIN on the project, **or**
    holds the Scrum Master or Product Owner facet on the project's default team
    (ADR-0078). #1140 widened the gate off ADMIN-only so the Product Owner — the
    person who actually owns sprint scope — can accept injections from the board
    without being a project Admin; the Scrum Master, who facilitates the ceremony,
    likewise qualifies.

    Both axes resolve to a **real, explicitly-assigned, live membership row** (a
    non-soft-deleted ``ProjectMembership`` for the role ordinal; a default-team
    ``TeamMembership`` with the facet flag, itself floored on a live
    ``ProjectMembership``, for the facet — #3386). This preserves the ADR-0102 §3
    back-door close: an org-level/PMO principal arrives with neither a project
    membership nor a team facet and is rejected here regardless of any role ordinal
    they hold elsewhere — no Enterprise policy resolver can synthesize either row.

    The facet floor is what makes this gate stand alone as the docstring on
    :class:`~trueppm_api.apps.access.permissions.IsProjectScopeManager` promises —
    "even if a view forgets this class". Without it the facet arm fires exactly when
    the role arm found nothing, so a revoked member's residual mirrored team row
    (the ADR-0078 §F mirror is create-only) would pass here, and only the caller's
    member-scoped queryset would stop them.

    Returns the :class:`ScopeAuthority` the actor passed with. The facet is read first
    and wins: an Admin who is also the Scrum Master or Product Owner decides as the
    team, and only an Admin with neither facet is an ``admin_override``. The order
    never changes who passes.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.projects.models import ScopeDecisionAuthority
    from trueppm_api.apps.teams.services import user_facets

    if by is None or not getattr(by, "is_authenticated", False):
        raise ScopeAcceptForbidden
    facets = user_facets(by, project_id)
    if facets["is_scrum_master"] or facets["is_product_owner"]:
        return ScopeAuthority(str(project_id), str(by.pk), ScopeDecisionAuthority.TEAM)
    role = (
        ProjectMembership.objects.filter(
            project_id=project_id, project__is_deleted=False, user=by, is_deleted=False
        )
        .values_list("role", flat=True)
        .first()
    )
    if role is not None and role >= Role.ADMIN:
        return ScopeAuthority(str(project_id), str(by.pk), ScopeDecisionAuthority.ADMIN_OVERRIDE)
    raise ScopeAcceptForbidden


def accept_authority_project_ids(user: Any) -> set[Any]:
    """The projects on which ``user`` holds the scope accept authority (ADR-1485 D8).

    The set-shaped counterpart of :func:`assert_scope_gate_for_project`, and it must
    answer the same question for every project: a live ``ProjectMembership`` at
    role>=ADMIN on a live project, **or** the Scrum Master / Product Owner facet on
    the project's live default team, floored on a live ``ProjectMembership``
    (``live_project_membership_exists``, #3386) so a revoked member's residual team
    row confers nothing. ``test_my_commitment_requests`` pins the two together.

    Two queries, independent of how many projects the user belongs to.
    """
    from django.db.models import Q

    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.teams.models import TeamMembership
    from trueppm_api.apps.teams.services import live_project_membership_exists

    if user is None or not getattr(user, "is_authenticated", False):
        return set()
    admin = ProjectMembership.objects.filter(
        user=user, is_deleted=False, project__is_deleted=False, role__gte=Role.ADMIN
    ).values_list("project_id", flat=True)
    facet = (
        TeamMembership.objects.filter(
            Q(is_scrum_master=True) | Q(is_product_owner=True),
            user=user,
            is_deleted=False,
            team__is_default=True,
            team__is_deleted=False,
            team__project__is_deleted=False,
        )
        .filter(live_project_membership_exists())
        .values_list("team__project_id", flat=True)
    )
    return set(admin) | set(facet)


def _assert_scope_gate(
    scope_change: Any, by: Any, *, authority: ScopeAuthority | None = None
) -> ScopeAuthority:
    """Enforce the team-owned accept/reject gate (ADR-0102 §3) for a scope change.

    ``authority`` lets a bulk caller that has ALREADY run
    :func:`assert_scope_gate_for_project` for this actor and project skip the repeat
    (it costs two queries per row, #3412). It is honored only when it covers this
    actor and this row's own project, so a caller cannot waive the gate for a row in a
    different project; otherwise the full check runs.
    """
    project_id = scope_change.task.project_id
    if authority is not None and authority.covers(project_id, by):
        return authority
    return assert_scope_gate_for_project(project_id, by)


def record_sprint_scope_change(
    task: Any,
    sprint: Any,
    by: Any,
    goal_impact: bool = False,
    *,
    item_name: str | None = None,
    flag_pending: bool = True,
) -> Any:
    """Record a mid-sprint scope injection (ADR-0101 §5 / ADR-0102 §4).

    The single write path for scope injection: a row is recorded whenever a task
    is linked to an ACTIVE sprint after activation — subtask spawn, direct
    assignment, drawer, or API.

    ``flag_pending`` controls the pending-acceptance gate (ADR-0102 §1):

    - **Direct link** (``flag_pending=True``, default): ``task`` IS the injected
      item now linked to ``sprint``. Sets ``status=PENDING`` on the audit row AND
      ``task.sprint_pending=True`` atomically (one transaction) so the two never
      disagree and the task is excluded from commitment/burndown until accepted.
    - **Subtask spawn** (``flag_pending=False``): the audit row is recorded
      against the already-committed parent ``task`` (display continuity for the
      drawer chip) but the parent is NOT flagged pending — flagging the parent
      would wrongly drop the whole parent from the burndown. ``item_name`` carries
      the spawned subtask's name.

    Fires the ``sprint_scope_changed`` notify-only signal. Pre-activation links
    never call this (they are baseline commitment). Returns the SprintScopeChange.
    """
    from trueppm_api.apps.projects.models import ScopeChangeStatus, SprintScopeChange
    from trueppm_api.apps.projects.signals import sprint_scope_changed

    with transaction.atomic():
        scope_change = SprintScopeChange.objects.create(
            task=task,
            sprint=sprint,
            subtask_name=item_name if item_name is not None else task.name,
            added_by=by if (by is not None and getattr(by, "is_authenticated", False)) else None,
            goal_impact=goal_impact,
            status=ScopeChangeStatus.PENDING,
        )
        if flag_pending:
            # Flag the task pending via .save() so VersionedModel bumps
            # server_version (mobile sync sees the new pending state) — never a
            # bulk .update().
            task.sprint_pending = True
            task.save(update_fields=["sprint_pending"])
        _on_commit_scope_webhook(scope_change, "sprint.scope_change_requested")
        _notify_scope_change_requested(scope_change)

    # sprint_scope_changed is the OSS extension point Enterprise connects
    # against. A raising receiver must not propagate out of and break this OSS
    # scope-change write path.
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    dispatch_extension_signal(
        sprint_scope_changed,
        sender=SprintScopeChange,
        scope_change=scope_change,
        task=task,
    )
    return scope_change


def maybe_record_scope_injection(task: Any, old_sprint_id: Any, by: Any) -> Any | None:
    """Record a PENDING scope injection if ``task`` was just linked to an ACTIVE sprint.

    The single shared detector for the generalized scope-injection write path
    (ADR-0102 §4), called by BOTH the REST ``TaskViewSet.perform_update`` and the
    mobile ``sync`` upload after they save through ``TaskSerializer`` — keeping the
    detection in one place so the two surfaces cannot drift (a divergence here was
    how the sync path originally bypassed the gate). A task whose sprint link
    changed to an ACTIVE sprint enters pending-acceptance; subtasks, unchanged
    links, already-pending tasks, and PLANNED/COMPLETED targets are skipped.

    Epics are skipped too (#1781). ``committed_sprint_tasks`` leaves an epic out of
    the commitment (its points are its stories' points), so accepting one changes no
    committed figure, and the ADR-0102 gate would ask a lead to approve a zero-point
    change. ADR-0102 gates *commitment* changes; an epic never is one.

    Args:
        task: the just-saved Task (its ``sprint_id`` is the new value).
        old_sprint_id: the task's ``sprint_id`` before the save (str or None).
        by: the acting user (recorded as the injection's ``added_by``).

    Returns the created SprintScopeChange, or ``None`` if no injection applied.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState, TaskType

    new_sprint_id = str(task.sprint_id) if task.sprint_id else None
    if (
        new_sprint_id is None
        or new_sprint_id == (str(old_sprint_id) if old_sprint_id else None)
        or task.is_subtask
        or task.sprint_pending
        or task.type == TaskType.EPIC
    ):
        return None
    # Prefer the relation the caller already has in hand. Every route into here
    # has resolved it: DRF's `PrimaryKeyRelatedField.to_internal_value` caches
    # the Sprint on the instance during `save()`, and `_lock_bulk_targets`
    # `select_related("sprint")` on top of that. Without this, a batch moving
    # N tasks into ONE sprint re-fetches that same row N times — 500 identical
    # point lookups at `TASK_BULK_MAX_OPERATIONS`. Falling back to the query
    # keeps every caller at no worse than its previous cost.
    target_sprint = task.sprint
    if target_sprint is None or str(target_sprint.pk) != new_sprint_id:
        target_sprint = Sprint.objects.filter(pk=new_sprint_id).first()
    if target_sprint is None or target_sprint.state != SprintState.ACTIVE:
        return None
    return record_sprint_scope_change(task=task, sprint=target_sprint, by=by)


def scope_removal_notification_group_key(scope_change_id: Any) -> str:
    """``Notification.group_key`` of a REMOVAL row's notice, so an undo can find it (#5282)."""
    return f"scope-removal:{scope_change_id}"


def record_sprint_scope_removal(task: Any, sprint: Any, by: Any) -> Any:
    """Record that a committed task left an ACTIVE sprint (#5282).

    The removal counterpart of :func:`record_sprint_scope_change`: a ``REMOVAL``
    row created ``RECORDED`` (notify-only — nothing to accept or reject, so it never
    enters the ADR-0102 gate and never counts as pending). ``points`` snapshots the
    task's ``story_points`` for display; ``current_points`` is unaffected because it
    is computed from live membership.

    The ``sprint.scope_changed`` delivery rows and the lead notice are written in the
    caller's transaction, so a refused or rolled-back write leaves neither behind.
    Callers have already decided the task was committed (``sprint_pending=False``)
    and that ``sprint`` is ACTIVE; :func:`maybe_record_scope_removal` and
    :func:`record_scope_removals_for_delete` are the two detectors that do so.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )
    from trueppm_api.apps.projects.signals import sprint_scope_changed
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    actor = by if (by is not None and getattr(by, "is_authenticated", False)) else None
    with transaction.atomic():
        row = SprintScopeChange.objects.create(
            task=task,
            sprint=sprint,
            subtask_name=task.name,
            added_by=actor,
            kind=ScopeChangeKind.REMOVAL,
            status=ScopeChangeStatus.RECORDED,
            points=task.story_points,
        )
        _on_commit_scope_webhook(row, "sprint.scope_changed")
        _notify_scope_removal(row)
        _on_commit_scope_broadcast(row)
    dispatch_extension_signal(
        sprint_scope_changed, sender=SprintScopeChange, scope_change=row, task=task
    )
    return row


def _notify_scope_removal(row: Any) -> None:
    """Tell the sprint leads a committed task left the sprint (#5282).

    Same event type, recipients and wording as the ADR-0412 sprint-membership notice,
    so a removal reads the same whichever surface made it. Keyed on the row through
    ``group_key`` so :func:`undo_sprint_scope_removals` can mark it read. Best-effort:
    a notice is not worth refusing the delete that caused it, and the savepoint keeps
    a failure from poisoning the caller's transaction.
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import upsert_grouped_event_notification

    try:
        project_id = row.task.project_id
        recipients = _sprint_lead_recipient_ids(project_id, row.added_by_id)
        if not recipients:
            return
        actor_name = (row.added_by.username if row.added_by_id else "") or "Someone"
        points = f" ({row.points} pts)" if row.points is not None else ""
        with transaction.atomic():
            upsert_grouped_event_notification(
                event_type=NotificationEventType.SPRINT_MEMBERSHIP_CHANGED,
                recipient_ids=recipients,
                project_id=project_id,
                group_key=scope_removal_notification_group_key(row.pk),
                subject="Sprint scope changed",
                body=(
                    f'{actor_name} removed "{row.item_name}"{points} from sprint {row.sprint.name}.'
                ),
                task_id=row.task_id,
            )
    except Exception:
        logger.warning("scope removal notice failed for %s", row.pk, exc_info=True)


def _revert_pending_injections(task: Any, sprint: Any) -> list[Any]:
    """Close the task's PENDING injections into ``sprint`` as REVERTED (#5282).

    An injection nobody decided before its task was deleted or unassigned no longer
    applies: it leaves the accept/reject list, and no REMOVAL row or notice is
    written, because the task never entered the commitment. Each closure is announced
    like any other row leaving PENDING (``sprint.scope_changed``, ``closed_by=system``).
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
        Task,
    )

    # Task before row, the order :func:`_lock_scope_decision` takes them in after its
    # sprint: a delete that held the row first would deadlock with an accept of the same
    # injection. An update has already written the task, so for it this waits for nothing.
    # The sprint is only read, for the payload, and never locked here: a decision holds it
    # while it waits for this task.
    list(Task.objects.select_for_update().filter(pk=task.pk).values("pk"))
    rows = list(
        SprintScopeChange.objects.select_for_update(of=("self",))
        .select_related("sprint", "task")
        .filter(
            task_id=task.pk,
            sprint_id=sprint.pk,
            kind=ScopeChangeKind.INJECTION,
            status=ScopeChangeStatus.PENDING,
        )
    )
    for row in rows:
        row.status = ScopeChangeStatus.REVERTED
        row.save(update_fields=["status"])
        _signal_slip_decided(row, task)
        _on_commit_scope_broadcast(row)
    return rows


def restamp_for_sync_delta(model: Any, ids: Any) -> None:
    """Re-serve rows whose read-time rollup lost an input that no longer points at them.

    A milestone's sync ``percent_complete`` rolls up the sprints that target it, and
    the delta pull finds those milestones through the changed rows' *current* links
    (``ProjectSyncView._rollup_task_rows``, #5400). A task that left a sprint and a
    sprint retargeted away from a milestone no longer link to the row whose rollup
    moved, so the writer, the one place that still knows the old link, restamps it.
    ``server_version`` is left alone (see ``stamp_rows_with_sync_seq``). Each row is
    stamped at most once per transaction, so a bulk write calls this per task.
    """
    from trueppm_api.apps.sync.sequence import restamp_rows

    restamp_rows(model, [pk for pk in ids if pk is not None])


def maybe_record_scope_removal(task: Any, old_sprint_id: Any, by: Any) -> bool:
    """Record a task leaving an ACTIVE sprint on an update (#5282).

    The removal twin of :func:`maybe_record_scope_injection`, called at the same
    write sites (REST update, bulk, sync upload) and **before** it: the injection
    detector may set ``sprint_pending`` for the new sprint, and this one reads it as
    the task's state in the sprint it left.

    - A committed task (``sprint_pending=False``) leaving an ACTIVE sprint — cleared
      or moved to another sprint — writes a ``REMOVAL`` row and notifies the leads.
    - A pending task's undecided injection is closed ``REVERTED`` instead, with no
      REMOVAL row and no notice, and the task stops being pending: it is no longer
      in the sprint whose acceptance it was waiting for.
    - Subtasks, unchanged links, and PLANNED/COMPLETED/CANCELLED sprints record nothing.
    - A committed epic records nothing either (#1781): it was never part of the
      commitment (see :func:`maybe_record_scope_injection`), so it removes nothing.
      A pending epic, injected before epics stopped entering the gate, still has its
      injection reverted.

    Returns True when the task left an ACTIVE sprint (either branch ran), so the
    REST path can drop the leave half of its ADR-0412 membership notice instead of
    sending it twice.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState, TaskType

    old_id = str(old_sprint_id) if old_sprint_id else None
    new_id = str(task.sprint_id) if task.sprint_id else None
    if old_id is None or old_id == new_id:
        return False
    # The sprint the task left (any state) now rolls up without it, and so does the
    # milestone it targets; the delta pull reaches that milestone through a restamped
    # sprint, since the task no longer names it (#5400).
    restamp_for_sync_delta(Sprint, [old_id])
    if task.is_subtask:
        return False
    if task.type == TaskType.EPIC and not task.sprint_pending:
        return False
    sprint = Sprint.objects.filter(pk=old_id, state=SprintState.ACTIVE).first()
    if sprint is None:
        return False
    if task.sprint_pending:
        with transaction.atomic():
            _revert_pending_injections(task, sprint)
            task.sprint_pending = False
            task.save(update_fields=["sprint_pending"])
        return True
    record_sprint_scope_removal(task, sprint, by)
    return True


def record_scope_removals_for_delete(task: Any, by: Any) -> list[dict[str, Any]]:
    """Record what deleting ``task`` (and its WBS subtree) takes out of ACTIVE sprints.

    Call BEFORE the soft delete, inside its transaction: the subtree is read live.
    Every committed task in an ACTIVE sprint gets a ``REMOVAL`` row and a lead notice;
    a pending one has its injection closed ``REVERTED`` silently. ``sprint_pending``
    is left as it is on a deleted task, so an undo that restores the task puts it
    back pending (see :func:`undo_sprint_scope_removals`).

    Returns the delete's ``sprint_impact``: one entry per row written or reverted,
    ``{scope_change_id, kind, sprint, sprint_name, task, points, points_before,
    points_after}``,
    where the two ``points_*`` are the sprint's ``current_points`` before and after
    this delete. The delete receipt carries it, and its Undo hands the
    ``scope_change_id`` values back to :func:`undo_sprint_scope_removals`.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        SprintState,
        Task,
        TaskType,
    )

    match = Q(pk=task.pk)
    if task.wbs_path:
        match |= Q(wbs_path__descendant=str(task.wbs_path))
    # A committed epic is not in the commitment (``committed_sprint_tasks``, #1781),
    # so deleting it removes no points and writes no REMOVAL row; a pending one
    # (injected before epics stopped entering the gate) still gets reverted.
    affected = list(
        Task.objects.filter(match)
        .filter(
            project_id=task.project_id,
            is_deleted=False,
            is_subtask=False,
            sprint__state=SprintState.ACTIVE,
        )
        .exclude(type=TaskType.EPIC, sprint_pending=False)
        .select_related("sprint")
        .order_by("wbs_path")
    )
    if not affected:
        return []
    by_sprint: dict[Any, list[Any]] = {}
    for t in affected:
        by_sprint.setdefault(t.sprint_id, []).append(t)

    impact: list[dict[str, Any]] = []
    for tasks in by_sprint.values():
        sprint = tasks[0].sprint
        before = current_committed_points(sprint.pk)
        # Same row set ``current_committed_points`` sums: committed and non-epic (a
        # committed epic was excluded from ``affected`` above), so ``after`` cannot
        # drop below what the sprint really loses (#1781).
        removed = sum(t.story_points or 0 for t in tasks if not t.sprint_pending)
        after = before - removed
        for t in tasks:
            if t.sprint_pending:
                rows = _revert_pending_injections(t, sprint)
            else:
                rows = [record_sprint_scope_removal(t, sprint, by)]
            for row in rows:
                impact.append(
                    {
                        "scope_change_id": str(row.pk),
                        "kind": (
                            ScopeChangeKind.REMOVAL
                            if row.kind == ScopeChangeKind.REMOVAL
                            else ScopeChangeKind.INJECTION
                        ).value,
                        "sprint": str(sprint.pk),
                        "sprint_name": sprint.name,
                        "task": str(t.pk),
                        "points": t.story_points,
                        "points_before": before,
                        "points_after": after,
                    }
                )
    return impact


def undo_sprint_scope_removals(scope_change_ids: Any) -> int:
    """Reverse what a delete did to sprint scope, for its Undo (#5282).

    Takes the ``scope_change_id`` values of the delete's ``sprint_impact``. Call it in
    the same transaction that restores the task:

    - a ``REMOVAL`` still ``RECORDED`` becomes ``REVERTED``, rather than leaving a
      remove/re-add pair. Its notice is marked read if unread (which also drops it
      from the digest); one already opened gets a "Reverted · " subject, so it reads
      as reverted when viewed again. No second notice is sent.
    - an ``INJECTION`` the delete closed ``REVERTED`` goes back to ``PENDING``; the
      task kept ``sprint_pending=True`` through the delete, so the two agree again.

    Anything else (an id the delete did not produce, a row already reverted or
    decided) is left alone, so a repeated undo is a no-op. Returns the number of rows
    changed. The delete's ``undo_token`` (``task_delete.UndoToken``) carries the ids.
    """
    from django.db.models import Value
    from django.db.models.functions import Concat

    from trueppm_api.apps.notifications.models import Notification, NotificationEventType
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )
    from trueppm_api.apps.projects.signals import sprint_scope_changed
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    changed: list[Any] = []
    with transaction.atomic():
        # Only the rows are locked: the caller restored the tasks in this transaction, so
        # it already holds them, and the sprint is only read.
        rows = (
            SprintScopeChange.objects.select_for_update(of=("self",))
            .select_related("sprint", "task")
            .filter(pk__in=list(scope_change_ids))
        )
        for row in rows:
            if row.kind == ScopeChangeKind.REMOVAL and row.status == ScopeChangeStatus.RECORDED:
                row.status = ScopeChangeStatus.REVERTED
                row.save(update_fields=["status"])
                notices = Notification.objects.filter(
                    event_type=NotificationEventType.SPRINT_MEMBERSHIP_CHANGED,
                    group_key=scope_removal_notification_group_key(row.pk),
                )
                # Prefix the already-opened notices first, then mark the rest read:
                # the other order would prefix the ones this call just marked read.
                notices.filter(is_read=True).exclude(subject__startswith="Reverted · ").update(
                    subject=Concat(Value("Reverted · "), "subject")
                )
                notices.filter(is_read=False).update(is_read=True, read_at=timezone.now())
                _on_commit_scope_webhook(row, "sprint.scope_changed")
            elif row.kind == ScopeChangeKind.INJECTION and row.status == ScopeChangeStatus.REVERTED:
                row.status = ScopeChangeStatus.PENDING
                row.save(update_fields=["status"])
                _on_commit_scope_webhook(row, "sprint.scope_change_requested")
            else:
                continue
            _on_commit_scope_broadcast(row)
            changed.append(row)
    for row in changed:
        dispatch_extension_signal(
            sprint_scope_changed, sender=SprintScopeChange, scope_change=row, task=row.task
        )
    return len(changed)


def revert_recorded_removals_for_restore(tasks: Any) -> set[Any]:
    """Revert the RECORDED removal of each restored task that sits in an ACTIVE sprint.

    Undoing a delete is not a re-add: the task never really left the commitment, so
    it goes back as committed through :func:`undo_sprint_scope_removals`, with no
    injection and no second notice. For the structural undo, whose own ledger row says
    which act it reverses; a delete's Undo names its rows through the ``undo_token``
    instead. Returns the ids of the tasks whose removal was reverted, so the caller
    can skip the injection gate for exactly those.
    """
    from django.db.models import F

    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
        SprintState,
    )

    rows = SprintScopeChange.objects.filter(
        task__in=list(tasks),
        kind=ScopeChangeKind.REMOVAL,
        status=ScopeChangeStatus.RECORDED,
        sprint_id=F("task__sprint_id"),
        sprint__state=SprintState.ACTIVE,
    )
    found = list(rows.values_list("pk", "task_id"))
    if not found:
        return set()
    undo_sprint_scope_removals([pk for pk, _ in found])
    return {task_id for _, task_id in found}


def record_scope_injections_for_restore(
    tasks: Any, by: Any, *, undone_task_ids: Any = frozenset()
) -> list[Any]:
    """Gate a Trash restore back into an ACTIVE sprint like any other addition (#5282).

    Call once after all of ``tasks`` (one project) and their subtrees are restored,
    inside the restore's transaction. ``undone_task_ids`` names the tasks whose removal
    the delete's Undo has just reverted: they never left the commitment, so they are
    not additions.
    Every other restored non-subtask task whose sprint is ACTIVE gets a new PENDING
    ``INJECTION`` through :func:`record_sprint_scope_change`, which also sets
    ``sprint_pending`` and notifies the accept authority; its earlier REMOVAL stays,
    since a restore from Trash is a later re-add.
    """
    from trueppm_api.apps.projects.models import SprintState, TaskType, task_subtrees

    restored = list(
        task_subtrees(tasks)
        .filter(
            is_deleted=False,
            is_subtask=False,
            sprint__state=SprintState.ACTIVE,
        )
        .select_related("sprint")
    )
    return [
        record_sprint_scope_change(task=t, sprint=t.sprint, by=by)
        for t in restored
        # An epic never enters the ADR-0102 gate (#1781, maybe_record_scope_injection).
        if t.pk not in undone_task_ids and t.type != TaskType.EPIC
    ]


def _lock_sprint_then_tasks(sprint_id: Any, task_ids: Any) -> list[Any]:
    """Lock a sprint and then tasks in it, and return the tasks. Needs a transaction.

    The sprint goes first because ``close_sprint`` locks it before anything else and only
    then writes the sprint's tasks and scope rows: a scope decision then lands wholly
    before the close snapshots its completed work or wholly after it. A decision that
    took its task or its row first would wait for the sprint while holding what the close
    goes on to write, and one of the two would be aborted. ``FOR NO KEY UPDATE``, as every
    other sprint locker takes (#5257), so that a task write's foreign-key check on the
    sprint is not blocked. The tasks are locked together, in key order, before the
    caller's first save takes the project row.

    Sprint before task is safe only while no task write waits for a sprint. The one that
    reaches for it is a task leaving the sprint, which holds the task and the project
    when it re-serves the sprint to the delta pull (:func:`maybe_record_scope_removal`),
    and that step skips a sprint another transaction holds
    (``trueppm_api.apps.sync.sequence.restamp_rows``). A task write that waited there
    would deadlock with every decision on the sprint.
    """
    from trueppm_api.apps.projects.models import Sprint, Task

    list(
        Sprint.objects.select_for_update(no_key=True, of=("self",))
        .filter(pk=sprint_id)
        .values("pk")
    )
    return list(Task.objects.select_for_update().filter(pk__in=task_ids).order_by("pk"))


def _lock_scope_decision(scope_change: Any) -> tuple[Any, Any]:
    """Lock what a decision on ``scope_change`` writes, and return ``(row, task)``.

    Sprint, task, then the row, each by its own statement: joining the first two into the
    row's lock would take them plain ``FOR UPDATE``, which deadlocks with a write to one of
    the task's records (see ``TaskQuerySet.select_for_update``). The sprint comes first
    for the reason :func:`_lock_sprint_then_tasks` gives. The task comes before the row
    because a write that deletes the task, or takes it out of the sprint, holds it when it
    closes the row (:func:`_revert_pending_injections`). The row is read last, so the state
    a decision checks is the state the locks protect.
    """
    from trueppm_api.apps.projects.models import SprintScopeChange

    tasks = _lock_sprint_then_tasks(scope_change.sprint_id, [scope_change.task_id])
    row = (
        SprintScopeChange.objects.select_for_update(of=("self",))
        .select_related("task", "sprint")
        .get(pk=scope_change.pk)
    )
    # The row exists, so its task does: the foreign key cascades.
    return row, tasks[0]


def accept_scope_change(
    scope_change: Any,
    by: Any,
    *,
    authority: ScopeAuthority | None = None,
    reason: str = "",
    notify_requester: bool = True,
) -> Any:
    """Promote a pending scope injection into the sprint commitment (ADR-0102 §4).

    Team-owned gate (role>=ADMIN + project membership). Sets ``status=ACCEPTED``
    and ``task.sprint_pending=False`` in one transaction, writes
    ``history_change_reason``, and — inside ``transaction.on_commit`` — rides the
    existing scope-change recompute path (``upsert_burndown_for_sprint``) plus a
    board broadcast. The ``sprint.scope_changed`` delivery rows are written inside
    the transaction itself (#5251). Idempotent: re-accepting an already-ACCEPTED row is a no-op
    (the status field is the idempotency key; the row is locked for update).

    The ONLY writer of ACCEPTED besides the bulk variant — no auto-accept path.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        Sprint,
    )
    from trueppm_api.apps.projects.views import (
        _dispatch_webhooks,
        _sprint_scope_change_webhook_payload,
    )
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    authority = _assert_scope_gate(scope_change, by, authority=authority)

    with transaction.atomic():
        locked, task = _lock_scope_decision(scope_change)
        if locked.status != ScopeChangeStatus.PENDING:
            return locked  # idempotent no-op on an already-decided row
        if locked.kind == ScopeChangeKind.SLIP:
            # ADR-1485 D1: a slip accept replays the stored proposed dates. It never
            # touches sprint_pending (the task is already committed).
            _apply_accepted_slip(locked, by, reason=reason, authority=authority)
            return locked
        locked.status = ScopeChangeStatus.ACCEPTED
        _stamp_decision(locked, by, reason, authority)
        locked.save(update_fields=_DECISION_FIELDS)
        task.sprint_pending = False
        task._change_reason = "scope accepted into sprint"
        task.save(update_fields=["sprint_pending"])
        if notify_requester:
            _notify_scope_change_decided([locked], accepted=True, decider=by)

        sprint = locked.sprint
        project_id_str = str(task.project_id)
        sprint_id_str = str(sprint.pk)
        task_id_str = str(task.pk)
        # ADR-0147: build the sprint.scope_changed webhook payload while the row is
        # loaded inside the transaction. Since ADR-1485 D6 the event fires on every
        # decision (this accept, reject_scope_change, a decided slip), never on a
        # silent injection. Carries no velocity signal, so no privacy gate applies.
        scope_payload = _sprint_scope_change_webhook_payload(locked, source="api")
        scope_payload["closed_by"] = _scope_closed_by(locked)
        # #5251: the delivery rows are inserted here, inside the accept transaction,
        # so they commit atomically with the decision; only the broker enqueue waits
        # for commit, and the drain replays a row whose enqueue never happened.
        _dispatch_webhooks(
            project_id_str, "sprint.scope_changed", scope_payload, enqueue_on_commit=True
        )

        # #1009: capture only plain values (the sprint pk, not the ORM instance) and
        # re-fetch the Sprint inside the closure. A Sprint instance captured across
        # the commit boundary can be stale/detached — its row may have moved on under
        # it; a pk + fresh get() reads the committed state.
        def _on_commit(
            spk: Any = sprint.pk,
            pid: str = project_id_str,
            sid: str = sprint_id_str,
            tid: str = task_id_str,
        ) -> None:
            upsert_burndown_for_sprint(Sprint.objects.get(pk=spk))
            broadcast_board_event(
                pid, "sprint_scope_changed", {"id": sid, "sprint_id": sid, "task_id": tid}
            )

        # on-commit-ok: burndown upsert + broadcast only, no Celery; webhook rows are in-txn
        transaction.on_commit(_on_commit)
    return locked


def reject_scope_change(
    scope_change: Any,
    by: Any,
    *,
    authority: ScopeAuthority | None = None,
    reason: str = "",
    notify_requester: bool = True,
) -> Any:
    """Reject a pending scope injection, removing the task from the sprint (ADR-0102 §4).

    Team-owned gate (role>=ADMIN + project membership). Sets ``status=REJECTED``,
    clears ``task.sprint`` (removes from sprint) and forces ``sprint_pending=False``
    in one transaction, writes ``history_change_reason`` (ADR-0102 §4 — so the
    timeline shows "removed from sprint" not a bare "Updated" pill), requests a
    schedule recompute through the outbox in the same transaction (the task no longer
    takes the sprint's start date as its floor, ADR-0168), and broadcasts on commit.
    The REJECTED row is retained for the audit trail (it stays on the sprint after
    close). Idempotent.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        Sprint,
    )
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    authority = _assert_scope_gate(scope_change, by, authority=authority)

    with transaction.atomic():
        locked, task = _lock_scope_decision(scope_change)
        if locked.status != ScopeChangeStatus.PENDING:
            return locked  # idempotent no-op
        if locked.kind == ScopeChangeKind.SLIP:
            # ADR-1485 D1: rejecting a slip discards the proposed dates. The task
            # keeps its committed dates and stays in the sprint.
            locked.status = ScopeChangeStatus.REJECTED
            _stamp_decision(locked, by, reason, authority)
            locked.save(update_fields=_DECISION_FIELDS)
            _on_commit_scope_broadcast(locked)
            _signal_slip_decided(locked, locked.task)
            return locked
        sprint = locked.sprint
        locked.status = ScopeChangeStatus.REJECTED
        _stamp_decision(locked, by, reason, authority)
        locked.save(update_fields=_DECISION_FIELDS)
        task.sprint = None
        task.sprint_pending = False
        task._change_reason = "scope rejected — removed from sprint"
        task.save(update_fields=["sprint", "sprint_pending"])
        if notify_requester:
            _notify_scope_change_decided([locked], accepted=False, decider=by, reason=reason)
        # The sprint start was this task's date floor (ADR-0168); without a recompute
        # it stays scheduled at the start of a sprint it is no longer in.
        from trueppm_api.apps.scheduling.models import ScheduleRequestReason
        from trueppm_api.apps.scheduling.services import enqueue_recalculate

        enqueue_recalculate(str(task.project_id), reason=ScheduleRequestReason.TASK_CHANGE)

        project_id_str = str(task.project_id)
        sprint_id_str = str(sprint.pk)
        task_id_str = str(task.pk)
        _on_commit_scope_webhook(locked, "sprint.scope_changed")

        # #1009: capture only plain values (the sprint pk, not the ORM instance) and
        # re-fetch the Sprint inside the closure. A Sprint instance captured across
        # the commit boundary can be stale/detached — its row may have moved on under
        # it; a pk + fresh get() reads the committed state.
        def _on_commit(
            spk: Any = sprint.pk,
            pid: str = project_id_str,
            sid: str = sprint_id_str,
            tid: str = task_id_str,
        ) -> None:
            upsert_burndown_for_sprint(Sprint.objects.get(pk=spk))
            broadcast_board_event(
                pid, "sprint_scope_changed", {"id": sid, "sprint_id": sid, "task_id": tid}
            )

        # on-commit-ok: burndown upsert + broadcast only, no Celery; webhook rows are in-txn
        transaction.on_commit(_on_commit)
    return locked


#: Stable wire code for a commitment slip the caller may not apply (ADR-1485 D1).
COMMITMENT_SLIP_CODE = "commitment_slip_requires_acceptance"
#: Validation code when an accept-authority holder slips without a reason.
COMMITMENT_SLIP_REASON_REQUIRED = "commitment_slip_reason_required"
#: Request attribute holding the one ``batch_id`` every slip of a request shares.
_SLIP_BATCH_ATTR = "_trueppm_commitment_slip_batch_id"
#: Request attribute marking that this request produced a PENDING slip, read by the
#: agent-action audit so a token-caused slip records ``requires_approval`` (D10).
SLIP_PENDING_ATTR = "_trueppm_commitment_slip_pending"
#: Bound on the working-day walk, matching the serializer's ``MAX_TASK_SPAN_DAYS``.
_SLIP_MAX_SPAN_DAYS = 36600
#: Stable wire code for an accept refused because the slip no longer applies.
COMMITMENT_SLIP_STALE_CODE = "commitment_slip_stale"
#: ``decision_reason`` values the system writes when it closes a slip row itself.
SLIP_SUPERSEDED_REASON = "Superseded by a newer proposed change to this task."
SLIP_SPRINT_CLOSED_REASON = "The sprint closed before a decision; the committed dates were kept."
SLIP_OTHER_ACCEPTED_REASON = "Not applied: another proposed change to this task was accepted."
#: ``decision_reason`` of an injection rejected by the close's ``reject`` disposition.
SCOPE_REJECTED_AT_CLOSE_REASON = "Rejected when the sprint closed."
#: Attribute on an accepted slip row listing the other slips that accept closed.
SLIP_CLOSED_SIBLINGS_ATTR = "_commitment_slip_closed_siblings"
#: Attribute set on a slip row whose accept was refused as stale (the why, as text).
SLIP_STALE_ATTR = "_commitment_slip_stale"
#: Transient attribute carrying the task's pre-write finish to the refusal body.
_SLIP_CURRENT_FINISH_ATTR = "_commitment_slip_current_finish"


class CommitmentSlipDeferred(Exception):
    """A date write that would slip committed work and was NOT applied (ADR-1485 D1).

    Raised by :func:`guard_commitment_slip` *before* any write, so whatever
    savepoint it unwinds through holds nothing of the task change. It is a plain
    ``Exception`` on purpose, never a DRF ``APIException``: DRF's handler calls
    ``set_rollback()`` for every ``APIException``, which would discard the PENDING
    row the caller must record. Each write path catches it, records the row with
    :func:`record_commitment_slip` outside the unwound savepoint, and answers with
    its own conflict shape (a 409 on REST, a per-row entry on bulk and sync).
    """

    def __init__(self, proposal: dict[str, Any]) -> None:
        super().__init__(COMMITMENT_SLIP_CODE)
        self.proposal = proposal


def _host(request: Any) -> Any:
    return getattr(request, "_request", request)


def commitment_slip_batch_id(request: Any) -> uuid.UUID:
    """The one ``batch_id`` shared by every slip one request produces."""
    host = _host(request)
    batch = getattr(host, _SLIP_BATCH_ATTR, None)
    if batch is None:
        batch = uuid.uuid4()
        setattr(host, _SLIP_BATCH_ATTR, batch)
    return batch


def _is_token_request(request: Any) -> bool:
    from trueppm_api.apps.projects.models import ApiToken

    return request is not None and isinstance(getattr(request, "auth", None), ApiToken)


def _finish_on_calendar(cal: Any, start: date, duration: int) -> date:
    """The ``duration``-th working day on or after ``start`` (a 0-day task ends at start)."""
    if duration <= 0:
        return start
    day = start
    counted = 0
    for _ in range(_SLIP_MAX_SPAN_DAYS):
        if cal is None or cal.is_working_day(day):
            counted += 1
            if counted >= duration:
                return day
        day = date.fromordinal(day.toordinal() + 1)
    return day


def _slip_finish(
    task: Any, cal: Any, *, new_start: date | None, new_duration: int | None
) -> date | None:
    """The finish the engine would give ``task`` after this write, or ``None``.

    Mirrors how CPM places progress (ADR-0132, ADR-0752) rather than adding the
    full ``duration`` to ``early_start``: for an in-progress task ``early_start``
    is the start of the *remaining* work, so the finish is that anchor plus the
    remaining days. The remaining days are the installed scheduler's own
    ``_effective_duration_days`` on an engine ``Task`` built from this row: it is
    called, not restated, and exists in every supported scheduler release
    (unlike the helpers it is built from). Adding the full duration there would
    flag a routine re-estimate of a half-done task as a slip.

    Work that has started (an ``actual_start`` or any progress) is anchored where
    the engine last placed it. The engine's start bound is the latest of the data
    date, ``actual_start`` and the ``planned_start`` floor, so a recorded actual
    start does not make a ``planned_start`` edit inert: a later one still pushes
    the remaining work out, and is measured as ``max(anchor, new_start)``. An
    earlier one cannot pull started work in, and so is never a slip. Only work
    that has not started takes a new ``planned_start`` as its anchor outright,
    which is what lets pulling it earlier pull its finish in. A finished task
    (``actual_finish`` or 100%) cannot slip.
    """
    from trueppm_scheduler import Task as EngineTask
    from trueppm_scheduler.engine import _effective_duration_days

    pct = float(task.percent_complete or 0.0)
    if task.actual_finish is not None or pct >= 100:
        return None
    duration = int(new_duration if new_duration is not None else (task.duration or 0))
    if pct <= 0 and task.actual_start is None:
        anchor = new_start if new_start is not None else (task.early_start or task.planned_start)
        if anchor is None:
            return None
        return _finish_on_calendar(cal, anchor, duration)
    anchor = task.early_start or task.actual_start or task.planned_start
    if new_start is not None:
        anchor = new_start if anchor is None else max(anchor, new_start)
    if anchor is None:
        return None
    # ``zero_remaining`` (ADR-1474) is left unset: it is an engine input that no
    # API code path sets and no ``Task`` column stores, so it cannot apply here.
    remaining = _effective_duration_days(
        EngineTask(
            id=str(task.pk),
            name=task.name or "",
            duration=timedelta(days=duration),
            percent_complete=pct,
        )
    )
    return _finish_on_calendar(cal, anchor, remaining)


def detect_commitment_slip(
    task: Any,
    *,
    new_start: date | None,
    new_duration: int | None,
    calendar_factory: Any = None,
) -> dict[str, Any] | None:
    """Return the proposal if this write slips committed work, else ``None``.

    A slip (ADR-1485 D1) is a write moving the finish of a task committed in an
    ACTIVE sprint (a ``committed_sprint_tasks()`` member: linked, not deleted, not
    ``sprint_pending``) past that sprint's ``finish_date``, and later than the
    finish it had. Pulling an already-late task earlier is not a slip.
    """
    from trueppm_api.apps.projects.models import SprintState, TaskType

    if task is None or task.pk is None or not task.sprint_id:
        return None
    if task.sprint_pending or task.is_deleted or task.type == TaskType.EPIC:
        return None
    if new_start is None and new_duration is None:
        return None
    sprint = task.sprint
    if sprint is None or sprint.state != SprintState.ACTIVE:
        return None
    cal = calendar_factory() if calendar_factory is not None else None
    if cal is None:
        from trueppm_api.apps.scheduling.calendars import compose_project_calendar

        cal = compose_project_calendar(task.project)
    proposed_finish = _slip_finish(task, cal, new_start=new_start, new_duration=new_duration)
    if proposed_finish is None or proposed_finish <= sprint.finish_date:
        return None
    # Computed before any helper touches the instance: the refusal body reports it
    # beside the proposal so a decider can see what is being moved, and from where.
    current_finish = _slip_finish(task, cal, new_start=None, new_duration=None)
    old_finish = task.early_finish if task.early_finish is not None else current_finish
    if old_finish is not None and proposed_finish <= old_finish:
        return None
    duration = new_duration if new_duration is not None else (task.duration or 0)
    return {
        "task": task,
        "sprint": sprint,
        "proposed_start": new_start if new_start is not None else task.planned_start,
        "proposed_finish": proposed_finish,
        "proposed_duration": int(duration),
        "current_finish": current_finish,
        # The pre-write values, read before any helper touches the instance; the
        # accept path refuses a row whose task no longer holds them.
        "base_start": task.planned_start,
        "base_duration": task.duration,
    }


def guard_commitment_slip(
    task: Any,
    *,
    new_start: date | None,
    new_duration: int | None,
    request: Any = None,
    by: Any = None,
    reason: str = "",
    calendar_factory: Any = None,
    defer_without_reason: bool = False,
) -> Any | None:
    """The one commitment-slip guard every task date-write path calls (ADR-1485 D1).

    Call it before the write. When the write is not a slip it returns ``None`` and
    the caller proceeds. When it is:

    - an accept-authority holder (the ADR-0102 gate, :func:`assert_scope_gate_for_project`)
      calling with a session or JWT: the write applies, and a ``slip`` row is
      recorded ACCEPTED now, in the caller's transaction, with the required
      ``reason`` (a blank reason raises a 400 ``commitment_slip_reason_required``,
      or, with ``defer_without_reason`` (the sync push), defers like anyone else).
      Returns that row.
    - anyone else, and **every** ``ApiToken`` caller (tokens may cause PENDING
      rows, never decide them): raises :class:`CommitmentSlipDeferred` and the
      caller does NOT apply the write.

    Downstream slips from asynchronous CPM recalculation are out of reach here by
    design (ADR-1485 D1 known limit), as are writes that move the finish without
    touching ``planned_start``/``duration`` (a calendar or constraint change). This
    guard does not detect them; at-risk flagging is a separate surface.
    """
    from rest_framework.exceptions import ErrorDetail, ValidationError

    from trueppm_api.apps.projects.models import ScopeChangeStatus

    proposal = detect_commitment_slip(
        task,
        new_start=new_start,
        new_duration=new_duration,
        calendar_factory=calendar_factory,
    )
    if proposal is None:
        return None
    actor = by if by is not None else getattr(request, "user", None)
    via_token = _is_token_request(request)
    authority: ScopeAuthority | None = None
    if not via_token:
        with contextlib.suppress(ScopeAcceptForbidden):
            authority = assert_scope_gate_for_project(task.project_id, actor)
    batch_id = commitment_slip_batch_id(request) if request is not None else uuid.uuid4()
    if authority is not None and not (reason or "").strip() and defer_without_reason:
        # A caller that cannot prompt for the reason (the sync push) defers the
        # write instead: the PENDING row waits for a decision with a reason.
        authority = None
    if authority is not None:
        if not (reason or "").strip():
            raise ValidationError(
                {
                    "slip_reason": [
                        ErrorDetail(
                            "Moving committed work past the sprint end needs a reason.",
                            code=COMMITMENT_SLIP_REASON_REQUIRED,
                        )
                    ]
                }
            )
        return record_commitment_slip(
            **proposal,
            by=actor,
            reason=reason,
            batch_id=batch_id,
            status=ScopeChangeStatus.ACCEPTED,
            decided_via=authority.decided_via,
        )
    raise CommitmentSlipDeferred({**proposal, "by": actor, "reason": reason, "batch_id": batch_id})


def record_commitment_slip(
    *,
    task: Any,
    sprint: Any,
    by: Any,
    proposed_start: date | None,
    proposed_finish: date,
    proposed_duration: int,
    base_start: date | None = None,
    base_duration: int | None = None,
    current_finish: date | None = None,
    reason: str = "",
    batch_id: Any = None,
    status: str = "pending",
    decided_via: str | None = None,
    request: Any = None,
) -> Any:
    """Write one ``slip`` ``SprintScopeChange`` row (ADR-1485 D1) and notify.

    An ACCEPTED row is the authority holder's direct slip (decided by them, now, in
    the capacity ``decided_via`` names);
    a PENDING row holds the write that was not applied. ``request``, when given,
    is marked so the agent-action audit records ``requires_approval`` for a token.
    Fires ``sprint_scope_changed`` through ``dispatch_extension_signal`` and a
    board ``sprint_scope_changed`` event on commit.

    A new PENDING slip supersedes the older PENDING slips **the same requester**
    left on the task: only their latest proposal is decidable. Those rows are
    closed as REJECTED with :data:`SLIP_SUPERSEDED_REASON`, no decider. Another
    requester's pending row is left alone, so one person (or one person's token)
    can never silently reject someone else's request; a row with no requester
    supersedes nothing. Two pending rows on one task are safe: accepting either
    closes the others (:func:`_apply_accepted_slip`).

    ``current_finish`` is not stored; it is carried on the returned instance for
    :func:`commitment_slip_conflict_body`.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )
    from trueppm_api.apps.projects.signals import sprint_scope_changed
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    actor = by if (by is not None and getattr(by, "is_authenticated", False)) else None
    accepted = status == ScopeChangeStatus.ACCEPTED
    if not accepted and actor is not None:
        _close_pending_slips(
            SprintScopeChange.objects.filter(task_id=task.pk, added_by_id=actor.pk),
            SLIP_SUPERSEDED_REASON,
        )
    row = SprintScopeChange.objects.create(
        task=task,
        sprint=sprint,
        subtask_name=task.name,
        added_by=actor,
        kind=ScopeChangeKind.SLIP,
        status=status,
        proposed_start=proposed_start,
        proposed_finish=proposed_finish,
        proposed_duration=proposed_duration,
        base_start=base_start,
        base_duration=base_duration,
        batch_id=batch_id,
        reason=reason or "",
        decided_by=actor if accepted else None,
        decided_at=timezone.now() if accepted else None,
        decision_reason=(reason or "") if accepted else "",
        decided_via=decided_via if accepted else None,
    )
    setattr(row, _SLIP_CURRENT_FINISH_ATTR, current_finish)
    if accepted:
        _record_decision_note(row, actor, reason)
    # Direct-with-reason is a decision made at creation; anything else awaits one.
    _on_commit_scope_webhook(
        row, "sprint.scope_changed" if accepted else "sprint.scope_change_requested"
    )
    if accepted:
        _notify_commitment_slip_applied(row)
    else:
        _notify_scope_change_requested(row)
    if request is not None and not accepted:
        setattr(_host(request), SLIP_PENDING_ATTR, True)
    _on_commit_scope_broadcast(row)
    dispatch_extension_signal(
        sprint_scope_changed, sender=SprintScopeChange, scope_change=row, task=task
    )
    return row


def _signal_slip_decided(row: Any, task: Any) -> None:
    """Tell ``sprint_scope_changed`` receivers and webhook subscribers a slip left PENDING.

    Covers both a person's accept or reject and a closure the system makes.

    Without this an audit receiver, or a consumer mirroring
    ``sprint.scope_change_requested``, sees the row open and never sees it close.
    """
    from trueppm_api.apps.projects.models import SprintScopeChange
    from trueppm_api.apps.projects.signals import sprint_scope_changed
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    dispatch_extension_signal(
        sprint_scope_changed, sender=SprintScopeChange, scope_change=row, task=task
    )
    # Every row that left PENDING is announced, so a consumer holding the
    # ``sprint.scope_change_requested`` it got can close it. A system closure
    # (superseded, stale on accept, another slip accepted, sprint closed) has no
    # decider: ``decided_by`` is null and ``closed_by`` is ``"system"``.
    _on_commit_scope_webhook(row, "sprint.scope_changed")


def _close_pending_slips(
    queryset: Any, decision_reason: str, *, skip_locked: bool = False
) -> list[Any]:
    """Close the PENDING slips in ``queryset`` as REJECTED, with no decider.

    One locking read and one update however many rows match; the rows are locked
    so a concurrent accept cannot be overwritten, and each closed row is then
    signalled with its post-close state. Returns the closed rows.

    ``skip_locked`` is for the accept path, which already holds a row and the
    task: waiting on a sibling another decision holds would deadlock, and that
    decision finds the dates moved and refuses its row as stale anyway.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    with transaction.atomic():
        rows = list(
            queryset.filter(kind=ScopeChangeKind.SLIP, status=ScopeChangeStatus.PENDING)
            .select_related("task", "sprint")
            .select_for_update(of=("self",), skip_locked=skip_locked)
        )
        if not rows:
            return []
        now = timezone.now()
        SprintScopeChange.objects.filter(pk__in=[r.pk for r in rows]).update(
            status=ScopeChangeStatus.REJECTED,
            decided_by=None,
            decided_at=now,
            decision_reason=decision_reason,
        )
    for row in rows:
        row.status = ScopeChangeStatus.REJECTED
        row.decided_by = None
        row.decided_at = now
        row.decision_reason = decision_reason
        _signal_slip_decided(row, row.task)
    return rows


def commitment_slip_conflict_body(row: Any) -> dict[str, Any]:
    """The 409 / per-row conflict body for a PENDING slip (ADR-1485 D1)."""
    from trueppm_api.apps.projects.models import StructureRole, task_is_phase

    # Every task-write 409 carries `structure_role` (required since v0.4.0), so the
    # slip body states the role the tree implies, by the same probe the
    # contradicted-role refusal uses.
    role = StructureRole.CONTAINER if task_is_phase(row.task) else StructureRole.WORK
    return {
        "code": COMMITMENT_SLIP_CODE,
        "detail": (
            "This change moves committed work past the end of the active sprint. "
            "It is waiting for a decision from someone who can accept scope changes."
        ),
        "structure_role": str(role),
        "scope_change_id": str(row.pk),
        "batch_id": str(row.batch_id) if row.batch_id else None,
        "sprint_id": str(row.sprint_id),
        "sprint_name": row.sprint.name,
        "proposed_start": row.proposed_start.isoformat() if row.proposed_start else None,
        "proposed_finish": row.proposed_finish.isoformat() if row.proposed_finish else None,
        # What the proposal is measured against, so the answer explains itself.
        "sprint_finish_date": row.sprint.finish_date.isoformat(),
        "current_start": _iso_or_none(row.base_start),
        "current_finish": _iso_or_none(getattr(row, _SLIP_CURRENT_FINISH_ATTR, None)),
    }


def _iso_or_none(value: date | None) -> str | None:
    return value.isoformat() if value else None


def record_deferred_slip(exc: CommitmentSlipDeferred, request: Any) -> Any:
    """Record the PENDING row for a deferred slip; the write paths' shared catch."""
    from trueppm_api.apps.projects.models import ScopeChangeStatus

    return record_commitment_slip(**exc.proposal, status=ScopeChangeStatus.PENDING, request=request)


#: Every column a decision on a ``SprintScopeChange`` writes.
_DECISION_FIELDS = ["status", "decided_by", "decided_at", "decision_reason", "decided_via"]


def _stamp_decision(row: Any, by: Any, reason: str, authority: ScopeAuthority) -> None:
    """Stamp who decided, in what capacity and why, and feed a reason to the Decisions view.

    Call after ``row.status`` holds the outcome. ADR-1485 D10: a decision with a
    reason becomes a ``decision=True`` task note, which is what the ADR-0167
    Decisions view lists, so accept/reject reasons are read where decisions are.
    """
    row.decided_by = by if (by is not None and getattr(by, "is_authenticated", False)) else None
    row.decided_at = timezone.now()
    row.decision_reason = reason or ""
    row.decided_via = authority.decided_via
    _record_decision_note(row, row.decided_by, reason)


def _record_decision_note(row: Any, author: Any, reason: str) -> None:
    from trueppm_api.apps.projects.models import ScopeChangeKind, TaskNote

    if not (reason or "").strip():
        return
    what = "Commitment slip" if row.kind == ScopeChangeKind.SLIP else "Scope change"
    note = TaskNote.objects.create(
        task_id=row.task_id,
        author=author,
        body=f"{what} {row.status} for {row.sprint.name}: {reason.strip()}",
        decision=True,
    )
    announce_decision(note.pk, row.sprint.project_id, row.task_id)


def announce_decision(note_id: Any, project_id: Any, task_id: Any) -> None:
    """``decision.recorded`` webhook: a note entered the Decisions log (ADR-1687).

    Ids only, never the note body. Rows are written in the caller's transaction.
    """
    from trueppm_api.apps.projects.views import _dispatch_webhooks

    _dispatch_webhooks(
        str(project_id),
        "decision.recorded",
        {"id": str(note_id), "project": str(project_id), "task": str(task_id)},
        enqueue_on_commit=True,
    )


def _notify_scope_change_requested(row: Any) -> None:
    """Trampoline to the batched accept-authority notice (ADR-1485 D8)."""
    from trueppm_api.apps.projects.commitment_risk import notify_scope_change_requested

    notify_scope_change_requested(row)


def _notify_commitment_slip_applied(row: Any) -> None:
    """Trampoline to the who-and-why notice for a slip applied directly (ADR-1485 D8)."""
    from trueppm_api.apps.projects.commitment_risk import notify_commitment_slip_applied

    notify_commitment_slip_applied(row)


def _notify_scope_change_decided(rows: list[Any], **outcome: Any) -> None:
    """Trampoline to the requester's accepted/rejected notice."""
    from trueppm_api.apps.projects.commitment_risk import notify_scope_change_decided

    notify_scope_change_decided(rows, **outcome)


def _on_commit_scope_webhook(row: Any, event_type: str, *, source: str = "api") -> None:
    """Record ``sprint.scope_changed`` / ``sprint.scope_change_requested`` durably.

    The payload is built, and the delivery rows are inserted, inside the write
    transaction, so they commit atomically with the scope change and a crash
    between the commit and the wake-up cannot lose the event: the drain replays
    any row whose task was never enqueued. Only the broker enqueue is deferred to
    commit (``enqueue_on_commit=True``). Must be called inside ``transaction.atomic``.

    ``sprint.scope_change_requested`` is new under ADR-1485 D6 and carries no
    ``item_name`` (no names beyond the actor). ``sprint.scope_changed`` keeps it for
    its existing subscribers (recorded as a D6 amendment).
    """
    from trueppm_api.apps.projects.views import (
        _dispatch_webhooks,
        _sprint_scope_change_webhook_payload,
    )

    payload = _sprint_scope_change_webhook_payload(row, source=source)
    if event_type == "sprint.scope_change_requested":
        payload.pop("item_name", None)
    else:
        payload["closed_by"] = _scope_closed_by(row)
    pid = payload["project"]
    _dispatch_webhooks(pid, event_type, payload, enqueue_on_commit=True)


def _scope_closed_by(row: Any) -> str:
    """``"person"`` when someone decided the row, ``"system"`` when TruePPM closed it.

    ``sprint.scope_changed``'s enum for who ended a request: a superseded slip, a
    slip found stale on accept, a sibling closed by another accept, and a slip
    closed at sprint close all carry no decider, and saying so as an enum keeps
    the payload free of the free-text ``decision_reason``.
    """
    from trueppm_api.apps.projects.models import ScopeChangeKind

    if row.kind == ScopeChangeKind.REMOVAL:
        # A removal is made, not decided: the person who removed the task closed it.
        return "person" if row.added_by_id is not None else "system"
    return "person" if row.decided_by_id is not None else "system"


def _on_commit_scope_broadcast(row: Any) -> None:
    """Defer the board ``sprint_scope_changed`` event to commit (plain values only)."""
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    pid = str(row.task.project_id)
    sid = str(row.sprint_id)
    tid = str(row.task_id)

    def _send(pid: str = pid, sid: str = sid, tid: str = tid) -> None:
        broadcast_board_event(
            pid, "sprint_scope_changed", {"id": sid, "sprint_id": sid, "task_id": tid}
        )

    transaction.on_commit(_send)


def _slip_stale_reason(locked: Any, task: Any) -> str | None:
    """Why a PENDING slip can no longer be applied as proposed, or ``None``."""
    from trueppm_api.apps.projects.models import SprintState

    if task is None or task.is_deleted:
        return "The task was deleted."
    if task.sprint_id != locked.sprint_id or task.sprint_pending:
        return "The task is no longer committed to this sprint."
    if locked.sprint.state != SprintState.ACTIVE:
        return "The sprint is no longer active."
    if task.planned_start != locked.base_start or task.duration != locked.base_duration:
        return "The task's dates changed after this was proposed."
    return None


def _apply_accepted_slip(locked: Any, by: Any, *, reason: str, authority: ScopeAuthority) -> None:
    """Replay a PENDING slip's stored dates onto its task (inside the caller's atomic).

    Refuses, leaving the task's dates alone, when the row is stale: the task was
    deleted or left the sprint, the sprint is no longer ACTIVE, or the task no
    longer holds the ``base_start``/``base_duration`` the proposal was made
    against. Replaying stale dates would silently revert whatever moved them
    (an Admin edit, a later proposal). A stale row is closed as REJECTED with the
    why in ``decision_reason`` and tagged with :data:`SLIP_STALE_ATTR`, which the
    decide routes turn into a 409 ``commitment_slip_stale``.

    Accepting also closes every other PENDING slip on the task (REJECTED,
    :data:`SLIP_OTHER_ACCEPTED_REASON`): their proposals were made against dates
    that no longer hold. They are attached to ``locked`` under
    :data:`SLIP_CLOSED_SIBLINGS_ATTR` so the batch decide can report them.

    A fresh row is applied through ``TaskSerializer`` (with the guard switched off:
    this IS the acceptance), so it carries every side effect of an ordinary date
    edit: the project start shift, the date-gated status transition, the
    duration-change policy and its ``TaskDurationChangeEvent``, and the same
    post-commit recalculation and broadcasts as a PATCH.
    """
    from types import SimpleNamespace

    from trueppm_api.apps.projects.models import ScopeChangeStatus, SprintScopeChange, Task
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.views import _defer_task_update_broadcasts

    task = Task.objects.select_for_update().filter(pk=locked.task_id).first()
    stale = _slip_stale_reason(locked, task)
    if stale is not None or task is None:
        locked.status = ScopeChangeStatus.REJECTED
        locked.decided_by = None
        locked.decided_at = timezone.now()
        locked.decision_reason = f"Not applied: {stale}"
        locked.save(update_fields=_DECISION_FIELDS)
        setattr(locked, SLIP_STALE_ATTR, stale or "The task was deleted.")
        if task is not None:
            _on_commit_scope_broadcast(locked)
        _signal_slip_decided(locked, task if task is not None else locked.task)
        return
    data: dict[str, Any] = {}
    if locked.proposed_start is not None and locked.proposed_start != task.planned_start:
        data["planned_start"] = locked.proposed_start
    if locked.proposed_duration is not None and locked.proposed_duration != task.duration:
        data["duration"] = locked.proposed_duration
    locked.status = ScopeChangeStatus.ACCEPTED
    _stamp_decision(locked, by, reason, authority)
    locked.save(update_fields=_DECISION_FIELDS)
    if data:
        actor = by if (by is not None and getattr(by, "is_authenticated", False)) else None
        serializer = TaskSerializer(
            task,
            data=data,
            partial=True,
            context={
                "request": SimpleNamespace(user=actor, auth=None),
                "commitment_slip_accepted": True,
            },
        )
        serializer.is_valid(raise_exception=True)
        task._change_reason = "commitment slip accepted"  # type: ignore[attr-defined]
        updated = serializer.save()
        changed = set(data)
        if "planned_start" in data:
            changed.add("early_start")
        _defer_task_update_broadcasts(
            updated, changed, str(actor.pk) if actor is not None else None
        )
    _on_commit_scope_broadcast(locked)
    _signal_slip_decided(locked, task)
    siblings = _close_pending_slips(
        SprintScopeChange.objects.filter(task_id=task.pk).exclude(pk=locked.pk),
        SLIP_OTHER_ACCEPTED_REASON,
        skip_locked=True,
    )
    for sibling in siblings:
        setattr(sibling, SLIP_STALE_ATTR, SLIP_OTHER_ACCEPTED_REASON)
        if sibling.sprint_id != locked.sprint_id:
            _on_commit_scope_broadcast(sibling)
    setattr(locked, SLIP_CLOSED_SIBLINGS_ATTR, siblings)


def decide_scope_change_batch(
    *,
    sprint: Any,
    by: Any,
    accept: bool,
    ids: list[Any] | None = None,
    batch_id: Any = None,
    reason: str = "",
    failed: list[dict[str, str]] | None = None,
    authority: ScopeAuthority | None = None,
) -> list[Any]:
    """Accept or reject PENDING scope changes in ``sprint``, by rows or by batch.

    The bulk decision service behind ``sprints/{id}/scope-changes/accept|reject/``
    (ADR-0102 §5, ADR-1485 D1). ``batch_id`` narrows to one slip batch; ``ids`` to
    explicit rows; neither means every PENDING row. Rows are decided newest first,
    so accepting several slips for one task applies the proposal the task read
    reports; the older ones that accept closes are returned too, tagged with
    :data:`SLIP_STALE_ATTR`. Each row is locked and
    re-checked PENDING in its own savepoint, so a double accept is a no-op and a
    row decided concurrently is skipped. ``authority`` is what the caller's own gate
    check returned; without it each row runs the gate itself.

    A row whose decision raised (an accepted slip's replay failing the task
    serializer's validation, say) rolls back to PENDING and, when ``failed`` is
    given, is appended there as ``{"id", "detail"}`` so the caller can say so
    rather than answer as if every row was decided.
    """
    from rest_framework.exceptions import ValidationError

    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    qs = SprintScopeChange.objects.filter(sprint_id=sprint.pk, status=ScopeChangeStatus.PENDING)
    if ids:
        qs = qs.filter(pk__in=ids)
    if batch_id:
        qs = qs.filter(batch_id=batch_id)
    service = accept_scope_change if accept else reject_scope_change
    done: list[Any] = []
    pending = list(qs.order_by("-added_at").values_list("pk", "task_id"))
    scanned = [pk for pk, _ in pending]
    if pending:
        # Every task before the first decision: that decision's save takes the project row,
        # and locking the next task while holding it deadlocks with an edit of that task,
        # which locks the two the other way round.
        with transaction.atomic():
            _lock_sprint_then_tasks(sprint.pk, {task_id for _, task_id in pending})
    for sc_id in scanned:
        try:
            with transaction.atomic():
                sc = (
                    SprintScopeChange.objects.select_for_update(of=("self",))
                    .select_related("task")
                    .get(pk=sc_id, status=ScopeChangeStatus.PENDING)
                )
                decided = service(
                    sc,
                    by,
                    authority=authority,
                    reason=reason,
                    notify_requester=False,
                )
                done.append(decided)
            # Rows this accept closed were in the request: report them, since the
            # lookup above will now skip them as no longer PENDING.
            done.extend(
                row for row in getattr(decided, SLIP_CLOSED_SIBLINGS_ATTR, []) if row.pk in scanned
            )
        except SprintScopeChange.DoesNotExist:
            continue  # decided by a concurrent call between the scan and the lock
        except ScopeAcceptForbidden:
            raise
        except ValidationError as exc:
            logger.warning("bulk scope-change refused for %s: %s", sc_id, exc.detail)
            if failed is not None:
                failed.append({"id": str(sc_id), "detail": _validation_sentence(exc)})
            continue
        except Exception:
            logger.exception("bulk scope-change failed for %s", sc_id)
            if failed is not None:
                failed.append({"id": str(sc_id), "detail": "The change could not be applied."})
            continue
    # One notice per requester for the whole call, not one per row. Slips are not
    # additions and are not announced here.
    _notify_scope_change_decided(
        [row for row in done if row.kind == ScopeChangeKind.INJECTION],
        accepted=accept,
        decider=by,
        reason=reason,
    )
    return done


def _validation_sentence(exc: Any) -> str:
    """The first message of a DRF ``ValidationError``, prefixed by its field."""
    detail = exc.detail
    while isinstance(detail, dict) and detail:
        field, detail = next(iter(detail.items()))
        if isinstance(detail, list) and detail:
            leaf = detail[0]
            return f"{field}: {leaf}" if not isinstance(leaf, (dict, list)) else str(leaf)
    if isinstance(detail, list) and detail:
        return str(detail[0])
    return str(detail)


def pending_scope_advisory(sprint: Any) -> dict[str, Any] | None:
    """Return the close-time pending-scope advisory, or None (ADR-0102 §7).

    A *non-blocking* advisory listing the items still pending acceptance at
    close. Closing is NEVER blocked by this — the team owns its own close
    (sprint sovereignty). Returns None when there is nothing pending.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    # Injections only: a PENDING slip is not an item pending acceptance into the
    # sprint, and the close expires it rather than carrying or rejecting it.
    rows = list(
        SprintScopeChange.objects.filter(
            sprint_id=sprint.pk,
            status=ScopeChangeStatus.PENDING,
            kind=ScopeChangeKind.INJECTION,
        ).select_related("task")
    )
    if not rows:
        return None
    return {
        "code": "scope_pending_on_close",
        "detail": (
            f"{len(rows)} item(s) are still pending acceptance. They will be carried "
            "over to the next sprint (still pending) unless you reject them."
        ),
        "pending_count": len(rows),
        "items": [
            {"id": str(r.pk), "task": str(r.task_id), "item_name": r.item_name} for r in rows
        ],
        "default_disposition": "carry",
    }


def apply_pending_disposition(sprint: Any, disposition: str, by: Any = None) -> None:
    """Dispose of tasks still pending acceptance at sprint close (ADR-0102 §7).

    Called from inside ``close_sprint`` after carry-over. Never blocks the close.

    - ``"reject"``: reject every pending row (removes the task from the sprint,
      writes history_change_reason) via ``reject_scope_change``.
    - ``"carry"`` (default): the close carry-over already moved incomplete tasks
      to the incoming sprint; for any carried task that was still pending, re-flag
      it ``sprint_pending=True`` on its NEW sprint and record a fresh PENDING
      SprintScopeChange against that sprint, so the injection stays gated in the
      next sprint rather than being silently committed. Tasks carried to backlog
      (sprint=None) or to "none" have their pending flag cleared (no sprint to be
      pending in). The closing sprint's own PENDING injection row is left as is
      (still PENDING on the closed sprint) and no closing webhook is sent for
      it; see #5153.

    PENDING ``slip`` rows (ADR-1485 D1) take neither path, under either
    disposition: they are closed by :func:`_expire_pending_slips`, which never
    touches the task's sprint, ``sprint_pending`` flag or dates.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    _expire_pending_slips(sprint)
    pending_rows = list(
        SprintScopeChange.objects.filter(
            sprint_id=sprint.pk,
            status=ScopeChangeStatus.PENDING,
            kind=ScopeChangeKind.INJECTION,
        ).select_related("task")
    )
    if not pending_rows:
        return

    if disposition == "reject":
        _reject_pending_rows(sprint, pending_rows, by)
        _notify_scope_change_decided(pending_rows, accepted=False, decider=by, at_close=True)
        return
    _carry_pending_rows(sprint, pending_rows, by)


def _expire_pending_slips(sprint: Any) -> int:
    """Close the sprint's undecided slips at sprint close (ADR-1485 D1).

    A slip proposes new dates for work committed to *this* sprint; once the sprint
    closes there is no commitment left for it to slip, so it is closed REJECTED
    with :data:`SLIP_SPRINT_CLOSED_REASON` and no decider. The task keeps its
    committed dates, its sprint and its ``sprint_pending`` flag: a slip never
    removes work from the sprint (that would drop a finished task out of velocity)
    and is never carried, because carrying would re-gate it as an injection.
    """
    from trueppm_api.apps.projects.models import SprintScopeChange

    return len(
        _close_pending_slips(
            SprintScopeChange.objects.filter(sprint_id=sprint.pk), SLIP_SPRINT_CLOSED_REASON
        )
    )


def _reject_pending_rows(sprint: Any, pending_rows: list[Any], by: Any) -> None:
    """Reject every pending row, removing the task from the closing sprint.

    The team-owned ADMIN gate for reject-on-close is enforced synchronously at the
    close endpoint (``SprintViewSet.close``) BEFORE the close is enqueued — a
    MEMBER who can close a sprint cannot use the reject disposition to bypass
    ADR-0102 §3. By the time this drains we are system-initiated, so the per-row
    reject is done inline (a ``None`` actor would 403 in ``reject_scope_change``).

    ``by`` is the person who chose the disposition, or None for a system close (or
    a requester deleted since). The time and reason are recorded either way. The
    close request does not carry the capacity ``by`` passed the endpoint gate in,
    so ``decided_via`` is resolved by the same gate now, when the row is decided;
    if ``by`` no longer passes it, the capacity stays null ("not known"). No
    decision note is written: the reason is TruePPM's, not the decider's.
    """
    from trueppm_api.apps.projects.models import ScopeChangeStatus, Task

    try:
        decided_via = assert_scope_gate_for_project(sprint.project_id, by).decided_via
    except ScopeAcceptForbidden:
        decided_via = None
    decided_at = timezone.now()

    for row in pending_rows:
        task = Task.objects.select_for_update().filter(pk=row.task_id).first()
        row.status = ScopeChangeStatus.REJECTED
        row.decided_by = by
        row.decided_at = decided_at
        row.decision_reason = SCOPE_REJECTED_AT_CLOSE_REASON
        row.decided_via = decided_via
        row.save(update_fields=_DECISION_FIELDS)
        if task is None:
            continue
        # Reject means the injection never joins the commitment — clear the
        # pending flag regardless of where carry-over already left the task
        # (e.g. carry_over_to="backlog" moved it off this sprint *before* this
        # disposition runs, so a `sprint_id == sprint.pk` guard would strand
        # the flag True). If the task is still on the closing sprint, also
        # remove it from the sprint.
        update_fields: list[str] = []
        if task.sprint_pending:
            task.sprint_pending = False
            update_fields.append("sprint_pending")
        if task.sprint_id == sprint.pk:
            task.sprint = None
            update_fields.append("sprint")
        if update_fields:
            task._change_reason = "scope rejected at sprint close"  # type: ignore[attr-defined]
            task.save(update_fields=update_fields)


def _carry_pending_rows(sprint: Any, pending_rows: list[Any], by: Any) -> None:
    """Re-flag each carried task in its NEW sprint with a fresh PENDING row.

    The close's carry-over already moved incomplete tasks to the incoming sprint.
    Re-recording there keeps the injection gated in the next sprint rather than
    letting it be silently committed; the closing sprint's own row stays PENDING
    on the closed sprint and no closing webhook is sent for it (#5153).
    """
    from trueppm_api.apps.projects.models import Sprint, Task

    for row in pending_rows:
        task = Task.objects.filter(pk=row.task_id, is_deleted=False).first()
        if task is None:
            continue
        new_sprint_id = task.sprint_id
        if new_sprint_id is None or new_sprint_id == sprint.pk:
            # Carried to backlog / "none" / still on the closing sprint → no sprint
            # to be pending in; clear the flag so it does not strand True.
            if task.sprint_pending:
                task.sprint_pending = False
                task.save(update_fields=["sprint_pending"])
            continue
        new_sprint = Sprint.objects.filter(pk=new_sprint_id).first()
        if new_sprint is None:
            continue
        # flag_pending re-asserts True idempotently.
        record_sprint_scope_change(
            task=task,
            sprint=new_sprint,
            by=by,
            goal_impact=row.goal_impact,
            item_name=row.item_name,
            flag_pending=True,
        )


def sprint_pending_count(sprint_id: str | uuid.UUID) -> int:
    """Return the count of tasks pending acceptance in a sprint (ADR-0102 §5).

    Used by the accept/reject endpoints to return the fresh ``pending_count``.
    The list endpoint uses an annotation instead (avoids N+1); this helper is for
    the single-sprint action responses.
    """
    from trueppm_api.apps.projects.models import Task

    return Task.objects.filter(sprint_id=sprint_id, sprint_pending=True, is_deleted=False).count()


def sprint_scope_change_payload(sprint: Any) -> dict[str, Any]:
    """Audit + delta read of a sprint's mid-sprint scope changes (#543/#550).

    Surfaces the existing ``SprintScopeChange`` injection rows (no new table) as a
    team-readable audit — actor, timestamp, item, point value, accept/reject
    status — plus the aggregate the persistent "Scope changed (+N / −M pts)" chip
    and the SprintPanel "N added mid-sprint" badge render from. Aggregated point
    sums + ids only, never per-assignee (Morgan VoC guardrail, ADR-0074).

    Direction semantics: ``points_added`` sums ``story_points`` over injection rows
    still in the sprint (status pending or accepted); ``points_removed`` sums over
    rejected injections plus ``removal`` rows (#5282: a committed task deleted,
    unassigned or moved out, summed from the row's ``points`` snapshot because the
    task may be gone). ``reverted`` rows no longer apply and count toward neither.
    ``added_mid_sprint_count`` counts the still-in rows, pending and accepted together
    — the #543 badge number. "Added after start" on a project's sprint state is the
    accepted half only, with pending stated apart. This read and health-summary take a
    row's effect from :func:`~trueppm_api.apps.projects.sprint_state.scope_change_effect`;
    the Board counts the rows itself on the client.
    Rows are cleared on sprint close, so this is the live in-sprint picture, not a
    cross-sprint history. ``slip`` rows (ADR-1485 D1) are listed in ``events``
    with their ``kind`` but excluded from every scope total;
    ``pending_slip_count`` counts the ones awaiting a decision.

    A slip event also carries what it is measured against: the sprint end date and
    the task's dates **as they are now** (not as they were when it was proposed),
    the finish from the same :func:`_slip_finish` the detector uses.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )
    from trueppm_api.apps.projects.sprint_state import scope_change_effect

    rows = (
        SprintScopeChange.objects.filter(sprint_id=sprint.pk)
        .select_related("task", "added_by", "decided_by")
        .order_by("-added_at")
    )

    from trueppm_api.apps.projects.models import format_qualified_ref, format_short_id_display

    code = sprint.project.code
    events: list[dict[str, Any]] = []
    points_added = 0
    points_removed = 0
    added_mid_sprint_count = 0
    pending_slip_count = 0
    calendar: Any = None
    for r in rows:
        points = (r.task.story_points or 0) if r.task_id is not None else 0
        effect = scope_change_effect(r.kind, r.status)
        # A slip row (ADR-1485 D1) moves dates on committed work; it adds and
        # removes no scope, so it is listed but never counted.
        is_slip = r.kind == ScopeChangeKind.SLIP
        current_start = current_finish = None
        if is_slip:
            if r.status == ScopeChangeStatus.PENDING:
                pending_slip_count += 1
            if calendar is None:
                from trueppm_api.apps.scheduling.calendars import compose_project_calendar

                calendar = compose_project_calendar(sprint.project)
            current_start = r.task.planned_start
            current_finish = _slip_finish(r.task, calendar, new_start=None, new_duration=None)
        elif effect == "removed":
            points_removed += r.points or 0
        elif effect == "rejected":
            points_removed += points
        elif effect in ("added", "pending"):
            points_added += points
            added_mid_sprint_count += 1
        events.append(
            {
                "id": str(r.pk),
                "task_id": str(r.task_id),
                "task_qualified_id": (
                    format_qualified_ref(
                        code if r.task.project_id == sprint.project_id else "",
                        format_short_id_display(r.task.short_id, "T"),
                    )
                    if r.task_id is not None
                    else None
                ),
                "item_name": r.item_name,
                "story_points": (r.task.story_points if r.task_id is not None else None),
                "added_by_name": (
                    (r.added_by.get_full_name() or r.added_by.get_username())
                    if r.added_by
                    else None
                ),
                "added_at": r.added_at.isoformat(),
                "goal_impact": r.goal_impact,
                "status": r.status,
                "kind": r.kind,
                "points": r.points,
                "proposed_start": r.proposed_start.isoformat() if r.proposed_start else None,
                "proposed_finish": r.proposed_finish.isoformat() if r.proposed_finish else None,
                "batch_id": str(r.batch_id) if r.batch_id else None,
                "sprint_finish_date": sprint.finish_date.isoformat() if is_slip else None,
                "current_start": _iso_or_none(current_start),
                "current_finish": _iso_or_none(current_finish),
                "reason": r.reason,
                "decided_by_name": (
                    (r.decided_by.get_full_name() or r.decided_by.get_username())
                    if r.decided_by
                    else None
                ),
                "decided_at": r.decided_at.isoformat() if r.decided_at else None,
                "decided_via": r.decided_via,
                "decision_reason": r.decision_reason,
            }
        )

    return {
        "summary": {
            "points_added": points_added,
            "points_removed": points_removed,
            "added_mid_sprint_count": added_mid_sprint_count,
            "pending_slip_count": pending_slip_count,
            "total": len(events),
        },
        "events": events,
    }


def sprint_duration_change_payload(sprint: Any) -> dict[str, Any]:
    """Duration-change events captured against a sprint, newest first (ADR-0151, issue 1254).

    Surfaces the ``TaskDurationChangeEvent`` rows whose ``sprint`` FK was captured
    at change time (only set when the task was in an *active* sprint) so a
    mid-sprint duration change is team-visible on the sprint changes-log alongside
    the scope-change audit. Read-only; the per-task read action already exists
    (``GET /tasks/{id}/duration-events/``) but the changes-log needs a per-sprint
    aggregate to avoid an N-request-per-task client fan-out (ADR-0151 §6, the
    deferred consumer slice).

    ``percent_complete_after`` is non-null only when the policy actually mutated
    ``%`` (prorate); the client renders the "% recalculated" line only then.
    ``select_related`` keeps actor/task name rendering off the N+1 path.
    """
    from trueppm_api.apps.projects.models import TaskDurationChangeEvent

    rows = (
        TaskDurationChangeEvent.objects.filter(sprint_id=sprint.pk)
        .select_related("task", "actor")
        .order_by("-created_at")
    )
    events = [
        {
            "id": str(r.pk),
            "task_id": str(r.task_id),
            "task_name": r.task.name if r.task_id is not None else None,
            "old_duration": r.old_duration,
            "new_duration": r.new_duration,
            "percent_complete_at_change": r.percent_complete_at_change,
            "percent_complete_after": r.percent_complete_after,
            "policy_applied": r.policy_applied,
            "actor_id": r.actor_id,
            "actor_name": (r.actor.get_full_name() or r.actor.get_username()) if r.actor else None,
            "created_at": r.created_at.isoformat(),
        }
        for r in rows
    ]
    return {"events": events}


# ---------------------------------------------------------------------------
# Sprint → milestone rollup (ADR-0074)
# ---------------------------------------------------------------------------


def compute_milestone_rollup_payload(milestone: Any) -> dict[str, Any] | None:
    """Compute the rollup payload for a milestone task from its targeting sprints.

    Returns ``None`` when the milestone has no live targeting sprints — caller
    treats this as "no rollup, manual percent_complete applies."

    Reads ``Sprint.committed_*`` / ``Sprint.completed_*`` snapshots; never
    recomputes them. ACTIVE sprints contribute live ``Task.status=COMPLETE``
    counts (because their snapshot only fires on close). PLANNED sprints
    contribute committed points to the denominator but zero to the numerator
    (no work yet). COMPLETED sprints contribute their immutable snapshots.

    Variance is the gap between the latest ACTIVE/PLANNED sprint's
    ``finish_date`` and the milestone's ``early_finish`` (positive = slip).
    COMPLETED sprints do not contribute to variance — once closed their dates
    are historic, not predictive.

    ``sprint_scope_changed`` is True when any ACTIVE sprint's current
    backlog-points sum diverges from its activation-snapshot ``committed_points``
    — surfaced so the % can be trusted even when scope has shifted mid-sprint.
    """
    from trueppm_api.apps.projects.models import Sprint

    targeting = list(
        Sprint.objects.filter(target_milestone_id=milestone.pk, is_deleted=False).only(
            "pk",
            "state",
            "finish_date",
            "committed_points",
            "committed_task_count",
            "completed_points",
            "completed_task_count",
            "binding_committed_snapshot",
        )
    )
    if not targeting:
        return None
    current_committed_by_sprint, live_completed_by_sprint = _sprint_rollup_aggregates(targeting)
    calendars = _rollup_calendars([milestone], {milestone.pk: targeting})
    return _assemble_milestone_rollup(
        milestone,
        targeting,
        current_committed_by_sprint,
        live_completed_by_sprint,
        calendars.get(str(milestone.project_id)),
    )


def _variance_needs_calendar(milestone: Any, targeting: list[Any]) -> bool:
    """Whether the rollup's ``variance_days`` must be read in working time (#4197).

    Only a start-of-day milestone finish differs between its shown day and its
    working-time position; a sprint's ``finish_date`` is always the end of its
    day. So an end-of-day milestone, or one with no ``early_finish`` or no
    targeting sprint, diffs identically without a calendar — and the batch path
    composes calendars only for the projects that actually need one.
    """
    from trueppm_api.apps.scheduling.finish_reading import task_finish_at_day_start

    return (
        bool(targeting)
        and milestone.early_finish is not None
        and task_finish_at_day_start(milestone)
    )


def _rollup_calendars(
    milestones: list[Any], by_milestone: Mapping[Any, list[Any]]
) -> dict[str, Any]:
    """Composed calendars for every project whose milestone variance needs one, in one batch."""
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    return project_sched_calendars(
        m.project_id for m in milestones if _variance_needs_calendar(m, by_milestone.get(m.pk, []))
    )


def _sprint_rollup_aggregates(
    sprints: list[Any],
) -> tuple[dict[Any, int], dict[Any, tuple[int, int]]]:
    """Per-sprint commitment aggregates for the milestone rollup, in ONE query.

    Returns ``(current_committed_by_sprint, live_completed_by_sprint)`` keyed by
    sprint pk. ``current_committed`` is the accepted (pending-excluded) committed
    story-point sum used by the binding-drift and scope-changed checks;
    ``live_completed`` is ``(points, count)`` of COMPLETE tasks (consumed only for
    ACTIVE sprints).

    Replaces the 2–4 ``committed_sprint_tasks()`` round-trips *per sprint* that
    made the milestone rollup O(milestones × sprints) on the hot task-list fetch
    (#999), collapsing them to one grouped aggregate over every sprint at once.
    CANCELLED sprints are excluded (they contribute nothing to the rollup).
    """
    from django.db.models import Count, Q, Sum

    from trueppm_api.apps.projects.models import SprintState, Task, TaskStatus, TaskType

    sprint_ids = [s.pk for s in sprints if s.state != SprintState.CANCELLED]
    if not sprint_ids:
        return {}, {}

    # Mirrors committed_sprint_tasks() (sprint_pending=False, no epics) — inlined
    # because that helper is single-sprint; the sprint_pending=False filter is the
    # load-bearing ADR-0102 commitment invariant and must stay identical here.
    rows = (
        Task.objects.filter(sprint_id__in=sprint_ids, is_deleted=False, sprint_pending=False)
        .exclude(type=TaskType.EPIC)
        .values("sprint_id")
        .annotate(
            committed_points=Sum("story_points"),
            complete_points=Sum("story_points", filter=Q(status=TaskStatus.COMPLETE)),
            complete_count=Count("pk", filter=Q(status=TaskStatus.COMPLETE)),
        )
    )

    current_committed: dict[Any, int] = {}
    live_completed: dict[Any, tuple[int, int]] = {}
    for row in rows:
        current_committed[row["sprint_id"]] = row["committed_points"] or 0
        live_completed[row["sprint_id"]] = (
            row["complete_points"] or 0,
            row["complete_count"] or 0,
        )
    return current_committed, live_completed


def _assemble_milestone_rollup(
    milestone: Any,
    targeting: list[Any],
    current_committed_by_sprint: dict[Any, int],
    live_completed_by_sprint: dict[Any, tuple[int, int]],
    calendar: Any | None = None,
) -> dict[str, Any] | None:
    """Assemble a milestone rollup payload from pre-fetched per-sprint aggregates.

    Pure-Python — issues no queries. Shared by ``compute_milestone_rollup_payload``
    (single milestone) and ``batch_compute_milestone_rollups`` (page-batched, #999)
    so the two paths cannot drift. See ``compute_milestone_rollup_payload`` for the
    state-by-state contribution rules.

    ``variance_days`` is measured in working time (#4197): a sprint ending on a
    Friday and a milestone shown at the start of the following Monday are the same
    point in working time, so their variance is 0, not -3. It stays a calendar-day
    count. ``calendar`` is the milestone's project calendar, which the caller loads
    only when :func:`_variance_needs_calendar` says so; without it the variance is
    the shown-day difference, which is exact for an end-of-day milestone.
    """
    from trueppm_api.apps.scheduling.finish_reading import (
        finish_shift_days,
        task_finish_at_day_start,
    )

    if not targeting:
        return None

    totals = _rollup_totals(targeting, current_committed_by_sprint, live_completed_by_sprint)
    percent_complete, rollup_basis = _rollup_basis(totals)

    latest_finish = totals["latest_active_planned_finish"]
    variance_days = (
        finish_shift_days(
            (milestone.early_finish, task_finish_at_day_start(milestone)),
            # A sprint's finish_date is the end of its last day.
            (latest_finish, False),
            calendar,
        )
        if latest_finish is not None and milestone.early_finish is not None
        else None
    )
    scope_change_sprint_id = totals["scope_change_sprint_id"]

    return {
        "percent_complete": percent_complete,
        "rollup_basis": rollup_basis,
        "variance_days": variance_days,
        "sprint_scope_changed": totals["scope_changed"],
        "scope_change_sprint_id": (str(scope_change_sprint_id) if scope_change_sprint_id else None),
        "binding_drifted": totals["binding_drifted"],
        "sprint_count": len(targeting),
    }


def _rollup_totals(
    targeting: list[Any],
    current_committed_by_sprint: dict[Any, int],
    live_completed_by_sprint: dict[Any, tuple[int, int]],
) -> dict[str, Any]:
    """Fold every targeting sprint into the rollup's numerators and flags.

    CANCELLED sprints are skipped entirely — they contribute to neither the
    denominator nor the numerator. ``sprint_count`` still counts them (computed by the
    caller from ``len(targeting)``) because the milestone-detail UI surfaces the total
    link count regardless of state: a PM needs to see "5 sprints linked, 1 cancelled"
    without a second query.
    """
    from trueppm_api.apps.projects.models import SprintState

    totals: dict[str, Any] = {
        "committed_points": 0,
        "committed_tasks": 0,
        "completed_points": 0,
        "completed_tasks": 0,
        "latest_active_planned_finish": None,
        "scope_changed": False,
        # The ACTIVE sprint whose scope diverged — lets a milestone-surface chip open
        # the scope-change drawer for the right sprint (#550) without a second lookup.
        "scope_change_sprint_id": None,
        "binding_drifted": False,
    }

    for sprint in targeting:
        if sprint.state == SprintState.CANCELLED:
            continue
        _fold_sprint_into_totals(
            totals, sprint, current_committed_by_sprint, live_completed_by_sprint
        )

    return totals


def _fold_sprint_into_totals(
    totals: dict[str, Any],
    sprint: Any,
    current_committed_by_sprint: dict[Any, int],
    live_completed_by_sprint: dict[Any, tuple[int, int]],
) -> None:
    """Add one non-cancelled sprint's contribution to the rollup accumulator."""
    from trueppm_api.apps.projects.models import SprintState

    totals["committed_points"] += sprint.committed_points or 0
    totals["committed_tasks"] += sprint.committed_task_count or 0

    # Current accepted (pending-excluded) committed points, pre-aggregated by
    # _sprint_rollup_aggregates. Defaults to 0 for a sprint with no committed
    # tasks — matching the empty-sum semantics of the prior per-sprint query.
    # Only consulted under the binding-drift / scope-changed guards below, so a
    # default for sprints meeting neither guard is harmless.
    current_committed = current_committed_by_sprint.get(sprint.pk, 0)

    # ADR-0106 §1 — binding drift vs the baseline captured at promote time.
    # Distinct from ``scope_changed`` (which diffs against the *activation*
    # snapshot): a sprint can be promoted while PLANNED, before any activation
    # snapshot exists, so drift has its own baseline.
    if (
        sprint.binding_committed_snapshot is not None
        and current_committed != sprint.binding_committed_snapshot
    ):
        totals["binding_drifted"] = True

    if sprint.state == SprintState.COMPLETED:
        # Closed: use the immutable snapshot.
        totals["completed_points"] += sprint.completed_points or 0
        totals["completed_tasks"] += sprint.completed_task_count or 0
        return

    if sprint.state == SprintState.ACTIVE:
        _fold_active_sprint(totals, sprint, current_committed, live_completed_by_sprint)

    # ACTIVE and PLANNED both push out the planned-finish horizon; PLANNED is a
    # denominator-only contribution with no completed work yet.
    if sprint.state in (SprintState.ACTIVE, SprintState.PLANNED) and _is_later(
        sprint.finish_date, totals["latest_active_planned_finish"]
    ):
        totals["latest_active_planned_finish"] = sprint.finish_date


def _fold_active_sprint(
    totals: dict[str, Any],
    sprint: Any,
    current_committed: int,
    live_completed_by_sprint: dict[Any, tuple[int, int]],
) -> None:
    """Count a live sprint's current COMPLETE tasks and detect post-activation scope change.

    The completion snapshot only fires on close, so an ACTIVE sprint's numerator has
    to come from the live aggregate. ADR-0102 §2: pending injections are already
    excluded by the ``sprint_pending=False`` filter in ``_sprint_rollup_aggregates``,
    so a pending task neither inflates the numerator nor trips ``scope_changed``.
    """
    live_points, live_count = live_completed_by_sprint.get(sprint.pk, (0, 0))
    totals["completed_points"] += live_points
    totals["completed_tasks"] += live_count

    # Scope-change detection: compare current ACCEPTED backlog points to the
    # activation-time snapshot. Diverges when the PM adds or removes *accepted*
    # tasks after activation.
    if sprint.committed_points is not None and current_committed != sprint.committed_points:
        totals["scope_changed"] = True
        totals["scope_change_sprint_id"] = sprint.pk


def _is_later(candidate: Any, current: Any) -> bool:
    """Whether ``candidate`` is a real date that beats ``current`` (None = unset)."""
    return candidate is not None and (current is None or candidate > current)


def _rollup_basis(totals: dict[str, Any]) -> tuple[float | None, str]:
    """Prefer a points-based rollup, fall back to task count, otherwise N/A."""
    if totals["committed_points"] > 0:
        ratio = totals["completed_points"] / totals["committed_points"]
        return min(100.0, round(ratio * 100, 2)), "points"
    if totals["committed_tasks"] > 0:
        ratio = totals["completed_tasks"] / totals["committed_tasks"]
        return min(100.0, round(ratio * 100, 2)), "tasks"
    return None, "none"


def _targeting_sprint_rows(
    milestone: Any, targeting: list[Any], calendar: Any | None
) -> list[dict[str, Any]]:
    """The sprints feeding ``milestone``, worst variance first (#2644). No queries.

    CANCELLED sprints are left out because they contribute nothing to the rollup.
    ``variance_days`` is each sprint's own planned finish against the milestone, read
    in working time exactly as the rollup's is, so the worst live row equals the
    rollup's figure. It is ``None`` for a COMPLETED sprint, whose dates are history
    rather than a plan, and when the milestone has no computed finish.

    Dates and names only. Points, completion and velocity are the team's (ADR-0104)
    and must not be added here: this list reaches every project member, including
    those outside a team's velocity audience.
    """
    from trueppm_api.apps.projects.models import SprintState
    from trueppm_api.apps.scheduling.finish_reading import (
        finish_shift_days,
        task_finish_at_day_start,
    )

    def variance(sprint: Any) -> int | None:
        if (
            sprint.state == SprintState.COMPLETED
            or sprint.finish_date is None
            or milestone.early_finish is None
        ):
            return None
        return finish_shift_days(
            (milestone.early_finish, task_finish_at_day_start(milestone)),
            (sprint.finish_date, False),
            calendar,
        )

    rows = [
        {
            "id": str(sprint.pk),
            "name": sprint.name,
            "state": sprint.state,
            "variance_days": variance(sprint),
        }
        for sprint in targeting
        if sprint.state != SprintState.CANCELLED
    ]
    rows.sort(key=lambda r: (r["variance_days"] is None, -(r["variance_days"] or 0), r["name"]))
    return rows


class MilestoneFeed(NamedTuple):
    """A milestone's rollup and the sprints it was computed from."""

    rollup: dict[str, Any] | None
    sprints: list[dict[str, Any]]


def batch_compute_milestone_rollups(milestones: Any) -> dict[Any, dict[str, Any] | None]:
    """``{milestone_pk: rollup payload or None}`` for a page; see :func:`batch_milestone_feeds`."""
    return {pk: feed.rollup for pk, feed in batch_milestone_feeds(milestones).items()}


def batch_milestone_feeds(milestones: Any) -> dict[Any, MilestoneFeed]:
    """Compute rollups and their targeting sprints for a page of milestones.

    Constant number of queries. Used by ``TaskViewSet.list`` and
    ``SprintViewSet.list`` to fix the O(milestones × sprints) N+1 (#999): one query
    for every targeting sprint across the whole page, one grouped aggregate for
    every sprint's committed/complete points, one calendar batch only when some
    milestone sits at the start of its day (#4197), then pure-Python assembly per
    milestone. Behavior-identical to calling ``compute_milestone_rollup_payload``
    once per milestone, but constant in query count regardless of page size.
    A milestone with no targeting sprints has a ``None`` rollup and no sprints.
    """
    from collections import defaultdict

    from trueppm_api.apps.projects.models import Sprint

    milestone_list = list(milestones)
    milestone_pks = [m.pk for m in milestone_list]
    if not milestone_pks:
        return {}

    targeting = list(
        Sprint.objects.filter(target_milestone_id__in=milestone_pks, is_deleted=False).only(
            "pk",
            "name",
            "state",
            "finish_date",
            "committed_points",
            "committed_task_count",
            "completed_points",
            "completed_task_count",
            "binding_committed_snapshot",
            "target_milestone_id",
        )
    )
    by_milestone: dict[Any, list[Any]] = defaultdict(list)
    for sprint in targeting:
        by_milestone[sprint.target_milestone_id].append(sprint)

    current_committed_by_sprint, live_completed_by_sprint = _sprint_rollup_aggregates(targeting)
    # One batch for every project whose variance needs its calendar (#4197) —
    # usually none (end-of-day milestones), at most one per distinct project.
    calendars = _rollup_calendars(milestone_list, by_milestone)

    feeds: dict[Any, MilestoneFeed] = {}
    for m in milestone_list:
        sprints = by_milestone.get(m.pk, [])
        calendar = calendars.get(str(m.project_id))
        feeds[m.pk] = MilestoneFeed(
            rollup=_assemble_milestone_rollup(
                m, sprints, current_committed_by_sprint, live_completed_by_sprint, calendar
            ),
            sprints=_targeting_sprint_rows(m, sprints, calendar),
        )
    return feeds


class _PendingRollups:
    """Milestone ids awaiting one deferred recompute at the end of a transaction.

    Lives on the DB connection (one per thread), so it is per-transaction by
    construction. ``flush_milestone_rollups`` is the single ``on_commit`` callback for the
    set; whether it is still queued in ``connection.run_on_commit`` is how a later
    save tells a live set from one stranded by a rolled-back transaction.

    Accepted edge: an id parked inside a savepoint that later rolls back is not
    removed while the outer flush callback is still queued, so the flush may
    recompute and broadcast a milestone whose triggering save was undone. That is
    one extra recompute reporting current committed truth, never a wrong value, and
    removing it would need per-savepoint bookkeeping the saving does not justify.
    """

    def __init__(self) -> None:
        self.ids: dict[str, None] = {}  # insertion-ordered set

    def flush_milestone_rollups(self) -> None:
        pending = list(self.ids)
        self.ids.clear()
        for milestone_id in pending:
            try:
                recompute_milestone_rollup(milestone_id)
            except SoftTimeLimitExceeded:
                raise
            except Exception:
                # Runs at commit, after the primary write succeeded: a cosmetic
                # rollup must never surface as a failed request.
                logger.exception("milestone rollup: deferred recompute failed for %s", milestone_id)


def _live_pending_rollups() -> _PendingRollups | None:
    state: _PendingRollups | None = getattr(connection, "_pending_milestone_rollups", None)
    if state is None:
        return None
    if any(entry[1] == state.flush_milestone_rollups for entry in connection.run_on_commit):
        return state
    return None


def schedule_milestone_rollup(milestone_id: str | uuid.UUID) -> None:
    """Recompute a milestone's rollup once per transaction, however many tasks saved.

    Each ``Task`` save in a sprint bound to a milestone used to run the 4-6 query
    rollup and queue its own ``milestone_rollup_updated`` broadcast — a 150-task sprint
    close was ~150 recomputes and 150 persisted ``BoardEvent`` rows (#4654). Inside a
    transaction the id is parked on a per-connection set and a single ``on_commit``
    callback recomputes each pending milestone once. Outside a transaction there is
    nothing to batch, so it recomputes immediately.
    """
    if not connection.in_atomic_block:
        recompute_milestone_rollup(milestone_id)
        return
    state = _live_pending_rollups()
    if state is None:
        state = _PendingRollups()
        connection._pending_milestone_rollups = state  # type: ignore[attr-defined]
        # on-commit-ok: recompute + broadcast_board_event only, no Celery dispatch
        transaction.on_commit(state.flush_milestone_rollups)
    state.ids[str(milestone_id)] = None


def _discard_pending_rollup(milestone_id: str | uuid.UUID) -> None:
    """Drop a milestone from the pending set when an explicit recompute supersedes it.

    Only safe when the explicit call's own broadcast cannot be rolled back without
    the pending flush going too, i.e. the call sits in the same atomic block as the
    flush callback or an enclosing one: every savepoint open now is one the flush was
    queued under (``on_commit`` stores that set and drops the callback when any of
    them rolls back). From a deeper savepoint the id stays parked: should that
    savepoint roll back, the explicit broadcast goes with it while the flush survives,
    and discarding would leave the milestone never broadcast at commit. Staying parked
    costs one duplicate event when the savepoint is released instead.
    """
    state = getattr(connection, "_pending_milestone_rollups", None)
    if state is None:
        return
    for sids, func, *_ in connection.run_on_commit:
        if func == state.flush_milestone_rollups:
            if set(connection.savepoint_ids) <= sids:
                state.ids.pop(str(milestone_id), None)
            return


def recompute_milestone_rollup(
    milestone_id: str | uuid.UUID,
    *,
    broadcast: bool = True,
) -> dict[str, Any] | None:
    """Recompute the milestone rollup and broadcast the result.

    Idempotent — every call produces the truth from current sprint/task state.
    Safe to call concurrently. This function itself does NOT deduplicate: each call
    queues one broadcast. Per-transaction dedup of the task-save path lives in
    :func:`schedule_milestone_rollup`; an explicit call here also drops that
    milestone from the pending set, because it has just computed the truth
    and a deferred recompute would only broadcast the same thing again (unless it
    runs in a savepoint the pending flush does not share; see
    :func:`_discard_pending_rollup`).

    Returns the payload (also broadcast). Returns ``None`` when the milestone
    no longer exists or is not actually a milestone — caller handles silently.
    """
    if broadcast:
        _discard_pending_rollup(milestone_id)
    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.scheduling.finish_reading import FINISH_READING_FIELDS
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    milestone = (
        Task.objects.filter(pk=milestone_id, is_milestone=True, is_deleted=False)
        # FINISH_READING_FIELDS: the rollup reads which edge of its day the
        # milestone sits on (#4197); deferring them would cost a query each.
        .only("pk", "project_id", "early_finish", *FINISH_READING_FIELDS)
        .first()
    )
    if milestone is None:
        return None

    payload = compute_milestone_rollup_payload(milestone)
    if payload is None:
        # No targeting sprints — emit a clear-state event so the UI drops the
        # rollup chrome on the milestone. Distinguished from "no broadcast" by
        # the explicit rollup_basis=none sentinel.
        payload = {
            "percent_complete": None,
            "rollup_basis": "none",
            "variance_days": None,
            "sprint_scope_changed": False,
            "scope_change_sprint_id": None,
            "binding_drifted": False,
            "sprint_count": 0,
        }

    if broadcast:
        project_id_str = str(milestone.project_id)
        milestone_id_str = str(milestone.pk)
        event_payload = {"milestone_id": milestone_id_str, **payload}

        def _broadcast() -> None:
            broadcast_board_event(project_id_str, "milestone_rollup_updated", event_payload)

        transaction.on_commit(_broadcast)

    return payload


def compute_scope_rollup(task: Any) -> dict[str, Any]:
    """Scope rollup for a task's subtree (ADR-0108 §3, #408).

    ``current_scope`` = sum of ``story_points`` over the task's **leaf descendants**
    (or the task itself when it is a leaf). ``baselined_scope`` = the same sum taken
    from the project's **active baseline** snapshot (``BaselineTask.story_points``,
    matched by ``task_id``). ``scope_delta = current − baselined`` measures scope
    growth/shrink since the baseline was cut.

    ``scope_delta`` (and ``baselined_scope``) are ``None`` — never a misleading 0 —
    when there is no active baseline, or when the baseline predates the
    ``BaselineTask.story_points`` field and captured no scope (all rows null →
    ``Sum`` returns ``None``). The UI shows "no baseline" in that case.

    Computed on read (no stored rollup state, per ADR-0024/0074). **Call it once per
    object, never from a list serializer**: each call costs its own ltree subtree scan
    plus a correlated child-existence check, so a per-row call on a paginated response
    is an N+1 by construction. That constraint used to be enforced by the fact that the
    only caller was a detail route; the route is gone, so it is stated here instead.
    """
    from django.db.models import BooleanField, Sum
    from django.db.models.expressions import RawSQL

    from trueppm_api.apps.projects.models import Baseline, BaselineTask, Task

    # Leaf descendants (or self): rows in this task's subtree (ltree ``<@``) that
    # have no children of their own. Recurring tasks have wbs_path NULL and so are
    # excluded from the subtree match for free.
    if task.wbs_path is None:
        leaf_ids: list[Any] = [task.pk]
    else:
        leaf_ids = list(
            Task.objects.filter(project_id=task.project_id, is_deleted=False)
            .annotate(
                # Parameterized ltree subtree match (%s) — no user input is
                # string-interpolated; ltree operators aren't ORM-expressible.
                # nosemgrep: avoid-raw-sql
                _in_subtree=RawSQL(
                    "wbs_path <@ %s::ltree", [str(task.wbs_path)], output_field=BooleanField()
                ),
                # Static SQL literal, empty params list (no user input).
                # nosemgrep: avoid-raw-sql
                _has_child=RawSQL(
                    "EXISTS(SELECT 1 FROM projects_task gc"
                    " WHERE gc.project_id = projects_task.project_id"
                    " AND gc.is_deleted = false"
                    " AND gc.wbs_path ~ (projects_task.wbs_path::text || '.*{1}')::lquery)",
                    [],
                    output_field=BooleanField(),
                ),
            )
            .filter(_in_subtree=True, _has_child=False)
            .values_list("pk", flat=True)
        )

    current_scope = Task.objects.filter(pk__in=leaf_ids).aggregate(s=Sum("story_points"))["s"] or 0

    active_baseline = (
        Baseline.objects.filter(project_id=task.project_id, is_active=True, is_deleted=False)
        .only("pk")
        .first()
    )
    baselined_scope: int | None = None
    if active_baseline is not None:
        baselined_scope = BaselineTask.objects.filter(
            baseline=active_baseline, task_id__in=leaf_ids
        ).aggregate(s=Sum("story_points"))["s"]

    scope_delta = (current_scope - baselined_scope) if baselined_scope is not None else None

    return {
        "current_scope": current_scope,
        "baselined_scope": baselined_scope,
        "scope_delta": scope_delta,
        "has_baseline": active_baseline is not None,
    }


# ---------------------------------------------------------------------------
# Sprint ↔ milestone binding (ADR-0106 §1/§2 — the agile/waterfall bridge)
# ---------------------------------------------------------------------------


class MilestoneBindingError(Exception):
    """Base class for promote-to-milestone binding failures (ADR-0106 §2)."""


class SprintAlreadyBound(MilestoneBindingError):
    """The sprint is already bound to a *different* milestone.

    ADR-0106 §2: the binding never silently re-points. The promote endpoint
    translates this to ``409 {"code": "sprint_already_bound"}`` so the user
    must explicitly unbind before binding elsewhere.
    """

    def __init__(self, current_milestone_id: Any) -> None:
        self.current_milestone_id = current_milestone_id
        super().__init__("sprint_already_bound")


class MilestoneNotFound(MilestoneBindingError):
    """``milestone_id`` did not resolve to a milestone task in the project."""


def current_committed_points(sprint_pk: str | uuid.UUID) -> int:
    """Live, pending-excluded sum of committed story points for a sprint.

    This is the drift baseline (ADR-0106 §1). Unlike ``Sprint.committed_points``
    (the immutable activation snapshot, null until the sprint activates) it
    reflects the sprint's *current* accepted backlog in any state — so a sprint
    promoted while still PLANNED gets a meaningful baseline. Pending injections
    are excluded for symmetry with the rollup math (ADR-0102 §2).
    """
    from trueppm_api.apps.projects.models import committed_sprint_tasks

    return sum(
        p
        for p in committed_sprint_tasks(sprint_pk).values_list("story_points", flat=True)
        if p is not None
    )


def sprint_live_scope_aggregates(prefix: str = "") -> dict[str, Any]:
    """The four live scope totals of a sprint, as aggregates over its tasks.

    ``prefix`` is the path from the queried model to the task (``"tasks__"`` from a
    sprint). The filter is :func:`committed_sprint_tasks` written as a condition, so a
    list of sprints is one join instead of a query per row; numerator and denominator
    share it, so done can never exceed current.
    """
    from django.db.models import Count, Q, Sum
    from django.db.models.functions import Coalesce

    from trueppm_api.apps.projects.models import TaskStatus, TaskType

    scope = Q(**{f"{prefix}is_deleted": False, f"{prefix}sprint_pending": False}) & ~Q(
        **{f"{prefix}type": TaskType.EPIC}
    )
    done = scope & Q(**{f"{prefix}status": TaskStatus.COMPLETE})
    points = f"{prefix}story_points"
    task = f"{prefix}pk"
    return {
        "current_points": Coalesce(Sum(points, filter=scope), 0),
        "done_points": Coalesce(Sum(points, filter=done), 0),
        "current_task_count": Count(task, filter=scope),
        "done_task_count": Count(task, filter=done),
    }


def sprint_live_scope_totals(sprint_pk: str | uuid.UUID) -> dict[str, int]:
    """:func:`sprint_live_scope_aggregates` for one sprint, in one query."""
    from trueppm_api.apps.projects.models import Task

    totals: dict[str, int] = Task.objects.filter(sprint_id=sprint_pk).aggregate(
        **sprint_live_scope_aggregates()
    )
    return totals


def _create_milestone_for_sprint(
    sprint: Any,
    *,
    name: str | None = None,
    target_date: Any = None,
) -> Any:
    """Mint a ``Task(is_milestone=True)`` for a ``{}``-body promote (ADR-0106 §2).

    Defaults: named from the sprint goal (fallback ``"<sprint name> milestone"``),
    dated at the sprint ``finish_date`` (planned_start = SNET floor). Optional
    create overrides (§E1.3, #928): a blank/absent ``name`` falls back to the
    goal-derived default; an absent ``target_date`` falls back to ``finish_date``.
    Any valid ``target_date`` is accepted — ``planned_start`` is a
    start-no-earlier-than floor the existing CPM/project-start guards reconcile.

    Zero duration, appended at the WBS root via ``_next_root_wbs_path`` (locked, so two
    concurrent root creates cannot race to the same ``wbs_path``) — mirrors
    ``TaskViewSet.perform_create``. The caller already holds the sprint row lock.
    """
    from trueppm_api.apps.projects.models import DeliveryMode, Task, TaskStatus

    default_name = (sprint.goal or "").strip() or f"{sprint.name} milestone"
    resolved_name = ((name or "").strip() or default_name)[:255]
    planned_start = target_date or sprint.finish_date
    # Imported here: views imports this module at load time. The shared allocator
    # reads past tombstones and takes the Project lock; a bare live-root count handed two
    # concurrent promotes the same path and failed at COMMIT as a 500.
    from trueppm_api.apps.projects.views import _next_root_wbs_path

    wbs_path = _next_root_wbs_path(sprint.project)
    return Task.objects.create(
        project_id=sprint.project_id,
        name=resolved_name,
        is_milestone=True,
        # Keep the canonical milestone coupling (#1773) — this mint is a
        # sprint-targeted milestone and the phase rollup weights on delivery_mode.
        delivery_mode=DeliveryMode.MILESTONE,
        duration=0,
        status=TaskStatus.NOT_STARTED,
        planned_start=planned_start,
        wbs_path=wbs_path,
    )


def promote_sprint_to_milestone(
    sprint: Any,
    *,
    milestone_id: str | uuid.UUID | None,
    actor: Any,
    name: str | None = None,
    target_date: Any = None,
) -> tuple[Any, bool]:
    """Bind a sprint to a schedule milestone with provenance (ADR-0106 §2).

    ``milestone_id`` set → bind an existing milestone task in the same project
    (validated ``is_milestone`` + not deleted); ``name``/``target_date`` are
    ignored on this path. ``milestone_id`` None → create a new milestone from the
    sprint goal/finish and bind it, honoring the optional ``name``/``target_date``
    create overrides (§E1.3, #928).

    Idempotent and non-re-pointing under the caller's ``select_for_update`` lock:
    re-binding the *same* milestone is a no-op; any other milestone (or a create
    request) while already bound raises ``SprintAlreadyBound``. Returns
    ``(sprint, created)`` where ``created`` is True only when a milestone was
    minted. The FK + the three provenance fields are written together so the
    binding-consistency invariant (FK ⇔ provenance) holds.

    Must be called inside a transaction with the sprint row locked — the view
    owns that lock so the idempotency check and the write are atomic.
    """
    from trueppm_api.apps.scheduling.services import enqueue_recalculate
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    # Already bound: only re-binding the identical milestone is allowed (no-op).
    # Everything else is a conflict — the binding never silently re-points.
    if sprint.target_milestone_id is not None:
        if milestone_id is not None and str(milestone_id) == str(sprint.target_milestone_id):
            return sprint, False
        raise SprintAlreadyBound(sprint.target_milestone_id)

    created = False
    if milestone_id is not None:
        from trueppm_api.apps.projects.models import Task

        milestone = Task.objects.filter(
            pk=milestone_id,
            project_id=sprint.project_id,
            is_milestone=True,
            is_deleted=False,
        ).first()
        if milestone is None:
            raise MilestoneNotFound
    else:
        milestone = _create_milestone_for_sprint(sprint, name=name, target_date=target_date)
        created = True

    sprint.target_milestone = milestone
    sprint.milestone_bound_by = actor
    sprint.milestone_bound_at = timezone.now()
    sprint.binding_committed_snapshot = current_committed_points(sprint.pk)
    # server_version is bumped by VersionedModel.save and excluded from
    # update_fields automatically — do not list it here.
    sprint.save(
        update_fields=[
            "target_milestone",
            "milestone_bound_by",
            "milestone_bound_at",
            "binding_committed_snapshot",
        ]
    )

    project_id_str = str(sprint.project_id)
    sprint_id_str = str(sprint.pk)
    transaction.on_commit(
        lambda: broadcast_board_event(project_id_str, "sprint_updated", {"id": sprint_id_str})
    )
    # A freshly minted milestone is a new node on the CPM line — recompute the
    # schedule so its early_finish materializes. Binding an existing milestone
    # needs no CPM run (the task already has its dates).
    if created:
        enqueue_recalculate(project_id_str)
    # Reflect the new binding in the milestone rollup immediately (denominator).
    recompute_milestone_rollup(milestone.pk)
    return sprint, created


def unbind_sprint_milestone(sprint: Any) -> Any:
    """Clear the binding FK and all three provenance fields (ADR-0106 §1/§2).

    No-op-safe: an already-unbound sprint is returned unchanged. The freed
    milestone's rollup is recomputed (it clears if this was its last targeting
    sprint). Caller holds the sprint row lock.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    old_milestone_id = sprint.target_milestone_id
    if old_milestone_id is None:
        return sprint

    sprint.target_milestone = None
    sprint.milestone_bound_by = None
    sprint.milestone_bound_at = None
    sprint.binding_committed_snapshot = None
    sprint.save(
        update_fields=[
            "target_milestone",
            "milestone_bound_by",
            "milestone_bound_at",
            "binding_committed_snapshot",
        ]
    )

    project_id_str = str(sprint.project_id)
    sprint_id_str = str(sprint.pk)
    transaction.on_commit(
        lambda: broadcast_board_event(project_id_str, "sprint_updated", {"id": sprint_id_str})
    )
    recompute_milestone_rollup(old_milestone_id)
    # The freed milestone's rollup moved, but no changed sprint targets it now (#5400).
    from trueppm_api.apps.projects.models import Task

    restamp_for_sync_delta(Task, [old_milestone_id])
    return sprint


def _unmodeled_predecessors(milestone: Any) -> list[str]:
    """IDs of the milestone's CPM predecessors that this forecast can't see.

    ADR-0106 §4 cheap heuristic (NOT the #372 feasibility engine): a predecessor
    is "unmodeled" when it carries no sprint commitment (``sprint_id`` NULL) or
    belongs to a sprint that is **not** itself targeting this milestone — so the
    velocity-based reforecast has no completion signal for it and may read
    optimistically. A single predecessor scan over the dependency rows; no graph
    walk.

    ADR-0120 integration: an *accepted* cross-project predecessor is genuinely
    modeled — the program-scoped CPM pass (D3) schedules it with real dates — so it
    no longer counts as unmodeled even though its sprint can never target this
    project's milestone. A *pending* cross edge stays unmodeled: it is inert
    (excluded from the program gather), so the reforecast still has no signal for it.
    """
    from trueppm_api.apps.projects.models import Dependency, Sprint

    targeting_sprint_ids = set(
        Sprint.objects.filter(target_milestone_id=milestone.pk, is_deleted=False).values_list(
            "pk", flat=True
        )
    )
    milestone_project_id = milestone.project_id
    unmodeled: list[str] = []
    for dep in (
        Dependency.live.filter(successor_id=milestone.pk, predecessor__is_deleted=False)
        .select_related("predecessor")
        .only(
            "pending_acceptance",
            "predecessor__id",
            "predecessor__sprint_id",
            "predecessor__project_id",
        )
    ):
        pred = dep.predecessor
        if pred.project_id != milestone_project_id:
            # Cross-project predecessor: modeled once accepted, unmodeled while pending.
            if dep.pending_acceptance:
                unmodeled.append(str(pred.pk))
            continue
        if pred.sprint_id is None or pred.sprint_id not in targeting_sprint_ids:
            unmodeled.append(str(pred.pk))
    return unmodeled


def _velocity_band_percentiles(
    *,
    cpm_finish: Any,
    remaining: int,
    sprint_days: int,
    velocity_low: int | None,
    avg: float | None,
) -> tuple[Any, Any, Any, bool]:
    """Coarse velocity-band percentile derivation (ADR-0106 §E1.1, band fallback).

    Shared by the dry-run preview (§E1.1) and the on-close reforecast (§3) so both
    produce an identical range from the same inputs. The reforecast replaces ``p50``
    and ``p80`` with the agile-aware Monte Carlo's when it can (#953); the band is
    its fallback and the preview's only basis. The 1-σ slow-pace day penalty re-paces the
    remaining committed work from the team's average to its slow-tail velocity:
    ``penalty = remaining × (sprint_days/velocity_low − sprint_days/avg)``. ``p80``
    takes 0.6 of it, ``p95`` the whole tail. Below the 2-closed-sprint floor (band
    null), with a low end of 0 (results too low or too uneven to re-pace against) or with no
    remaining work the spread collapses to ``cpm_finish``.

    Returns ``(p50, p80, p95, usable)`` where ``usable`` is True only when a real
    band was applied — the caller nulls ``velocity_low``/``velocity_high`` when
    False so an absent band is never surfaced as a zero-width range. Monotonic by
    construction: ``p50 ≤ p80 ≤ p95``.
    """
    p50 = p80 = p95 = cpm_finish
    if velocity_low and avg and cpm_finish is not None and remaining > 0:
        penalty_days = max(0, round(remaining * (sprint_days / velocity_low - sprint_days / avg)))
        p80 = cpm_finish + timedelta(days=round(penalty_days * 0.6))
        p95 = cpm_finish + timedelta(days=penalty_days)
        return p50, p80, p95, True
    return p50, p80, p95, False


def _project_sched_calendar(project_id: Any) -> Any:
    """The project's composed scheduler ``Calendar`` (``None`` if the project is gone)."""
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    return project_sched_calendars([project_id]).get(str(project_id))


def snapshot_finish_shift_days(prior: Any, latest: Any, calendar_for: Any) -> int | None:
    """Signed move of a milestone snapshot's ``cpm_finish`` since ``prior``, in working time.

    ``None`` when either side has no finish. Reads each finish with its edge of the
    day (``cpm_finish_at_day_start``) through
    :func:`~trueppm_api.apps.scheduling.finish_reading.finish_shift_days`, so a
    finish whose shown day only hops a weekend — the end of Friday to the start of
    Monday — is 0 (#4178). ``calendar_for`` is a zero-argument callable returning
    the project's calendar; it is called only when the two finishes differ, so an
    unmoved milestone costs no calendar query.
    """
    from trueppm_api.apps.scheduling.finish_reading import finish_shift_days

    if prior.cpm_finish is None or latest.cpm_finish is None:
        return None
    before = (prior.cpm_finish, prior.cpm_finish_at_day_start)
    after = (latest.cpm_finish, latest.cpm_finish_at_day_start)
    if before == after:
        return 0
    return finish_shift_days(before, after, calendar_for())


def reforecast_preview(
    sprint: Any,
    *,
    milestone_id: str | uuid.UUID | None,
) -> dict[str, Any]:
    """Dry-run reforecast for the promote dialog (ADR-0106 §E1.1, #928).

    Computes the same dates+band shape the on-close reforecast (§3) will, **live
    and persisting nothing** — there is no ``ForecastSnapshot`` write. The preview
    is **velocity-band only**, so ``basis`` is always ``"velocity_band"``: unlike
    the close, a request does not run the Monte Carlo simulation.

    ``milestone_id`` set → preview against that existing milestone (its CPM
    ``early_finish`` is the spine; its out-of-sprint predecessors set the
    unmodeled-dependency flag). ``milestone_id`` None → create-mode preview for
    the milestone the dialog is about to mint: the spine is the sprint
    ``finish_date`` and there are no predecessors yet, so the flag is False.

    Privacy (§3): emits only the team-pace **band** + dates — never the per-sprint
    ``completed_points`` series. Raises ``MilestoneNotFound`` if ``milestone_id``
    does not resolve to a milestone task in the sprint's project (no cross-project
    read).
    """
    from trueppm_api.apps.projects.models import Task

    milestone = None
    if milestone_id is not None:
        milestone = (
            Task.objects.filter(
                pk=milestone_id,
                project_id=sprint.project_id,
                is_milestone=True,
                is_deleted=False,
            )
            .only("pk", "early_finish")
            .first()
        )
        if milestone is None:
            raise MilestoneNotFound

    # cpm_finish is the deterministic spine: an existing milestone's recomputed
    # early_finish, or — in create mode, or before the freshly minted milestone's
    # first CPM pass — the sprint finish_date the milestone will be dated at.
    cpm_finish = milestone.early_finish if milestone is not None else None
    if cpm_finish is None:
        cpm_finish = sprint.finish_date

    # velocity-unfiltered-ok: SprintViewSet.reforecast_preview gates the band (#2982).
    vel = velocity_summary_unfiltered(sprint.project_id)
    velocity_low = vel["forecast_range_low"]
    velocity_high = vel["forecast_range_high"]
    avg = vel["rolling_avg_points"]

    # Coarse velocity-band shared with the on-close reforecast (§3). Uses this
    # sprint's pace + remaining committed work as the basis.
    remaining = current_committed_points(sprint.pk)
    sprint_days = max(1, (sprint.finish_date - sprint.start_date).days + 1)
    p50, p80, p95, usable = _velocity_band_percentiles(
        cpm_finish=cpm_finish,
        remaining=remaining,
        sprint_days=sprint_days,
        velocity_low=velocity_low,
        avg=avg,
    )
    if not usable:
        # No usable band → no defensible spread; surface the band as absent.
        velocity_low = None
        velocity_high = None

    unmodeled_ids = _unmodeled_predecessors(milestone) if milestone is not None else []

    return {
        "basis": "velocity_band",
        "cpm_finish": cpm_finish,
        "p50": p50,
        "p80": p80,
        "p95": p95,
        "velocity_low": velocity_low,
        "velocity_high": velocity_high,
        "unmodeled_dependency": bool(unmodeled_ids),
        "unmodeled_predecessor_ids": unmodeled_ids,
    }


def list_project_milestones(project_id: str | uuid.UUID, *, unbound_only: bool = False) -> Any:
    """Slim milestone list for the promote dialog's bind-existing picker (§E1.3).

    Returns the project's milestone tasks annotated with ``is_bound`` (True when
    any non-deleted sprint targets the milestone) via a single ``Exists``
    subquery — no N+1. ``unbound_only`` filters to milestones no sprint is bound
    to yet. Ordered by ``early_finish, name`` to match the picker's date sort.
    """
    from django.db.models import Exists, OuterRef

    from trueppm_api.apps.projects.models import Sprint, Task

    bound = Sprint.objects.filter(target_milestone_id=OuterRef("pk"), is_deleted=False)
    qs = (
        Task.objects.filter(project_id=project_id, is_milestone=True, is_deleted=False)
        .annotate(is_bound=Exists(bound))
        .only("pk", "name", "wbs_path", "early_finish")
        .order_by("early_finish", "name")
    )
    if unbound_only:
        qs = qs.filter(is_bound=False)
    return qs


# ---------------------------------------------------------------------------
# Reforecast-on-close + the forecast read (ADR-0106 §3/§5 — the bridge WOW, #860)
# ---------------------------------------------------------------------------


def _forecast_confidence(
    *,
    usable_band: bool,
    stdev: float | None,
    avg: float | None,
    unmodeled: bool,
    drifted: bool,
) -> str:
    """Coarse confidence band for a milestone forecast (ADR-0106 §5).

    A *band*, never the series. The rule encodes the ADR's "no false confidence"
    force: any signal the forecast cannot see (an unmodeled upstream predecessor)
    or that has silently shifted (binding drift) caps it at LOW; below the
    2-closed-sprint floor (no usable band) is also LOW. Otherwise it grades on the
    team's velocity coefficient of variation (stdev/avg): tight history → HIGH,
    moderate → MEDIUM, noisy → LOW.
    """
    from trueppm_api.apps.projects.models import ForecastConfidence

    if not usable_band or unmodeled or drifted:
        return ForecastConfidence.LOW
    # A standard deviation of 0 is a perfectly steady team, not a missing figure.
    cv = (stdev / avg) if (stdev is not None and avg) else 1.0
    if cv <= 0.2:
        return ForecastConfidence.HIGH
    if cv <= 0.5:
        return ForecastConfidence.MEDIUM
    return ForecastConfidence.LOW


def _scan_targeting_sprints(
    milestone_pk: uuid.UUID,
) -> tuple[int, int, bool, dict[uuid.UUID, int | None]]:
    """One pass over a milestone's targeting sprints for the reforecast inputs.

    Returns ``(remaining_points, representative_sprint_days, binding_drifted,
    remaining_work)``:

    - ``remaining_points`` — incomplete committed (pending-excluded) story points
      across the milestone's not-yet-closed targeting sprints. Closed/cancelled
      sprints contribute nothing (their work is done or carried over). This is the
      "remaining bound backlog" the velocity band re-paces into a date range.
    - ``representative_sprint_days`` — the mean sprint length (finish − start) over
      targeting sprints with both dates, used as the pace denominator; falls back
      to 14 (a fortnight) when no dated sprint is bound.
    - ``binding_drifted`` — True when any bound sprint's current accepted points
      diverge from its promote-time ``binding_committed_snapshot`` (ADR-0106 §1).
    - ``remaining_work`` — every incomplete committed task behind
      ``remaining_points`` (unpointed ones included) mapped to its story points,
      which is what the simulation has to model before its range replaces the band.
      Recurring rows are left out: no schedule or simulation holds them (ADR-0090),
      so requiring one would keep the band for good.
    """
    from trueppm_api.apps.projects.models import (
        Sprint,
        SprintState,
        TaskStatus,
        committed_sprint_tasks,
    )

    open_work: dict[uuid.UUID, tuple[int | None, bool]] = {}
    day_lengths: list[int] = []
    drifted = False
    for sprint in Sprint.objects.filter(target_milestone_id=milestone_pk, is_deleted=False).exclude(
        state=SprintState.CANCELLED
    ):
        if (
            sprint.binding_committed_snapshot is not None
            and current_committed_points(sprint.pk) != sprint.binding_committed_snapshot
        ):
            drifted = True
        if sprint.start_date is not None and sprint.finish_date is not None:
            day_lengths.append(max(1, (sprint.finish_date - sprint.start_date).days + 1))
        if sprint.state != SprintState.COMPLETED:
            open_work.update(
                (pk, (points, recurring))
                for pk, points, recurring in committed_sprint_tasks(sprint.pk)
                .exclude(status=TaskStatus.COMPLETE)
                .values_list("pk", "story_points", "is_recurring")
            )
    remaining = sum(points for points, _ in open_work.values() if points is not None)
    remaining_work = {pk: points for pk, (points, recurring) in open_work.items() if not recurring}
    sprint_days = round(sum(day_lengths) / len(day_lengths)) if day_lengths else 14
    return remaining, sprint_days, drifted, remaining_work


def reforecast_bound_milestone(
    milestone_id: str | uuid.UUID,
    *,
    broadcast: bool = True,
) -> Any:
    """Reforecast a bound milestone's finish as a range and persist it (ADR-0106 §3).

    Computes the milestone-anchored range — ``cpm_finish`` (the deterministic CPM
    spine = the milestone's current ``early_finish``) plus ``p50``/``p80`` — writes
    one ``ForecastSnapshot`` row, and (when ``broadcast``) emits
    ``milestone_forecast_updated`` to the board and fires the
    ``milestone_forecast_recomputed`` Enterprise seam signal, both deferred to
    ``transaction.on_commit()``.

    Privacy (§3): the broadcast, the signal, and the persisted row carry only the
    band + dates — **never** the per-sprint ``completed_points`` series.

    ``p50``/``p80`` come from the agile-aware Monte Carlo (``basis`` ``monte_carlo``,
    #953) or from the velocity band re-paced over the remaining bound backlog
    (``velocity_band``). Which one applies is decided by
    :func:`~trueppm_api.apps.scheduling.milestone_mc.simulate_milestone_forecast`,
    whose module docstring lists the conditions.

    A Celery soft time limit that lands in the simulation does not cost the forecast:
    the band row is written and announced, then ``SoftTimeLimitExceeded`` is raised.

    Call it after the sprint close has committed: the simulation loads the whole
    project network and must not run while the close holds its row locks.

    Returns the created ``ForecastSnapshot``, or ``None`` when the milestone no
    longer exists or has no live (non-cancelled) targeting sprint — there is nothing
    to forecast in that case.
    """
    from trueppm_api.apps.projects.models import (
        ForecastBasis,
        ForecastConfidence,
        ForecastSnapshot,
        Sprint,
        SprintState,
        Task,
    )
    from trueppm_api.apps.projects.signals import milestone_forecast_recomputed
    from trueppm_api.apps.scheduling.finish_reading import (
        FINISH_READING_FIELDS,
        task_finish_at_day_start,
    )
    from trueppm_api.apps.scheduling.milestone_mc import simulate_milestone_forecast
    from trueppm_api.apps.sync.broadcast import broadcast_board_event
    from trueppm_api.core.extension_signals import dispatch_extension_signal

    milestone = (
        Task.objects.filter(pk=milestone_id, is_milestone=True, is_deleted=False)
        .only(
            "pk",
            "project_id",
            "early_finish",
            *FINISH_READING_FIELDS,
        )
        .first()
    )
    if milestone is None:
        return None

    has_live_binding = (
        Sprint.objects.filter(target_milestone_id=milestone.pk, is_deleted=False)
        .exclude(state=SprintState.CANCELLED)
        .exists()
    )
    if not has_live_binding:
        return None

    cpm_finish = milestone.early_finish
    # velocity-unfiltered-ok: snapshot write on sprint close, never returned to a reader.
    vel = velocity_summary_unfiltered(milestone.project_id)
    velocity_low = vel["forecast_range_low"]
    velocity_high = vel["forecast_range_high"]
    avg = vel["rolling_avg_points"]
    stdev = vel["rolling_stdev_points"]

    remaining, sprint_days, binding_drifted, remaining_work = _scan_targeting_sprints(milestone.pk)

    p50, p80, _p95, usable = _velocity_band_percentiles(
        cpm_finish=cpm_finish,
        remaining=remaining,
        sprint_days=sprint_days,
        velocity_low=velocity_low,
        avg=avg,
    )
    if not usable:
        velocity_low = None
        velocity_high = None

    basis = ForecastBasis.VELOCITY_BAND
    interrupted: SoftTimeLimitExceeded | None = None
    try:
        simulation = simulate_milestone_forecast(milestone.project_id, milestone.pk, remaining_work)
    except SoftTimeLimitExceeded as exc:
        # The close has committed and nothing re-drives this forecast, so write the
        # band before the limit stops the task.
        simulation, interrupted = None, exc
    if simulation is not None:
        basis = ForecastBasis.MONTE_CARLO
        p50, p80 = simulation.p50, simulation.p80

    unmodeled_ids = _unmodeled_predecessors(milestone)
    unmodeled = bool(unmodeled_ids)
    confidence = _forecast_confidence(
        usable_band=usable or simulation is not None,
        stdev=stdev,
        avg=avg,
        unmodeled=unmodeled,
        drifted=binding_drifted,
    )
    if simulation is not None and simulation.saturated:
        confidence = ForecastConfidence.LOW

    snapshot = ForecastSnapshot.objects.create(
        project_id=milestone.project_id,
        milestone=milestone,
        basis=basis,
        cpm_finish=cpm_finish,
        # Which edge of cpm_finish the milestone sits on (#4178), so the digest and
        # the bridge card can compare two snapshots in working time.
        cpm_finish_at_day_start=(
            task_finish_at_day_start(milestone) if cpm_finish is not None else None
        ),
        p50=p50,
        p80=p80,
        velocity_low=velocity_low,
        velocity_high=velocity_high,
        confidence=confidence,
        unmodeled_dependency=unmodeled,
    )

    if broadcast:
        project_id_str = str(milestone.project_id)
        milestone_id_str = str(milestone.pk)
        cpm_iso = cpm_finish.isoformat() if cpm_finish else None
        p50_iso = p50.isoformat() if p50 else None
        p80_iso = p80.isoformat() if p80 else None

        def _emit() -> None:
            # §3.4 broadcast — carries binding_drifted for the bridge banner caveat.
            broadcast_board_event(
                project_id_str,
                "milestone_forecast_updated",
                {
                    "milestone_id": milestone_id_str,
                    "cpm_finish": cpm_iso,
                    "p50": p50_iso,
                    "p80": p80_iso,
                    "confidence": confidence,
                    "unmodeled_dependency": unmodeled,
                    "binding_drifted": binding_drifted,
                },
            )
            # §6 Enterprise seam — band + dates only, NO binding_drifted, NO series.
            dispatch_extension_signal(
                milestone_forecast_recomputed,
                sender=ForecastSnapshot,
                project_id=project_id_str,
                milestone_id=milestone_id_str,
                cpm_finish=cpm_iso,
                p50=p50_iso,
                p80=p80_iso,
                confidence=confidence,
                unmodeled_dependency=unmodeled,
            )

        transaction.on_commit(_emit)

    if interrupted is not None:
        raise interrupted
    return snapshot


def _band_offsets(snap: Any) -> tuple[Any, Any]:
    """``p50`` / ``p80`` as calendar-day offsets from ``cpm_finish`` (raw dates without one)."""
    if snap.cpm_finish is None:
        return snap.p50, snap.p80

    def offset(d: Any) -> int | None:
        return (d - snap.cpm_finish).days if d is not None else None

    return offset(snap.p50), offset(snap.p80)


def _forecast_unmoved(prior: Any, snapshot: Any) -> bool:
    """Whether two milestone snapshots forecast the same finish (#861, #4178).

    A velocity band's ``p50``/``p80`` are ``cpm_finish`` plus a penalty in calendar
    days (:func:`_velocity_band_percentiles`), so they hop a weekend whenever the CPM
    finish does. Two bands are therefore compared as offsets from ``cpm_finish``,
    and ``cpm_finish`` itself in working time: a milestone whose shown day moves
    from the end of a Friday to the start of the next Monday has not moved, and
    its PM cohort must not be told its forecast shifted. Simulated dates are not
    built from ``cpm_finish``, so any pair with one is compared date for date (#953).
    """
    from trueppm_api.apps.projects.models import ForecastBasis

    if prior.confidence != snapshot.confidence:
        return False
    band = ForecastBasis.VELOCITY_BAND
    if prior.basis == band and snapshot.basis == band:
        if _band_offsets(prior) != _band_offsets(snapshot):
            return False
    elif (prior.p50, prior.p80) != (snapshot.p50, snapshot.p80):
        return False
    if prior.cpm_finish is None or snapshot.cpm_finish is None:
        return bool(prior.cpm_finish == snapshot.cpm_finish)
    shift = snapshot_finish_shift_days(
        prior, snapshot, lambda: _project_sched_calendar(snapshot.project_id)
    )
    return shift == 0


def notify_milestone_forecast_shift(
    snapshot: Any,
    sprint: Any,
    *,
    actor_id: Any = None,
) -> None:
    """Notify the project's PM cohort when a sprint-close reforecast materially
    shifts a bound milestone's finish (#861).

    The bridge reforecast (``reforecast_bound_milestone``) usually fires when the
    team closes a sprint *outside* the PM's active session, so without a push the
    "automatic" reforecast still depends on the PM remembering to log in and
    check — the exact distrust the issue is closing. This helper turns the just-
    written ``ForecastSnapshot`` into a targeted digest.

    Material change = the new snapshot differs from the immediately-prior one for
    this milestone in ``p50`` / ``p80`` / ``cpm_finish`` / ``confidence`` (or there
    is no prior — the first forecast is itself new information). A no-op recompute
    that changes none of those produces no notification (the anti-spam guard the
    issue requires).

    Privacy (ADR-0104, web-rule 166): the digest carries schedule **dates** and a
    confidence **label** only — never per-sprint velocity points — and uses plain
    language ("likely finish", "est. by") rather than P50/P80 percentile
    vocabulary, because most snapshots are ``velocity_band`` (a deterministic band
    heuristic). The last sentence says which basis produced the dates. Recipients are
    the project's PM cohort (role >= ADMIN), minus whoever requested the close
    (they already know). Deferred to ``on_commit`` so the rows land only once the
    close transaction is durable.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications
    from trueppm_api.apps.projects.models import ForecastBasis, ForecastSnapshot

    prior = (
        ForecastSnapshot.objects.filter(milestone_id=snapshot.milestone_id)
        .exclude(pk=snapshot.pk)
        .order_by("-taken_at")
        .first()
    )
    if prior is not None and _forecast_unmoved(prior, snapshot):
        return  # no-op recompute — nothing material changed, so no digest

    # is_deleted=False is load-bearing for privacy: member removal is a soft
    # delete that leaves the row (with its role) intact, so without this filter a
    # revoked PM would keep receiving milestone-forecast digests for a project
    # they no longer belong to (rbac-check 🔴).
    recipient_ids = list(
        ProjectMembership.objects.filter(
            project_id=snapshot.project_id,
            project__is_deleted=False,
            role__gte=Role.ADMIN,
            is_deleted=False,
        )
        .exclude(user_id=actor_id)
        .values_list("user_id", flat=True)
    )
    if not recipient_ids:
        return

    milestone = snapshot.milestone
    milestone_name = milestone.name if milestone is not None else "the bound milestone"

    def _date(value: Any) -> str:
        return value.isoformat() if value else "TBD"

    if prior is None or prior.p50 == snapshot.p50:
        finish_clause = f"likely finish {_date(snapshot.p50)}"
    else:
        finish_clause = f"likely finish {_date(prior.p50)} → {_date(snapshot.p50)}"

    subject = f"Forecast shifted for {milestone_name}"
    body = (
        f"{sprint.name} closed — {milestone_name} {finish_clause} "
        f"(est. by {_date(snapshot.p80)}, {snapshot.confidence} confidence). "
        + (
            "Simulated from recent sprints."
            if snapshot.basis == ForecastBasis.MONTE_CARLO
            else "Velocity-based estimate."
        )
    )

    project_id = str(snapshot.project_id)
    milestone_id = str(snapshot.milestone_id) if snapshot.milestone_id else None
    transaction.on_commit(
        lambda: create_event_notifications(
            event_type=NotificationEventType.MILESTONE_FORECAST_SHIFTED,
            recipient_ids=recipient_ids,
            subject=subject,
            body=body,
            project_id=project_id,
            task_id=milestone_id,
        )
    )


def notify_carryover_assignees(
    closed_sprint: Any,
    carry_over_to: str,
    carried_task_ids: Sequence[str],
    *,
    actor_id: Any = None,
) -> None:
    """Notify each carried task's assignee that close-time carry-over moved their
    work across the close→plan seam (ADR-0232, #1470).

    At sprint close ``apply_carry_over`` silently reassigns every incomplete
    task's ``sprint`` FK. Without this the assignee gets no signal that their own
    committed work hopped to the next sprint (or the backlog) — the load-bearing
    🔴 for the Team Member persona (Priya) in the 2026-07-01 agile VoC audit.

    A durable in-app inbox row, NOT a push: ADR-0102 §6 withholds push for
    pending-scope board mechanics, but carryover is an actual reassignment of
    committed work (closer to ``task.assigned``), so the inbox row reaches the
    assignee off-session — which is the point, since the close usually happens
    outside their session — without interrupting. Email defaults OFF (Priya's
    un-opted-email hard-NO); the row is created only if the recipient's
    ``NotificationPreference`` allows in-app (``create_event_notifications``).

    Recipients are the moved tasks' assignees, minus the actor who requested the
    close (they already know — matches the ``task.assigned`` self-exclusion). The
    body names the origin sprint and the destination (a real sprint's name, or
    "the backlog") and never surfaces story points (ADR-0104 velocity privacy).

    Sourcing from ``carried_task_ids`` (what ``apply_carry_over`` actually moved)
    keeps this faithful to the ``SprintTaskOutcome`` CARRIED set (ADR-0176) rather
    than re-deriving the disposition. ``carry_over_to == "none"`` never reaches
    here (``apply_carry_over`` returns ``[]``).

    One inbox row per assignee, not per task: an assignee with several carried
    tasks gets a single summary row (Priya's noise hard-NO), and the whole batch
    is written with one preference lookup + one ``bulk_create`` via
    ``create_event_notifications_batch``. The single-task case names and
    deep-links that task; the multi-task case summarises the count with no single
    anchor. Non-blocking end to end: the synchronous payload build is guarded by
    the caller, and the deferred write is wrapped here so an emit-time failure is
    logged and swallowed — it can never propagate out of the ``on_commit`` hook
    and mislead the (already-committed) sprint close into a FAILED status.

    Args:
        closed_sprint: The just-closed ``Sprint`` (origin).
        carry_over_to: The close policy — ``"backlog"`` or a destination sprint
            UUID string. ``"none"`` is not expected (empty ``carried_task_ids``).
        carried_task_ids: Task UUID strings that ``apply_carry_over`` moved.
        actor_id: PK of the user who requested the close; excluded from recipients.
    """
    if not carried_task_ids:
        return

    destination = _carry_over_destination_label(carry_over_to)

    by_assignee = _carried_tasks_by_assignee(carried_task_ids, actor_id)
    if not by_assignee:
        return

    origin = closed_sprint.name
    rows = [
        _carryover_row(assignee_id, tasks, origin=origin, destination=destination)
        for assignee_id, tasks in by_assignee.items()
    ]
    transaction.on_commit(
        partial(
            _emit_carryover_notifications,
            str(closed_sprint.project_id),
            rows,
            closed_sprint.pk,
        )
    )


def _carry_over_destination_label(carry_over_to: str) -> str:
    """Name the carry-over destination for the inbox copy.

    A missing sprint (deleted mid-close, not expected) degrades to a generic
    phrase rather than leaking a raw UUID into user-visible text.
    """
    from trueppm_api.apps.projects.models import Sprint

    if carry_over_to == "backlog":
        return "the backlog"
    dest_sprint = Sprint.objects.filter(pk=carry_over_to).only("name").first()
    return dest_sprint.name if dest_sprint is not None else "the next sprint"


def _carried_tasks_by_assignee(
    carried_task_ids: Sequence[str], actor_id: Any
) -> dict[Any, list[tuple[str, str]]]:
    """Group the moved tasks by assignee, synchronously (pre-commit).

    Resolved before the ``on_commit`` callback so that callback reads no source
    object a later mutation could change. Tasks with no assignee, or assigned to
    the closer, are skipped — "they already know", matching ``task.assigned``'s
    self-exclusion.
    """
    from trueppm_api.apps.projects.models import Task

    by_assignee: dict[Any, list[tuple[str, str]]] = {}
    for task in Task.objects.filter(pk__in=list(carried_task_ids)).only(
        "id", "name", "assignee_id"
    ):
        if task.assignee_id is None or task.assignee_id == actor_id:
            continue
        by_assignee.setdefault(task.assignee_id, []).append((str(task.id), task.name))
    return by_assignee


def _carryover_row(
    assignee_id: Any,
    tasks: list[tuple[str, str]],
    *,
    origin: str,
    destination: str,
) -> tuple[Any, str, str, str | None]:
    """One inbox row per assignee, not per task (Priya's noise hard-NO).

    The single-task case names and deep-links that task; the multi-task case
    summarizes the count, since there is no single anchor to link. Story points
    are never surfaced (ADR-0104 velocity privacy).
    """
    if len(tasks) == 1:
        task_id, name = tasks[0]
        return (
            assignee_id,
            f'Your task "{name}" was carried to {destination}',
            f'{origin} closed — your task "{name}" was carried to {destination}.',
            task_id,
        )
    count = len(tasks)
    return (
        assignee_id,
        f"{count} of your tasks were carried to {destination}",
        f"{origin} closed — {count} of your tasks were carried to {destination}.",
        None,
    )


def _emit_carryover_notifications(
    project_id: str,
    rows: list[tuple[Any, str, str, str | None]],
    sprint_pk: Any,
) -> None:
    """Write the carry-over inbox rows after commit.

    Best-effort: a notification write must never strand the (already committed)
    close, so a failure here is logged and swallowed rather than propagated out of
    the ``on_commit`` hook where it would mislead the close into a FAILED status.
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications_batch

    try:
        create_event_notifications_batch(
            event_type=NotificationEventType.TASK_MOVED_SPRINT,
            project_id=project_id,
            rows=rows,
        )
    except Exception:
        logger.exception("notify_carryover_assignees: emit failed for sprint %s", sprint_pk)


def notify_sprint_membership_change(
    task: Any,
    old_sprint_id: Any,
    new_sprint_id: Any,
    actor: Any,
) -> None:
    """Notify the project leads when a task enters or leaves an ACTIVE sprint (ADR-0412, #1946).

    Closes the "silent mid-sprint injection" gap — a PM/admin can add a task to (or
    pull one from) an active sprint's scope and the accountable roles get no signal
    (Jordan's PO and Alex's SM hard-NOs in the 2026-07-14 activity-streams VoC audit).
    This turns the *committed* sprint-FK change (the single interception point is
    ``TaskViewSet.perform_update``, where the FK has already flipped — a post-activation
    ADR-0102 injection commits the FK here and marks it pending; ``accept_scope_change``
    never re-touches the FK, so this is the one place the live-scope change is observable)
    into a targeted in-app inbox row for the project lead cohort.

    Fires ONLY on a real enter/leave of an ``ACTIVE`` sprint (``Sprint.state == ACTIVE``):
    a no-op PATCH (``old == new``) fans out nothing, and a change touching only
    ``PLANNED`` / ``COMPLETED`` / ``CANCELLED`` sprints is not a live-commitment change so
    it is ignored (honoring ADR-0102 §6 — board mechanics on a non-active sprint carry no
    accountability signal). Recipients are everyone ``assert_scope_gate_for_project``
    authorizes to rule on the change — ``role >= ADMIN`` plus the ADR-0078 Scrum Master and
    Product Owner facet holders — minus the actor (they made the change). See
    ``_sprint_lead_recipient_ids``: the facet half was missing until #2897, so the two roles
    this notification was built for were the two it never reached.

    Per-user ``NotificationPreference`` (in-app ON, email OFF by default) governs
    delivery so any lead can mute it; DND holds email but never the durable inbox row
    (ADR-0292). Dispatch is deferred to ``transaction.on_commit`` and wrapped in try/except
    so a notification failure can never fail or revert the (already-committed) task update
    (the ADR-0232 carryover pattern).

    Args:
        task: the just-saved ``Task`` (already carries the new sprint FK).
        old_sprint_id: the task's ``sprint_id`` before the save (str or ``None``).
        new_sprint_id: the task's ``sprint_id`` after the save (str or ``None``).
        actor: the acting user; excluded from recipients and named in the copy.
    """
    old_id = str(old_sprint_id) if old_sprint_id else None
    new_id = str(new_sprint_id) if new_sprint_id else None
    if old_id == new_id:
        return  # no-op PATCH — the sprint link did not move

    change = _resolve_active_sprint_change(old_id, new_id)
    if change is None:
        return
    old_sprint, new_sprint, entered_active, left_active = change

    actor_id: Any = (
        actor.pk if actor is not None and getattr(actor, "is_authenticated", False) else None
    )
    recipient_ids = _sprint_lead_recipient_ids(task.project_id, actor_id)
    if not recipient_ids:
        return

    body = _sprint_change_body(
        getattr(actor, "username", "") or "Someone",
        task.name,
        old_sprint,
        new_sprint,
        entered_active=entered_active,
        left_active=left_active,
    )
    rows = [(rid, "Sprint scope changed", body, str(task.pk)) for rid in recipient_ids]
    transaction.on_commit(
        partial(_emit_sprint_membership_notifications, str(task.project_id), rows, task.pk)
    )


def _resolve_active_sprint_change(
    old_id: str | None,
    new_id: str | None,
) -> tuple[Any, Any, bool, bool] | None:
    """Resolve name + state of both sprint endpoints in one query.

    Returns ``None`` unless at least one endpoint is ``ACTIVE`` — a scope change
    into or out of a PLANNED/COMPLETED/CANCELLED sprint is not a live-commitment
    change (ADR-0102 §6), so it carries no accountability signal and never notifies.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState

    ids = {sid for sid in (old_id, new_id) if sid is not None}
    sprints = {
        str(s["pk"]): s for s in Sprint.objects.filter(pk__in=ids).values("pk", "name", "state")
    }
    old_sprint = sprints.get(old_id) if old_id else None
    new_sprint = sprints.get(new_id) if new_id else None
    entered_active = new_sprint is not None and new_sprint["state"] == SprintState.ACTIVE
    left_active = old_sprint is not None and old_sprint["state"] == SprintState.ACTIVE
    if not (entered_active or left_active):
        return None
    return old_sprint, new_sprint, entered_active, left_active


def _sprint_lead_recipient_ids(project_id: Any, actor_id: Any) -> list[Any]:
    """Everyone authorized to rule on this scope change, minus the actor.

    **The cohort is the set** :func:`assert_scope_gate_for_project` **authorizes —
    ``role >= ADMIN`` ∪ {Scrum Master facet} ∪ {Product Owner facet} — intersected
    with live project membership.** The two must not be allowed to drift: a person
    who can accept or reject an injected scope change and is never told one arrived
    has an authority they cannot exercise, which is worse than not having it.

    Read that intersection precisely, because it is *not* redundant against the gate
    (#3334). ``assert_scope_gate_for_project``'s facet arm goes through
    ``user_facets``, which reads the team row alone, so on the raw predicate a
    revoked member holding a live facet is still "authorized" while this cohort no
    longer notifies them. The end-to-end invariant survives only because **both**
    entry points scope to live membership before the gate is consulted —
    ``SprintScopeChangeViewSet.get_queryset`` and ``_sprint_or_404`` on the sprint
    close path both 404 a non-member — so the *reachable* authorized set and this
    cohort are equal. A third entry point that skips that scoping (a bulk action, a
    consumer, an MCP write) would re-open the gap silently, and the gate's own
    docstring, which promises it holds "even if a view forgets this class", would be
    the thing that misleads. The durable fix is a live-membership floor inside the
    gate itself; it is deliberately not in #3334's scope.

    They *did* drift (#2897). This query was ADMIN+ only, justified by a comment
    calling it "the interim stand-in until ADR-0078 PO/SM facets exist" — while the
    facets existed and were consumed 1,900 lines earlier in this same file. The
    authorized-but-unnotified set was exactly the SM and PO facet holders seated
    below role 300, which is how a Product Owner is normally seated. The notification
    whose docstring says it exists to close a PO's and an SM's hard-NOs excluded
    precisely those two people.

    The facet half reads :func:`~trueppm_api.apps.teams.services.facet_holder_user_ids`
    — the gate's own source — rather than reimplementing the team lookup here, and
    ``test_notified_set_covers_authorized_set`` pins the relationship across the whole
    role × facet matrix so a future widening of either side cannot silently split them
    again.

    ``is_deleted=False`` is load-bearing for privacy on both halves, and "both halves"
    means the *project* row on each of them (#3334). A revoked lead's
    ``ProjectMembership`` survives the soft delete with its role, so the ADMIN+ arm
    filters it here. The facet arm needs the same filter for a less obvious reason:
    the ADR-0078 §F mirror is create-only, so revoking a project membership leaves the
    mirrored ``TeamMembership`` live with its facet flags, and a team-row filter alone
    does not reach it. ``facet_holder_user_ids`` applies the project-row filter by
    default — this docstring previously claimed it "applies the same filter to the
    team row", which was true and irrelevant, and is why the leak survived review twice.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.teams.services import facet_holder_user_ids

    admin_ids = set(
        ProjectMembership.objects.filter(
            project_id=project_id, project__is_deleted=False, role__gte=Role.ADMIN, is_deleted=False
        ).values_list("user_id", flat=True)
    )
    recipients = admin_ids | facet_holder_user_ids(project_id)
    recipients.discard(actor_id)
    return list(recipients)


def _sprint_change_body(
    actor_name: str,
    task_name: str,
    old_sprint: Any,
    new_sprint: Any,
    *,
    entered_active: bool,
    left_active: bool,
) -> str:
    """Phrase the notification as a move, an add, or a remove."""
    # Narrowed to non-None in each branch (entered ⇒ new_sprint set; left ⇒ old_sprint
    # set); the local names give mypy the None-guard it can't infer from the bool flags.
    old_name = old_sprint["name"] if old_sprint is not None else None
    new_name = new_sprint["name"] if new_sprint is not None else None
    if entered_active and left_active:
        return f'{actor_name} moved "{task_name}" from sprint {old_name} to sprint {new_name}.'
    if entered_active:
        return f'{actor_name} added "{task_name}" to sprint {new_name}.'
    return f'{actor_name} removed "{task_name}" from sprint {old_name}.'


def _emit_sprint_membership_notifications(
    project_id: str,
    rows: list[tuple[Any, str, str, str]],
    task_pk: Any,
) -> None:
    """Write the inbox rows after commit.

    Best-effort: a notification write must never strand the (already committed)
    task update, so a failure here is logged and swallowed rather than raised out
    of the ``on_commit`` hook (the ADR-0232 carryover pattern).
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications_batch

    try:
        create_event_notifications_batch(
            event_type=NotificationEventType.SPRINT_MEMBERSHIP_CHANGED,
            project_id=project_id,
            rows=rows,
        )
    except Exception:
        logger.exception("notify_sprint_membership_change: emit failed for task %s", task_pk)


def project_forecast(project_id: str | uuid.UUID) -> dict[str, Any]:
    """Aggregate the project forecast read (ADR-0106 §5, #487/#860).

    Returns the velocity range (avg ± 1σ, with the per-sprint series — ADR-0104's
    privacy gate suppresses both for a below-tier reader, and is applied by the
    *caller*: this function is an ungated computation, so every view that reaches
    it must run ``can_read_signal`` / ``suppress_velocity_summary`` itself, as
    ``ProjectForecastView`` does. Missing that at one sink is #2895), the
    remaining committed backlog re-paced into a sprints-to-complete range, and the
    latest ``ForecastSnapshot`` per bound milestone.

    Uses ``story_points`` (NOT ``prioritization_score`` — scoring inputs are
    PO-private per the backlog ADR) for the remaining-work sum.
    """
    from django.db.models import Sum

    from trueppm_api.apps.projects.models import (
        ForecastSnapshot,
        Sprint,
        SprintState,
        Task,
        TaskStatus,
        TaskType,
    )

    # velocity-unfiltered-ok: raw band feeds the forecast; every view of it gates (#981).
    vel = velocity_summary_unfiltered(project_id)
    low = vel["forecast_range_low"]
    high = vel["forecast_range_high"]

    # Remaining committed backlog: incomplete, pending-excluded story points across
    # the project's not-yet-closed sprints. Re-paced by the velocity band into a
    # sprints-to-complete range (high velocity → fewer sprints, low → more).
    #
    # One aggregate over all not-closed sprints, replacing the former
    # committed_sprint_tasks() round-trip per sprint (#1012). The Task filter mirrors
    # committed_sprint_tasks() exactly (is_deleted=False, sprint_pending=False, no
    # epics) scoped
    # to the not-CANCELLED/COMPLETED sprints; Sum ignores NULL story_points — matching
    # the former ``if p is not None`` guard — and None (no matching rows) coalesces to 0.
    active_sprints = Sprint.objects.filter(project_id=project_id, is_deleted=False).exclude(
        state__in=[SprintState.COMPLETED, SprintState.CANCELLED]
    )
    remaining_points = (
        Task.objects.filter(
            sprint__in=active_sprints,
            is_deleted=False,
            sprint_pending=False,
        )
        .exclude(status=TaskStatus.COMPLETE)
        .exclude(type=TaskType.EPIC)
        .aggregate(total=Sum("story_points"))["total"]
        or 0
    )

    sprints_to_complete_low, sprints_to_complete_high = _sprints_to_complete(
        remaining_points, low, high
    )

    # Latest snapshot per bound milestone (one row each, newest taken_at). A single
    # DISTINCT ON (milestone_id) ordered by -taken_at replaces the former per-milestone
    # ``.first()`` round-trip (#1012): Postgres keeps the first row of each milestone_id
    # group, which — with taken_at descending — is the newest snapshot. A bound
    # milestone with no snapshot is naturally absent, matching the former
    # ``if latest is not None`` skip. Requires PostgreSQL DISTINCT ON (ADR tech stack).
    bound_milestone_ids = list(
        Sprint.objects.filter(project_id=project_id, is_deleted=False)
        .exclude(target_milestone_id=None)
        .values_list("target_milestone_id", flat=True)
        .distinct()
    )
    milestones: list[ForecastSnapshot] = list(
        ForecastSnapshot.objects.filter(milestone_id__in=bound_milestone_ids)
        .select_related("milestone__project")
        .order_by("milestone_id", "-taken_at")
        .distinct("milestone_id")
    )
    milestones.sort(key=lambda s: (s.cpm_finish or date.max, getattr(s.milestone, "name", "")))

    # Bridge proof card (#730): attach each milestone's immediately-prior snapshot
    # and, when it can be attributed to exactly one closed sprint, that sprint's
    # name — so the card can render "finish moved {prev} → {current} since {sprint}"
    # without a second round-trip. Two extra queries total (all-snapshots for the
    # bound milestones, ordered newest-first; the project's closed sprints), grouped
    # in Python — no per-milestone N+1.
    # Closed sprints (name + close time) for the "after sprint N" attribution.
    closed_sprints = list(
        Sprint.objects.filter(
            project_id=project_id,
            state=SprintState.COMPLETED,
            closed_at__isnull=False,
        ).values("name", "closed_at")
    )
    _attach_bridge_proof(
        milestones, _prior_snapshot_by_milestone(bound_milestone_ids), closed_sprints
    )

    return {
        "velocity": vel,
        "remaining_committed_points": remaining_points,
        "sprints_to_complete_low": sprints_to_complete_low,
        "sprints_to_complete_high": sprints_to_complete_high,
        "milestones": milestones,
    }


def _sprints_to_complete(
    remaining_points: int, low: int | None, high: int | None
) -> tuple[float | None, float | None]:
    """Re-pace the remaining backlog into a sprints-to-complete range.

    Fewer sprints when the team's pace is high; the slow tail (``low``) gives the
    pessimistic count. Rounded up — a partial sprint is still a sprint. Both are
    ``None`` without a velocity band, rather than inventing a single-point estimate.
    """
    if remaining_points <= 0 or not low or not high:
        return None, None
    import math

    return math.ceil(remaining_points / high), math.ceil(remaining_points / low)


def _prior_snapshot_by_milestone(bound_milestone_ids: list[Any]) -> dict[Any, Any]:
    """Map each bound milestone to its immediately-prior forecast snapshot.

    One query for all bound milestones ordered newest-first, grouped in Python —
    no per-milestone N+1. Index 0 of each group is the latest (matching the
    DISTINCT ON row the caller already holds); index 1 is the prior snapshot, or
    ``None`` when this is the milestone's first forecast.
    """
    from trueppm_api.apps.projects.models import ForecastSnapshot

    if not bound_milestone_ids:
        return {}

    grouped: dict[Any, list[ForecastSnapshot]] = {}
    for snap in (
        ForecastSnapshot.objects.filter(milestone_id__in=bound_milestone_ids)
        .order_by("milestone_id", "-taken_at")
        .only(
            "milestone_id",
            "taken_at",
            "cpm_finish",
            "cpm_finish_at_day_start",
            "p50",
            "p80",
            "velocity_low",
            "velocity_high",
            "basis",
            "confidence",
        )
    ):
        grouped.setdefault(snap.milestone_id, []).append(snap)
    return {ms_id: (snaps[1] if len(snaps) > 1 else None) for ms_id, snaps in grouped.items()}


def _attach_bridge_proof(
    milestones: list[Any],
    prior_by_ms: dict[Any, Any],
    closed_sprints: list[Any],
) -> None:
    """Attach each milestone's prior snapshot and attributed sprint name (#730).

    Lets the proof card render "finish moved {prev} → {current} since {sprint}"
    without a second round-trip. A snapshot is tied to a sprint close only when
    EXACTLY ONE completed sprint closed in the ``(prior.taken_at, latest.taken_at]``
    window: ``ForecastSnapshot`` has no sprint FK, so an interleaved manual refresh
    or an ambiguous multi-close window honestly degrades to "since the last
    forecast" client-side rather than naming a sprint it cannot prove.
    """
    cal_cache: list[Any] = []

    def calendar_for() -> Any:
        # Loaded once, and only when some milestone's finish actually differs.
        if not cal_cache:
            cal_cache.append(_project_sched_calendar(milestones[0].project_id))
        return cal_cache[0]

    for latest in milestones:
        prev = prior_by_ms.get(latest.milestone_id)
        # Plain attributes read back by ForecastSnapshotSerializer (not model fields).
        latest.previous = prev
        # The card's "+Nd later" chip, measured in working time (#4178) so a finish
        # that only hops a weekend reads as unmoved.
        latest.cpm_finish_shift_days = (
            snapshot_finish_shift_days(prev, latest, calendar_for) if prev is not None else None
        )
        latest.previous_sprint_name = (
            _attributed_sprint_name(prev, latest, closed_sprints) if prev is not None else None
        )


def _attributed_sprint_name(prev: Any, latest: Any, closed_sprints: list[Any]) -> str | None:
    """The single sprint that closed between two snapshots, or ``None`` if ambiguous."""
    window = [
        c["name"]
        for c in closed_sprints
        if c["closed_at"] is not None and prev.taken_at < c["closed_at"] <= latest.taken_at
    ]
    return window[0] if len(window) == 1 else None


def _typical_sprint_length_days(project_id: str | uuid.UUID, default: int = 14) -> int:
    """The team's typical sprint length in calendar days, for pacing forecasts.

    Derived from the most recent dated sprint's span; falls back to a fortnight
    when the project has no usable sprint dates yet.
    """
    from trueppm_api.apps.projects.models import Sprint

    sprint = (
        Sprint.objects.filter(project_id=project_id, is_deleted=False)
        .exclude(start_date__isnull=True)
        .exclude(finish_date__isnull=True)
        .order_by("-start_date", "id")
        .first()
    )
    if sprint is None:
        return default
    # Inclusive of both endpoints, like every other sprint-span site (#3126).
    span = (sprint.finish_date - sprint.start_date).days + 1
    return span if span > 0 else default


# Cells (runs x horizon) per bootstrap draw block — the same bound, and therefore
# the same row-major stream order, as the scheduler's ``_sample_velocity_durations``:
# drawing whole-row blocks consumes the seeded stream exactly as one full
# ``(runs, horizon)`` matrix would, while peak memory stays ~20 MB at any horizon.
_BOOTSTRAP_CHUNK_CELLS = 2_500_000


def _bootstrap_horizon(target: float, mean: float) -> int:
    """Per-run period horizon of a bootstrap burn-down (#2645).

    The one formula both API samplers use, and the scheduler's velocity sampler too:
    ~4x the mean-pace period count plus a floor, capped at the scheduler's own
    :data:`trueppm_scheduler.MAX_VELOCITY_SPRINTS` (imported, not restated, so the
    two cannot drift: the API once capped at a literal 2000 while the library
    capped at 10,000). A run that has not burned down by the horizon is clamped to
    it, which the samplers report as saturation (#2469).
    """
    import numpy as np
    from trueppm_scheduler import MAX_VELOCITY_SPRINTS

    return min(int(np.ceil(target / mean)) * 4 + 10, MAX_VELOCITY_SPRINTS)


class _BootstrapCounts(NamedTuple):
    """Periods-to-completion per run, and how many runs the horizon clamped."""

    counts: Any
    saturated_runs: int


def _bootstrap_periods_to_completion(
    observations: Any, target: float, n: int, rng: Any, *, rtol: float
) -> _BootstrapCounts:
    """Bootstrap periods needed to burn down ``target`` from per-period ``observations``.

    For each of ``n`` runs, draw observations with replacement and count the periods
    until the running total reaches ``target * rtol``; a run that never reaches it
    by :func:`_bootstrap_horizon` counts as the horizon and is reported in
    ``saturated_runs``, because its count is a lower bound rather than an estimate
    (#2469). ``observations`` must have a positive mean.
    """
    import numpy as np

    horizon = _bootstrap_horizon(target, float(observations.mean()))
    counts = np.empty(n, dtype=np.int64)
    saturated = 0
    chunk_rows = max(1, _BOOTSTRAP_CHUNK_CELLS // horizon)
    for lo in range(0, n, chunk_rows):
        rows = min(chunk_rows, n - lo)
        draws = rng.choice(observations, size=(rows, horizon), replace=True)
        reached = np.cumsum(draws, axis=1) >= target * rtol
        burned_down = reached.any(axis=1)
        counts[lo : lo + rows] = np.where(burned_down, reached.argmax(axis=1) + 1, horizon)
        saturated += int(np.count_nonzero(~burned_down))
    return _BootstrapCounts(counts.astype(np.float64), saturated)


def _sample_backlog_sprint_counts(
    remaining_points: float,
    velocity_samples: list[float],
    runs: int,
    seed: int,
) -> _BootstrapCounts | None:
    """Bootstrap sprint-count-to-completion from team velocity (#487).

    Throughput Monte Carlo: for each run, bootstrap-sample completed-points-per-
    sprint observations with replacement, accumulate, and count the sprints needed
    to reach ``remaining_points``. It matches the scheduler's
    ``_sample_velocity_durations`` at ``sprint_length_days=1`` run for run under a
    shared seed — same observation filter, horizon (:func:`_bootstrap_horizon`),
    reach tolerance and stream order — and
    ``tests/apps/projects/test_velocity_sampler_conformance.py`` enforces that
    (#2645). It stays API-local and calendar-free rather than calling the
    scheduler's private primitive, since sprint_forecast is a Django-layer read.

    A zero-point sprint is a real observation — the team ran the sprint and delivered
    nothing — and is bootstrapped like any other (#4535); ``exclude_from_velocity`` is
    the one intentional exclusion, applied upstream. Dropping zeros here forecast a
    ``[20, 0, 0, 0]`` team (mean 5) exactly like a ``[20]`` team (mean 20).

    Returns ``None`` (no usable signal) when there is no observation, every
    observation is zero (no pace to project — sprints-to-completion is unbounded), or
    ``remaining_points`` is non-positive; a single observation yields a constant
    (degenerate) distribution, which is honest — one observation cannot express
    variance. Otherwise returns the per-run counts and how many runs the horizon
    clamped (#2469).
    """
    import numpy as np

    observations = np.asarray(
        [s for s in velocity_samples if s is not None and s >= 0], dtype=float
    )
    if remaining_points <= 0 or observations.size == 0:
        return None
    if float(observations.mean()) <= 0:
        return None
    # Relative tolerance: float accumulation can land an ulp short of an exact target (#4699).
    return _bootstrap_periods_to_completion(
        observations, remaining_points, runs, np.random.default_rng(seed), rtol=1.0 - 1e-12
    )


def _prefers_throughput_forecast(
    project_id: str | uuid.UUID, *, velocity_sample_count: int
) -> bool:
    """Whether a project's delivery forecast should use throughput, not velocity.

    A continuous-flow team forecasts from item throughput (ADR-0130 D3) when:

    - it has no usable velocity signal (< 2 closed eligible sprints — the old
      ``warming_up`` dead-end), OR
    - its board predominantly runs in kanban delivery mode (a deliberate
      flow-without-sprints choice), even if a few sprints happen to have closed.

    ``delivery_mode`` lives on ``Task`` (not ``Project`` — ADR-0036), so "kanban
    project" is read as: a non-deleted task delivery-mode majority of kanban among
    tasks that declare a mode. A project with no velocity is always routed to flow.
    """
    if velocity_sample_count < 2:
        return True
    from django.db.models import Count

    from trueppm_api.apps.projects.models import DeliveryMode, Task

    mode_counts = dict(
        Task.objects.filter(project_id=project_id, is_deleted=False)
        .values_list("delivery_mode")
        .annotate(n=Count("id"))
        .values_list("delivery_mode", "n")
    )
    total_moded = sum(mode_counts.values())
    if total_moded == 0:
        return False
    kanban = mode_counts.get(DeliveryMode.KANBAN, 0)
    return kanban * 2 > total_moded


def sprint_forecast(
    project_id: str | uuid.UUID,
    *,
    runs: int = 1000,
    seed: int = 0xC0FFEE,
) -> dict[str, Any]:
    """Computed-on-read unified backlog delivery forecast (#487, ADR-0130 D3 #1161).

    Answers "when is the backlog done?" without a spreadsheet, from whichever input
    basis fits the team (ADR-0130 D3):

    - **velocity** (default): reuses :func:`project_forecast`'s velocity series and
      remaining committed *points*, runs ``runs`` velocity-bootstrap simulations
      (:func:`_sample_backlog_sprint_counts`), and returns P50/P80/P95 sprint counts
      paced onto the calendar at the team's typical sprint length.
    - **throughput**: for a continuous-flow / kanban team — no closed sprints, or a
      kanban-mode board — delegates to :func:`throughput_forecast`, a count-based
      Monte Carlo over the weekly throughput series. ``forecast_basis`` discriminates
      the two so a consumer never compares them unknowingly.

    Both bases are real Monte Carlo distributions, so P50/P80/P95 percentile
    vocabulary is honest here (web-rule 166). There is **no persisted model** — the
    velocity result is cached for an hour keyed on the inputs, so a sprint close busts
    the cache naturally. A fixed seed makes the same inputs reproducible, which both
    the cache and the tests rely on.

    The signal-privacy gate (ADR-0104 / ADR-0130 D4) is applied by the *view*,
    mirroring ``/forecast/`` — every velocity/throughput-derived field is suppressed
    for a below-tier reader at the sink (the forecast dates themselves follow the
    velocity precedent: schedule confidence stays, the underlying series does not).
    """
    from datetime import timedelta

    from django.core.cache import cache
    from django.utils import timezone

    # velocity-unfiltered-ok: sprint_forecast is gated by its view (ProjectSprintForecastView).
    data = project_forecast(project_id)
    vel = data["velocity"]
    remaining = data["remaining_committed_points"] or 0
    # A zero-point sprint is an observation (#4535): test for ``None``, not
    # truthiness, or a lean sprint silently drops out of the bootstrap population.
    samples = [
        float(s["completed_points"])
        for s in vel["sprints"]
        if not s.get("exclude_from_velocity") and s.get("completed_points") is not None
    ]
    sprint_length = _typical_sprint_length_days(project_id)
    # An all-zero point history carries no pace to forecast from, so it counts as
    # "no velocity signal": it routes to the throughput basis (below) instead of
    # dead-ending in ``warming_up`` on the velocity path, and it reports
    # ``sample_count`` 0 — not the raw closed-sprint count, which would read as
    # "3 sprints closed, still warming up" in the forecast widget.
    velocity_sample_count = len(samples) if any(s > 0 for s in samples) else 0

    base: dict[str, Any] = {
        "remaining_points": remaining,
        # remaining_count is the throughput-path equivalent of remaining_points
        # (ADR-0130 D3). It is null on the velocity path — that path forecasts in
        # points, not item counts — so a consumer always reads the figure matching
        # the basis it was handed.
        "remaining_count": None,
        "sample_count": velocity_sample_count,
        "p50_sprints": None,
        "p80_sprints": None,
        "p50_date": None,
        "p80_date": None,
        "p95_date": None,
        # ``basis`` is kept as the legacy "monte_carlo" constant: existing web/MCP
        # consumers branch on that literal (VelocityForecastLine, SprintForecastWidget,
        # useSprints). ``forecast_basis`` is the new ADR-0130 D3 input discriminator
        # ("velocity" | "throughput") so a consumer never compares a throughput
        # forecast to a velocity forecast unknowingly without breaking the old field.
        "basis": "monte_carlo",
        "forecast_basis": "velocity",
        "velocity_suppressed": False,
        # Whether any simulated run hit the bootstrap horizon (#2469): then the
        # upper percentiles are lower bounds. ``None`` until there is a forecast.
        "horizon_saturated": None,
    }
    # Route to the throughput (flow) forecast for a continuous-flow team: either a
    # board that predominantly runs in kanban delivery mode, or one with no usable
    # velocity signal (< 2 closed eligible sprints) that never closes sprints. The
    # flow path is count-based and returns its own basis/status (ADR-0130 D3),
    # replacing the old "warming_up forever" dead-end with a real forecast or an
    # honest "insufficient_flow_history".
    if _prefers_throughput_forecast(project_id, velocity_sample_count=velocity_sample_count):
        flow = throughput_forecast(project_id, runs=runs, seed=seed)
        if flow is not None:
            return flow
        # No throughput either (no completed-task history) → genuine warm-up.
        base["status"] = "warming_up"
        return base

    # Warm-up: need a real backlog and a usable sprint length — a single observation
    # cannot express the velocity variance this forecast is built on.
    if remaining <= 0 or sprint_length <= 0:
        base["status"] = "warming_up"
        return base

    # v2: the payload gained ``horizon_saturated`` (#2469), which a v1 entry lacks.
    key = f"sprint_forecast:v2:{project_id}:{remaining}:{sprint_length}:{hash(tuple(samples))}"
    cached: dict[str, Any] | None = cache.get(key)
    if cached is not None:
        return cached

    sampled = _sample_backlog_sprint_counts(float(remaining), samples, runs=runs, seed=seed)
    if sampled is None:
        base["status"] = "warming_up"
        return base
    counts = sampled.counts

    import numpy as np

    today = timezone.localdate(timezone=_project_zone_by_id(project_id))
    p50_sprints = int(np.ceil(float(np.percentile(counts, 50))))
    p80_sprints = int(np.ceil(float(np.percentile(counts, 80))))
    # Pace the continuous percentile (not the rounded sprint count) onto the
    # calendar so the P80/P95 dates land strictly after P50.
    p50_days = round(float(np.percentile(counts, 50)) * sprint_length)
    p80_days = round(float(np.percentile(counts, 80)) * sprint_length)
    p95_days = round(float(np.percentile(counts, 95)) * sprint_length)
    result = {
        **base,
        "status": "ready",
        "p50_sprints": p50_sprints,
        "p80_sprints": p80_sprints,
        "p50_date": (today + timedelta(days=p50_days)).isoformat(),
        "p80_date": (today + timedelta(days=p80_days)).isoformat(),
        "p95_date": (today + timedelta(days=p95_days)).isoformat(),
        "horizon_saturated": sampled.saturated_runs > 0,
    }
    cache.set(key, result, 3600)
    return result


# ---------------------------------------------------------------------------
# Flow analytics — cycle/lead time, CFD, throughput (ADR-0130 D1, #1072)
# ---------------------------------------------------------------------------

# The five canonical board statuses, in board order. ON_HOLD is a legacy value
# folded into BACKLOG (ADR-0039) so the CFD has exactly these five buckets. Keyed
# by RAW status strings throughout — never TaskStatus.choices on a serializer
# field — so drf-spectacular never emits a TaskStatusEnum component (the known
# enum-name-collision regression class; project_drf_enum_name_collision).
FLOW_CANONICAL_STATUSES = ("BACKLOG", "NOT_STARTED", "IN_PROGRESS", "REVIEW", "COMPLETE")

# Remaining-backlog statuses for the throughput forecast: everything not yet done.
_FLOW_REMAINING_STATUSES = ("BACKLOG", "NOT_STARTED", "IN_PROGRESS", "REVIEW")

# A flow team needs at least this many non-zero throughput weeks before a
# count-based forecast is honest — fewer cannot express the weekly variance the
# bootstrap is built on. Mirrors the velocity-path "≥2 closed sprints" warm-up
# rule (ADR-0130 D3).
MIN_THROUGHPUT_WEEKS = 4

# Hard cap on the flow-metrics window so a caller can't ask for an unbounded
# history replay (perf gate). 90 d is the default and the django-simple-history
# retention horizon anyway.
MAX_FLOW_WINDOW_DAYS = 365


def annotate_wip_breach(
    project_id: str | uuid.UUID, columns: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Annotate each board column with its live count and WIP-breach verdict (D2, #1071).

    Returns a *copy* of ``columns`` where each entry gains:

    - ``current_count``: live count of non-deleted tasks whose status maps to that
      column (ON_HOLD folds into BACKLOG, ADR-0039).
    - ``breach``: ``"ok"`` | ``"at"`` | ``"over"`` when the column has a ``wip_limit``,
      else ``None`` (no limit set).

    Each configured lane (#2967) gains the same two keys, scoped to the lane. A
    card whose ``board_lane`` no longer names a configured lane counts toward the
    column's **first** lane — the same resolution the board renders, so the badge
    and the cards under it can never disagree.

    Counts come from **one** grouped query (``values("status", "board_lane")``) — no
    per-column and no per-lane query (perf-check gate). The verdict is **passive**: it
    is current board state, not a historical performance signal, so it is visible to all
    project members and the API still does not reject breaching mutations (ADR-0039 /
    ADR-0130 D2).
    """
    from django.db.models import Count

    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.projects.program_rollup import task_is_phase_expr

    # Phases are containers, not cards (#3531): a phase now stores a derived status, so
    # leaving it in would count the container as WIP beside its own leaves.
    raw_counts = (
        Task.objects.filter(project_id=project_id, is_deleted=False)
        .annotate(_wip_is_phase=task_is_phase_expr())
        .filter(_wip_is_phase=False)
        .values_list("status", "board_lane")
        .annotate(n=Count("id"))
        .values_list("status", "board_lane", "n")
    )
    # Fold every status into its canonical column bucket (ON_HOLD → BACKLOG) so a
    # legacy row still counts toward the right column.
    folded_counts: dict[str, int] = dict.fromkeys(FLOW_CANONICAL_STATUSES, 0)
    lane_counts: dict[tuple[str, str], int] = {}
    for raw_status, raw_lane, n in raw_counts:
        bucket = _fold_status(raw_status)
        if bucket is None:
            continue
        folded_counts[bucket] += n
        lane_counts[(bucket, raw_lane or "")] = lane_counts.get((bucket, raw_lane or ""), 0) + n

    annotated: list[dict[str, Any]] = []
    for col in columns:
        status_key = str(col.get("status") or "")
        count = folded_counts.get(status_key, 0)
        annotated.append(
            {
                **col,
                "current_count": count,
                "breach": _wip_breach(count, col.get("wip_limit")),
                "lanes": _annotate_lane_breach(status_key, col.get("lanes") or [], lane_counts),
            }
        )
    return annotated


def _wip_breach(count: int, limit: Any) -> str | None:
    """Three-band WIP verdict, or None when the column/lane sets no limit."""
    if limit is None:
        return None
    if count > limit:
        return "over"
    if count == limit:
        return "at"
    return "ok"


def _annotate_lane_breach(
    status_key: str,
    lanes: list[dict[str, Any]],
    lane_counts: dict[tuple[str, str], int],
) -> list[dict[str, Any]]:
    """Attach a live count + WIP verdict to each configured lane of one column.

    Everything the column holds that does not name a *currently configured* lane —
    the empty default, and any key left behind by a deleted lane — lands on the
    first lane. Resolving here rather than rewriting task rows is deliberate: a
    bulk ``UPDATE`` on lane deletion would bypass the ``server_version`` bump that
    every synced write depends on, and the orphan is harmless as long as exactly
    one reader owns where it goes.
    """
    if not lanes:
        return []
    configured = {lane.get("key") for lane in lanes}
    unassigned = sum(
        n
        for (status, lane_key), n in lane_counts.items()
        if status == status_key and lane_key not in configured
    )
    out: list[dict[str, Any]] = []
    for index, lane in enumerate(lanes):
        count = lane_counts.get((status_key, str(lane.get("key") or "")), 0)
        if index == 0:
            count += unassigned
        out.append(
            {**lane, "current_count": count, "breach": _wip_breach(count, lane.get("wip_limit"))}
        )
    return out


def _fold_status(raw: str | None) -> str | None:
    """Fold the legacy ON_HOLD status into BACKLOG; pass through canonical values.

    Returns None for an unknown/empty status so the caller can skip it rather than
    invent a sixth CFD bucket.
    """
    if raw == "ON_HOLD":
        return "BACKLOG"
    if raw in FLOW_CANONICAL_STATUSES:
        return raw
    return None


def _weekly_throughput(
    completions: list[date],
    *,
    since: date,
    until: date,
) -> list[dict[str, Any]]:
    """Bucket completion dates into ISO-week throughput counts (ADR-0130 D1).

    Every ISO-Monday-anchored week intersecting ``[since, until]`` gets a row
    (zero-filled), so the series is dense and the forecast can count non-zero weeks
    honestly. ``week_start`` is the ISO Monday (``date.isoformat``); ``completed_count``
    is the number of tasks that reached COMPLETE in that week. This is the input
    series :func:`throughput_forecast` consumes — factored out so the two never drift.
    """
    by_week: dict[date, int] = {}
    # Anchor the window start to its ISO Monday so the dense grid lines up with the
    # week each completion is bucketed into.
    first_monday = since - timedelta(days=since.weekday())
    cur = first_monday
    while cur <= until:
        by_week[cur] = 0
        cur += timedelta(days=7)
    for d in completions:
        monday = d - timedelta(days=d.weekday())
        if monday in by_week:
            by_week[monday] += 1
    return [
        {"week_start": monday.isoformat(), "completed_count": count}
        for monday, count in sorted(by_week.items())
    ]


def flow_metrics(project_id: str | uuid.UUID, *, window_days: int = 90) -> dict[str, Any]:
    """Methodology-neutral flow analytics for a project (ADR-0130 D1, #1072).

    Computed-on-read from the ``HistoricalTask`` table (the same replay
    ``burn_series`` / ``sprint_daily_delta`` use): one query for the project's full trail up to the
    window end (not bounded below, see the note in the body), ordered by
    ``(id, history_date)``, then per-task diffs in Python — no per-task subqueries.

    Returns:
        A dict with:

        - ``cycle_time`` / ``lead_time``: ``{p50, p80, p95}`` day counts over tasks
          that reached COMPLETE in the window. Cycle time runs from the first
          transition *into* ``IN_PROGRESS`` to the ``COMPLETE`` transition (fallback
          ``actual_finish``); lead time from the earliest history row (board entry —
          Task has no ``created_at``) to ``COMPLETE``. Empty distributions when no
          task completed in the window.
        - ``cfd``: daily ``{date, counts:{<status>: n}}`` across the window,
          reconstructed from history (``ON_HOLD`` folded into ``BACKLOG``).
        - ``throughput``: weekly ``{week_start, completed_count}`` (ISO Monday).
        - ``data_integrity``: aggregate-only advisory counts
          (``bulk_moved_count``, ``backdated_count``, ``missing_transition_count``)
          so a consumer can caveat the numbers — **never per-person** (Priya).
        - ``window_days`` / ``since`` / ``until``: the resolved window.
        - ``flow_metrics_suppressed``: always False here; the view flips it for a
          below-audience reader via :func:`suppress_flow_metrics`.

    The historical distributions are team-private (ADR-0130 D4): the view gates them
    under the ``flow_metrics`` signal and empties the arrays for a below-tier reader.
    """

    from trueppm_api.apps.projects.models import Task

    HistoricalTask = Task.history.model

    window_days = max(1, min(int(window_days), MAX_FLOW_WINDOW_DAYS))
    # Window end and timestamp bucketing share one clock, or an evening completion west
    # of the server falls outside the window it happened in.
    tz = _project_zone_by_id(project_id)
    until_date = timezone.localdate(timezone=tz)
    since_date = until_date - timedelta(days=window_days - 1)
    window_start = datetime.combine(since_date, datetime.min.time(), tzinfo=tz)
    window_end = datetime.combine(until_date, datetime.max.time(), tzinfo=tz)

    # Deliberately NOT bounded below (#3579), unlike burn and the throughput forecast:
    # cycle time starts at the first-ever IN_PROGRESS row, lead time at the earliest row
    # (board entry), and the data_integrity scan compares history_id across a task's whole
    # trail. A single carry-in row per task cannot answer any of those, so narrowing this
    # read would change the numbers, not just the cost.
    #
    # One query for the full trail: every history row up to the window end, oldest-first per
    # task so each row can be diffed against its predecessor (which may pre-date the
    # window — needed to detect the IN_PROGRESS entry and board-entry time).
    # Ordered by (id, history_date) for the replay (CFD + cycle/lead), exactly like
    # burn_series. ``history_id`` (the insertion-sequence pk) rides along so the
    # data_integrity scan can detect backdated rows: within date order, a non-monotonic
    # history_id means a later-inserted row was stamped earlier than an earlier one.
    rows = list(
        HistoricalTask.objects.filter(
            project_id=project_id,
            history_date__lte=window_end,
        )
        .order_by("id", "history_date")
        .values(
            "id",
            "history_id",
            "history_date",
            "history_type",
            "status",
            "actual_finish",
            "is_deleted",
        )
    )

    by_task: dict[Any, list[dict[str, Any]]] = {}
    for row in rows:
        by_task.setdefault(row["id"], []).append(row)

    timings, integrity = _flow_timings(by_task, window_start, window_end, tz)

    completions = [
        r["history_date"].astimezone(tz).date()
        for task_rows in by_task.values()
        for r in _completion_rows(task_rows, window_start, window_end)
    ]

    return {
        "window_days": window_days,
        "since": since_date.isoformat(),
        "until": until_date.isoformat(),
        "cycle_time": _percentiles(timings["cycle"]),
        "lead_time": _percentiles(timings["lead"]),
        "cfd": _cumulative_flow(by_task, since_date, until_date, tz),
        "throughput": _weekly_throughput(completions, since=since_date, until=until_date),
        "data_integrity": integrity,
        "flow_metrics_suppressed": False,
    }


def _percentiles(values: list[float]) -> dict[str, int | None]:
    """p50/p80/p95 in whole days, or all-``None`` for an empty distribution."""
    import numpy as np

    if not values:
        return {"p50": None, "p80": None, "p95": None}
    arr = np.asarray(values, dtype=float)
    return {
        "p50": round(float(np.percentile(arr, 50))),
        "p80": round(float(np.percentile(arr, 80))),
        "p95": round(float(np.percentile(arr, 95))),
    }


def _task_flow_timing(
    task_rows: list[dict[str, Any]],
    window_start: datetime,
    window_end: datetime,
    tz: Any,
) -> dict[str, Any]:
    """Replay one task's history into its cycle/lead times and integrity flags.

    Returns ``backdated``, and — only when the task transitioned into COMPLETE
    in-window — ``lead``, plus either ``cycle`` or a ``bulk_moved`` /
    ``missing_transition`` flag explaining why cycle time could not be derived.
    """
    first_in_progress: datetime | None = None
    completed_at: datetime | None = None
    prev_status: str | None = None
    prev_history_id: int | None = None
    board_entry: datetime = task_rows[0]["history_date"]
    actual_finish_at_complete: date | None = None
    backdated = False

    for r in task_rows:
        status = r["status"]
        hist_date = r["history_date"]
        # Backdated edit: rows are date-ordered, so a later-inserted row (larger
        # history_id) appearing before an earlier-inserted one means a row was
        # stamped earlier than its true insertion time (clock skew / manual
        # backfill). Flag the task once — its replay ordering can't be trusted.
        hid = r["history_id"]
        if prev_history_id is not None and hid < prev_history_id:
            backdated = True
        if first_in_progress is None and status == "IN_PROGRESS":
            first_in_progress = hist_date
        # Only count the *transition* into COMPLETE that happened in-window.
        if (
            status == "COMPLETE"
            and prev_status != "COMPLETE"
            and window_start <= hist_date <= window_end
        ):
            completed_at = hist_date
            actual_finish_at_complete = r["actual_finish"]
        prev_status = status
        prev_history_id = hid

    timing: dict[str, Any] = {"backdated": backdated}
    if completed_at is None:
        return timing  # task did not reach COMPLETE in the window

    # Lead time: board entry → completion. Always available for a completed task.
    timing["lead"] = max(0.0, (completed_at - board_entry).total_seconds() / 86400.0)

    # Cycle time: first IN_PROGRESS entry → completion. Fallback to actual_finish
    # when the card never recorded an IN_PROGRESS row (bulk move / direct jump):
    # treat actual_finish as the start-of-work proxy. If neither exists the task
    # is missing the transition the cycle-time math needs.
    if first_in_progress is not None and first_in_progress <= completed_at:
        timing["cycle"] = (completed_at - first_in_progress).total_seconds() / 86400.0
    elif actual_finish_at_complete is not None:
        start_dt = datetime.combine(actual_finish_at_complete, datetime.min.time(), tzinfo=tz)
        timing["cycle"] = max(0.0, (completed_at - start_dt).total_seconds() / 86400.0)
        timing["bulk_moved"] = True  # jumped to COMPLETE without an IN_PROGRESS row
    else:
        timing["missing_transition"] = True
    return timing


def _flow_timings(
    by_task: dict[Any, list[dict[str, Any]]],
    window_start: datetime,
    window_end: datetime,
    tz: Any,
) -> tuple[dict[str, list[float]], dict[str, int]]:
    """Accumulate every task's cycle/lead times and the aggregate integrity counts.

    ``data_integrity`` is aggregate-only by design (ADR-0130) — **never per-person**
    — so a consumer can caveat the numbers without the figures becoming a report card.
    """
    cycle: list[float] = []
    lead: list[float] = []
    integrity = {"bulk_moved_count": 0, "backdated_count": 0, "missing_transition_count": 0}

    for task_rows in by_task.values():
        timing = _task_flow_timing(task_rows, window_start, window_end, tz)
        if timing["backdated"]:
            integrity["backdated_count"] += 1
        if "lead" not in timing:
            continue
        lead.append(timing["lead"])
        if "cycle" in timing:
            cycle.append(timing["cycle"])
        if timing.get("bulk_moved"):
            integrity["bulk_moved_count"] += 1
        if timing.get("missing_transition"):
            integrity["missing_transition_count"] += 1

    return {"cycle": cycle, "lead": lead}, integrity


def _cumulative_flow(
    by_task: dict[Any, list[dict[str, Any]]], since_date: date, until_date: date, tz: Any
) -> list[dict[str, Any]]:
    """Daily per-status counts across the window (the CFD).

    For each day, each task contributes its latest state at or before end-of-day —
    mirroring ``burn_series``' replay. Rows are oldest-first, so one scan per day
    keeping the last applicable row suffices.
    """
    return [
        {
            "date": day.isoformat(),
            "counts": _status_counts_at(
                by_task, datetime.combine(day, datetime.max.time(), tzinfo=tz)
            ),
        }
        for day in _date_range_inclusive(since_date, until_date)
    ]


def _status_counts_at(
    by_task: dict[Any, list[dict[str, Any]]], end_of_day: datetime
) -> dict[str, int]:
    """Fold every task's state as of ``end_of_day`` into per-status counts."""
    counts = dict.fromkeys(FLOW_CANONICAL_STATUSES, 0)
    for task_rows in by_task.values():
        state = _state_as_of(task_rows, end_of_day)
        if state is None:
            continue
        folded = _fold_status(state["status"])
        if folded is not None:
            counts[folded] += 1
    return counts


def _state_as_of(task_rows: list[dict[str, Any]], end_of_day: datetime) -> dict[str, Any] | None:
    """The task's latest history row at or before ``end_of_day``.

    Rows are oldest-first, so one scan keeping the last applicable row suffices.
    Returns ``None`` when the task did not exist — or had been deleted — that day.
    """
    state: dict[str, Any] | None = None
    for r in task_rows:
        if r["history_date"] <= end_of_day:
            state = r
        else:
            break
    if state is None or state["history_type"] == "-" or state.get("is_deleted"):
        return None
    return state


def _completion_rows(
    task_rows: list[dict[str, Any]],
    window_start: datetime,
    window_end: datetime,
) -> list[dict[str, Any]]:
    """Yield the history rows where a task *transitions into* COMPLETE in-window.

    A task can re-open and re-complete; each genuine transition into COMPLETE inside
    the window is one throughput event. Edits while already COMPLETE are not counted.
    """
    out: list[dict[str, Any]] = []
    prev_status: str | None = None
    for r in task_rows:
        if (
            r["status"] == "COMPLETE"
            and prev_status != "COMPLETE"
            and window_start <= r["history_date"] <= window_end
        ):
            out.append(r)
        prev_status = r["status"]
    return out


def _project_weekly_throughput(
    project_id: str | uuid.UUID, *, window_days: int
) -> tuple[list[dict[str, Any]], date]:
    """Compute the weekly throughput series for the forecast (ADR-0130 D3).

    Reuses :func:`flow_metrics`' throughput factoring without rebuilding the CFD —
    the forecast only needs the weekly completion counts and the window start. Two
    bounded history queries (window + carry-in).
    """
    # Cap defensively, matching flow_metrics(): the only current caller hardcodes 90,
    # but an unbounded window would scan the full retained history.
    window_days = max(1, min(int(window_days), MAX_FLOW_WINDOW_DAYS))
    # Window end and timestamp bucketing share one clock, or an evening completion west
    # of the server falls outside the window it happened in.
    tz = _project_zone_by_id(project_id)
    until_date = timezone.localdate(timezone=tz)
    since_date = until_date - timedelta(days=window_days - 1)
    window_start = datetime.combine(since_date, datetime.min.time(), tzinfo=tz)
    window_end = datetime.combine(until_date, datetime.max.time(), tzinfo=tz)

    # Window rows plus a per-task carry-in: _completion_rows only needs the status of the
    # row *preceding* the window to tell a transition into COMPLETE from an edit while
    # already COMPLETE, and the carry-in is exactly that row (#3579).
    by_task = _windowed_history_by_task(
        project_id, window_start, window_end, ("status",), newest_first=False
    )

    completions = [
        r["history_date"].astimezone(tz).date()
        for task_rows in by_task.values()
        for r in _completion_rows(task_rows, window_start, window_end)
    ]
    return _weekly_throughput(completions, since=since_date, until=until_date), since_date


def _sample_throughput_counts(
    weekly_throughput: list[int],
    remaining_count: float,
    n: int,
    rng: Any,
) -> _BootstrapCounts | None:
    """Bootstrap weeks-to-completion from a weekly throughput series (ADR-0130 D3).

    Count-based Monte Carlo, the item-count analogue of
    :func:`_sample_backlog_sprint_counts`: for each of ``n`` runs, bootstrap-sample
    completed-items-per-week observations with replacement, accumulate, and count the
    weeks needed to clear ``remaining_count`` items. The ``rng`` is a seeded
    ``np.random.Generator`` so a given window yields a stable distribution within a
    request (idempotent reads, ADR-0130 §DE).

    Zero-throughput weeks are real observations and are bootstrapped, so a team that
    finishes 4 items in one week out of four forecasts at ~1/week, not 4/week (the same
    "zero is data" principle as the velocity sampler, #4535). The one exception is the
    *leading* run of zero weeks: the series is a fixed, zero-filled calendar window that
    is not trimmed to the project's start, so weeks before the first completion are
    artifacts of the window, not evidence of a slow team, and counting them would
    penalize every young project. Interior and trailing zeros are kept.

    Returns ``None`` when every week is zero (no pace to project — the horizon would be
    unbounded) or ``remaining_count`` is non-positive; a single positive week yields a
    degenerate (constant) distribution, which is honest — one observation cannot
    express variance.

    Trailing zero weeks are kept as genuine stalls. That includes the in-progress
    current week: :func:`_weekly_throughput` zero-fills up to today, so early in a
    week the last bucket is a partial, near-zero week and can bias the forecast
    slightly slow until the week fills in.
    """
    import numpy as np

    first_active = next((i for i, w in enumerate(weekly_throughput) if w and w > 0), None)
    if remaining_count <= 0 or first_active is None:
        return None
    observations = np.asarray(
        [max(w or 0, 0) for w in weekly_throughput[first_active:]], dtype=float
    )
    # The horizon is the velocity sampler's (_bootstrap_horizon, #2645). No float
    # tolerance here (cf. _sample_backlog_sprint_counts, #4699): weekly throughput is
    # integer completion counts, so the cumsum is exact.
    return _bootstrap_periods_to_completion(observations, remaining_count, n, rng, rtol=1.0)


def throughput_forecast(
    project_id: str | uuid.UUID,
    *,
    window_days: int = 90,
    runs: int = 1000,
    seed: int = 0xF10C0DE,
) -> dict[str, Any] | None:
    """Count-based delivery forecast for a continuous-flow team (ADR-0130 D3, #1161).

    The flow-team analogue of the velocity Monte Carlo: forecasts P50/P80/P95
    completion *dates* for the remaining backlog item count from the weekly
    throughput series, requiring no sprints, story points, or Scrum cadence.

    Remaining backlog count = non-deleted tasks whose status is one of
    BACKLOG/NOT_STARTED/IN_PROGRESS/REVIEW (COMPLETE excluded). The bootstrap uses a
    deterministically-seeded ``np.random.Generator`` so identical windows yield an
    identical distribution within a request.

    Returns:
        The unified delivery-forecast dict (``basis:"monte_carlo"``,
        ``forecast_basis:"throughput"``, ``remaining_count``, ``p50/p80/p95_date``,
        ``sample_count`` = the number of non-zero throughput weeks, not the size of the
        bootstrap population, which also includes interior zero weeks). ``status`` is
        ``"ready"`` with
        ≥ :data:`MIN_THROUGHPUT_WEEKS` non-zero weeks and a remaining backlog, else the
        honest ``"insufficient_flow_history"`` (the flow-path parallel to the velocity
        ``"warming_up"`` — no false precision). Returns ``None`` only when there is no
        completed-task history at all, so the caller can fall back to ``"warming_up"``.
    """
    import numpy as np

    from trueppm_api.apps.projects.models import Task

    series, _since = _project_weekly_throughput(project_id, window_days=window_days)
    weekly = [row["completed_count"] for row in series]
    nonzero_weeks = sum(1 for w in weekly if w > 0)

    if nonzero_weeks == 0:
        # No completed-task history — there is nothing to forecast from. Let the
        # caller decide between throughput and velocity warm-up shapes.
        return None

    from trueppm_api.apps.projects.program_rollup import task_is_phase_expr

    # Containers are not work items (#3531): a phase's rolled-up status would
    # otherwise count it as one more remaining item alongside its own leaves.
    remaining_count = (
        Task.objects.filter(
            project_id=project_id,
            is_deleted=False,
            status__in=_FLOW_REMAINING_STATUSES,
        )
        .annotate(_flow_is_phase=task_is_phase_expr())
        .filter(_flow_is_phase=False)
        .count()
    )

    base: dict[str, Any] = {
        "remaining_points": None,
        "remaining_count": remaining_count,
        "sample_count": nonzero_weeks,
        "p50_sprints": None,
        "p80_sprints": None,
        "p50_date": None,
        "p80_date": None,
        "p95_date": None,
        "basis": "monte_carlo",
        "forecast_basis": "throughput",
        "velocity_suppressed": False,
        "horizon_saturated": None,
    }

    # Honest insufficiency: too few non-zero weeks to express weekly variance, or no
    # remaining backlog to forecast. No false precision (ADR-0130 D3).
    if nonzero_weeks < MIN_THROUGHPUT_WEEKS or remaining_count <= 0:
        base["status"] = "insufficient_flow_history"
        return base

    rng = np.random.default_rng(seed)
    sampled = _sample_throughput_counts(weekly, float(remaining_count), runs, rng)
    if sampled is None:
        base["status"] = "insufficient_flow_history"
        return base
    counts = sampled.counts

    today = timezone.localdate(timezone=_project_zone_by_id(project_id))
    # Pace the continuous percentile (in weeks) onto the calendar so P80/P95 land
    # strictly after P50.
    p50_days = round(float(np.percentile(counts, 50)) * 7)
    p80_days = round(float(np.percentile(counts, 80)) * 7)
    p95_days = round(float(np.percentile(counts, 95)) * 7)
    return {
        **base,
        "status": "ready",
        "p50_date": (today + timedelta(days=p50_days)).isoformat(),
        "p80_date": (today + timedelta(days=p80_days)).isoformat(),
        "p95_date": (today + timedelta(days=p95_days)).isoformat(),
        "horizon_saturated": sampled.saturated_runs > 0,
    }


# ---------------------------------------------------------------------------
# Recurring-task occurrence generation (ADR-0090, #736)
# ---------------------------------------------------------------------------


def _occurrence_matches(rule: Any, anchor: date, d: date) -> bool:
    """Return whether date ``d`` is an occurrence of ``rule`` given its ``anchor``.

    The anchor (the template's planned_start, or the first generation date) is the
    alignment basis for the ``interval`` ("every N") multiplier. For ``interval == 1``
    the anchor is immaterial — every matching weekday/day-of-month qualifies.
    """
    from trueppm_api.apps.projects.models import TaskRecurrenceFrequency

    if d < anchor:
        return False
    interval: int = max(rule.interval, 1)
    freq = rule.frequency

    if freq in (TaskRecurrenceFrequency.DAILY, TaskRecurrenceFrequency.CUSTOM):
        # CUSTOM is a generic "every N days" cadence; DAILY with interval==1 is "every
        # day". Both align to the anchor via the day delta.
        return (d - anchor).days % interval == 0

    if freq == TaskRecurrenceFrequency.WEEKLY:
        if not (rule.weekdays & (1 << d.weekday())):  # Mon=bit0 … Sun=bit6
            return False
        # Align the week to the anchor's (Monday-based) week for interval > 1.
        anchor_monday = anchor - timedelta(days=anchor.weekday())
        d_monday = d - timedelta(days=d.weekday())
        return ((d_monday - anchor_monday).days // 7) % interval == 0

    if freq == TaskRecurrenceFrequency.MONTHLY:
        dom = rule.day_of_month or anchor.day
        # Clamp to the month length so day_of_month=31 still fires in February.
        target = min(dom, calendar.monthrange(d.year, d.month)[1])
        if d.day != target:
            return False
        months = (d.year - anchor.year) * 12 + (d.month - anchor.month)
        return months >= 0 and months % interval == 0

    return False


def _spawn_occurrence(
    rule: Any,
    template: Any,
    d: date,
    template_attachments: list[Any],
    template_owners: list[dict[str, object]],
) -> Any:
    """Create one task occurrence for date ``d``, honoring the inheritance toggles.

    Occurrences carry ``is_recurring=True`` (the load-bearing CPM-exclusion key,
    ADR-0090) and ``wbs_path=None`` — they are standalone calendar tasks, not WBS
    nodes, so they never enter summary rollups or the scheduling engine.

    ``template_attachments`` and ``template_owners`` are the template's attachment and
    assignment rows, fetched once by the caller (constant across a rule's sweep) and
    copied per occurrence when the matching inheritance toggle is set.
    """
    from trueppm_api.apps.projects.models import Task, TaskAttachment, TaskStatus
    from trueppm_api.apps.resources.services import apply_task_owners

    occurrence = Task.objects.create(
        # ``project=`` rather than ``project_id=`` so the occurrence carries the
        # template's already-loaded Project instance in its FK cache. This used to be
        # load-bearing: apply_task_owners auto-rostered through ``task.project``, which
        # on a ``project_id``-only create was a fresh SELECT per occurrence inside the
        # sweep loop. Since #3575 it rosters through ``task.project_id`` and needs no
        # cached instance, so this is now belt-and-braces for any future reader of
        # ``occurrence.project`` rather than a live optimization.
        project=template.project,
        name=template.name,
        duration=template.duration,
        # A copied default is still a default nobody chose (#2760).
        duration_is_placeholder=template.duration_is_placeholder,
        is_milestone=template.is_milestone,
        # Copy delivery_mode too so a recurring milestone stays coupled (#1773) —
        # occurrences are non-WBS (never enter the rollup), but keep them honest.
        delivery_mode=template.delivery_mode,
        notes=template.notes,
        color=template.color,
        status=TaskStatus.NOT_STARTED,
        assignee=template.assignee if rule.inherit_assignee else None,
        is_recurring=True,
        recurrence_rule=rule,
        recurrence_occurrence_date=d,
    )
    # Copy the template's TaskResource rows. Without this the occurrence carries a
    # bare ``assignee`` and nothing else: capacity, utilization and the heat map all
    # sum ``TaskResource.units`` and never read ``assignee``, so a correctly-staffed
    # recurring template emitted a permanently zero-load child once per interval,
    # forever, looking staffed on every board while contributing nothing to any
    # allocation view (#2902). Gated on ``inherit_assignee`` — the same toggle that
    # governs the assignee — because the alternative is worse than the bug: an
    # occurrence that reads as unassigned in the UI while silently carrying load.
    #
    # broadcast=False because the sweep's caller already emits one bulk
    # ``tasks_bulk_mutated`` per project (deliberately, instead of one event per row),
    # and the client answers it by refetching the whole task list, which covers
    # these rows — so per-assignment events here would be pure
    # duplicate load inside a Beat task that runs in autocommit, where every
    # ``on_commit`` callback fires immediately.
    if template_owners:
        apply_task_owners(occurrence, template_owners, actor=None, broadcast=False)

    # Copy attachment rows referencing the SAME stored file — no blob duplication.
    # Each occurrence owns its row, so soft-deleting one occurrence never orphans
    # another's attachment.
    for att in template_attachments:
        TaskAttachment.objects.create(
            task=occurrence,
            file=att.file,
            file_name=att.file_name,
            file_mime=att.file_mime,
            file_size=att.file_size,
            external_url=att.external_url,
            external_title=att.external_title,
            uploaded_by=att.uploaded_by,
        )
    # inherit_subtasks / inherit_morning_notification are persisted on the rule but
    # not materialized here — see ADR-0090 (subtasks need the #738 WBS-placement UX;
    # morning-notification delivery is net-new, trueppm-enterprise#112).
    return occurrence


def _generate_due_occurrences(
    rule: Any,
    *,
    horizon_days: int,
    now: datetime | None = None,
) -> list[Any]:
    """Materialize a recurrence rule's occurrences due within the look-ahead horizon.

    Lazy and idempotent: creates only occurrences between the rule's cursor and
    ``today + horizon_days`` that do not already exist, and never more than the rule's
    end condition (ON_DATE / AFTER_N) permits. Advances ``rule.generated_through`` so
    the next sweep resumes without rescanning. Returns the created tasks (may be
    empty). Safe to call repeatedly — the ``(recurrence_rule, recurrence_occurrence_date)``
    unique constraint plus an existence check prevent duplicates.
    """
    from trueppm_api.apps.projects.models import TaskAttachment
    from trueppm_api.apps.resources.models import TaskResource

    template = rule.task
    if template is None or template.is_deleted or rule.is_deleted:
        return []

    # Fetch the template's attachments once — they are constant across this rule's
    # sweep, so we avoid re-querying them per generated occurrence.
    template_attachments = (
        list(TaskAttachment.objects.filter(task=template, is_deleted=False))
        if rule.inherit_attachments
        else []
    )
    # Same for the template's assignments, in the shape apply_task_owners expects.
    # ``select_related`` because the comprehension below dereferences ``tr.resource`` to
    # build each dict, which would otherwise be one extra query per owner. (It used to
    # be justified by apply_task_owners reading ``resource.project_id`` while
    # auto-rostering, which it never did and, since #3575, could not: it rosters from
    # ``task.project_id`` and the row's ``resource_id``.)
    # ``.active()`` (#3572) because this is a WRITE path, not a read: apply_task_owners
    # creates a new TaskResource row on every generated occurrence, so an unfiltered
    # template would keep assigning a deactivated person to future work forever — the
    # one place deactivation could be silently undone. It is also the same write the
    # API now refuses outright (ResourceSerializer's active-only ``resource`` FK), and
    # the generator must not be a back door around it. A template whose only owner has
    # been deactivated generates unowned occurrences, which is the honest outcome.
    template_owners: list[dict[str, object]] = (
        [
            {"resource": tr.resource, "units": tr.units}
            for tr in TaskResource.objects.active().filter(task=template).select_related("resource")
        ]
        if rule.inherit_assignee
        else []
    )

    today = timezone.localdate(now, timezone=project_zone(template.project))
    anchor = template.planned_start or today

    window = _occurrence_horizon(rule, today, horizon_days)
    if window is None:
        return []
    horizon_end, remaining = window

    # Resume after the last generated date; never back-fill past occurrences.
    if rule.generated_through:
        cursor = max(rule.generated_through + timedelta(days=1), today)
    else:
        cursor = max(anchor, today)

    created = _scan_occurrences(
        rule,
        template,
        anchor,
        cursor,
        horizon_end,
        remaining,
        template_attachments,
        template_owners,
    )
    _advance_generated_through(rule, horizon_end)
    if created:
        # ADR-1477 §2: occurrences added to a committed plan are an `add`. One rule's
        # sweep is one act, recorded once per rule (not per spawn, which would announce a
        # changeset event per occurrence inside a Beat task that otherwise sends one bulk
        # event; a project with N due rules still emits N counts-only events). Celery
        # has no request or actor, so it records under the `api` surface with no author.
        # The atomic is for the entry's row locks, which the sweep's autocommit lacks.
        from django.db import transaction

        from trueppm_api.apps.projects import amend

        with transaction.atomic():
            amend.record_ids(
                template.project, "add", [o.pk for o in created], surface="api", actor=None
            )
    return created


def _occurrence_horizon(
    rule: Any, today: date, horizon_days: int
) -> tuple[date, int | None] | None:
    """Resolve the look-ahead end date and remaining-occurrence budget for a rule.

    Returns ``(horizon_end, remaining)``, or ``None`` when an AFTER_N rule has
    already produced its full count and nothing more may be generated.
    """
    from trueppm_api.apps.projects.models import RecurrenceEndType

    horizon_end = today + timedelta(days=horizon_days)
    if rule.end_type == RecurrenceEndType.ON_DATE and rule.end_date:
        horizon_end = min(horizon_end, rule.end_date)

    remaining: int | None = None
    if rule.end_type == RecurrenceEndType.AFTER_N and rule.end_count is not None:
        already = rule.occurrences.filter(is_deleted=False).count()
        remaining = max(rule.end_count - already, 0)
        if remaining == 0:
            return None
    return horizon_end, remaining


def _scan_occurrences(
    rule: Any,
    template: Any,
    anchor: date,
    cursor: date,
    horizon_end: date,
    remaining: int | None,
    template_attachments: list[Any],
    template_owners: list[dict[str, object]],
) -> list[Any]:
    """Walk cursor..horizon_end one day at a time, spawning each matching date.

    The existence check per matching date is what makes the sweep idempotent
    alongside the ``(recurrence_rule, recurrence_occurrence_date)`` constraint.
    """
    created: list[Any] = []
    d = cursor
    while d <= horizon_end:
        if _occurrence_matches(rule, anchor, d):
            if remaining is not None and len(created) >= remaining:
                break
            if not rule.occurrences.filter(recurrence_occurrence_date=d).exists():
                created.append(
                    _spawn_occurrence(rule, template, d, template_attachments, template_owners)
                )
        d += timedelta(days=1)
    return created


def _advance_generated_through(rule: Any, horizon_end: date) -> None:
    """Advance the rule's cursor to the scanned horizon so the next sweep is incremental.

    Written via ``.update()`` (not ``.save()``) deliberately: ``generated_through``
    is an internal cursor, so advancing it must not bump ``server_version`` or write
    a history row — otherwise every hourly sweep would spam the sync delta and the
    audit trail.
    """
    if rule.generated_through == horizon_end:
        return
    from trueppm_api.apps.projects.models import TaskRecurrenceRule

    TaskRecurrenceRule.objects.filter(pk=rule.pk).update(generated_through=horizon_end)
    rule.generated_through = horizon_end


# ---------------------------------------------------------------------------
# Async project export bundle (ADR-0219, #1266)
# ---------------------------------------------------------------------------


class ExportInFlightConflict(Exception):
    """An export with different encryption settings is already being built (#2400)."""


def _encryption_fields(encryption: EncryptionRequest | None) -> dict[str, Any]:
    """Derive the job row's PUBLIC encryption fields. Passphrase mode runs scrypt here.

    Called only after the in-flight de-dupe has decided a new job is created, so a
    request the de-dupe refuses never pays for the derivation.
    """
    if encryption is None:
        return {}
    resolved = encryption.resolve()
    return {"encryption_mode": resolved.mode, "encryption_params": dict(resolved.params)}


def _reuse_in_flight_export(existing: Any, encryption: EncryptionRequest | None) -> Any:
    """Return the requester's in-flight job only if it matches what they asked for.

    The in-flight de-dupe (#4370) used to hand back any pending job. With opt-in
    encryption (#2400) that would be wrong in both directions: a request to encrypt
    must never be answered with a plaintext build, and a passphrase request cannot
    reuse a build keyed to an earlier passphrase (a fresh salt makes every
    passphrase key distinct, so a passphrase request never matches). A recipient
    request matches a build to the same public key. Nothing here derives a key.
    """
    mode = encryption.mode if encryption is not None else MODE_NONE
    if existing.encryption_mode == mode and (
        mode == MODE_NONE
        or (
            mode == MODE_RECIPIENT
            and encryption is not None
            and existing.encryption_params == {"recipient": encryption.recipient}
        )
    ):
        return existing
    raise ExportInFlightConflict(
        "An export you requested is still being built with different encryption "
        "settings. Wait for it to finish, then start this one."
    )


def enqueue_project_export(
    *, project: Any, requested_by: Any, encryption: EncryptionRequest | None = None
) -> Any:
    """Create a project export job row and best-effort dispatch the Celery task.

    Mirrors ``workspace.services.enqueue_workspace_export`` (ADR-0174) at the
    project grain. Follows the transactional-outbox convention (ADR-0080): the row
    commits with the request; ``.delay()`` is attempted in ``transaction.on_commit``
    and broker errors are swallowed because ``drain_project_exports`` re-dispatches
    stuck ``pending`` rows. ``.delay()`` is only ever called from here and the drain.

    De-dupes in-flight work per ``(project, requested_by)`` (#4370, mirroring #4310's
    program-grain fix): assembling a full bundle (zip of JSON + XML + attachment blobs
    + history) is expensive, so if THIS requester already has an export for this
    project ``pending``/``running`` that job is returned rather than queuing a second
    build (also bounds an Admin triggering repeated exports). De-duping across
    requesters would hand a second admin someone else's in-flight job id before #4370;
    the bundle's content depends on the requester (withheld emails, #3627; blocker
    text, #4082), so it must never be shared this way. The returned
    ``ProjectExportJob`` row is itself the audit record (``requested_by`` + timestamps).
    """
    from trueppm_api.apps.projects.models import ExportJobStatus, ProjectExportJob

    existing = ProjectExportJob.objects.filter(
        project=project,
        requested_by=requested_by,
        status__in=[ExportJobStatus.PENDING, ExportJobStatus.RUNNING],
    ).first()
    if existing is not None:
        return _reuse_in_flight_export(existing, encryption)

    job = ProjectExportJob.objects.create(
        project=project, requested_by=requested_by, **_encryption_fields(encryption)
    )

    # Capture the plain job id (not the ORM instance) in the on_commit closure — a
    # deferred callback must not close over a live row that could be stale by the
    # time it runs (transactional-outbox hygiene).
    job_id = str(job.id)

    def _dispatch() -> None:
        from trueppm_api.apps.projects.tasks import run_project_export

        try:
            run_project_export.delay(job_id)
        except Exception:  # pragma: no cover - broker-down path, drain recovers
            logger.warning(
                "broker unavailable; drain_project_exports will pick up export %s", job_id
            )

    transaction.on_commit(_dispatch)
    return job


def enqueue_program_export(
    *, program: Any, requested_by: Any, encryption: EncryptionRequest | None = None
) -> Any:
    """Create a program export job row and best-effort dispatch the Celery task.

    The program-grain sibling of :func:`enqueue_project_export` (#1958). Same
    transactional-outbox convention (ADR-0080): the row commits with the request;
    ``.delay()`` is attempted in ``transaction.on_commit`` and broker errors are
    swallowed because ``drain_program_exports`` re-dispatches stuck ``pending``
    rows. ``.delay()`` is only ever called from here and the drain.

    De-dupes in-flight work per program: assembling a program bundle (every member
    project's seed + attachment blobs + history) is expensive, so if an export for
    this program is already ``pending``/``running`` the existing job is returned
    rather than queuing a second build. The returned ``ProgramExportJob`` row is
    itself the audit record (``requested_by`` + timestamps).
    """
    from trueppm_api.apps.projects.models import ExportJobStatus, ProgramExportJob

    # #4310 (B1): de-dupe per requester. An in-flight bundle holds member-project
    # content, so another admin must never be handed someone else's job.
    existing = ProgramExportJob.objects.filter(
        program=program,
        requested_by=requested_by,
        status__in=[ExportJobStatus.PENDING, ExportJobStatus.RUNNING],
    ).first()
    if existing is not None:
        return _reuse_in_flight_export(existing, encryption)

    job = ProgramExportJob.objects.create(
        program=program, requested_by=requested_by, **_encryption_fields(encryption)
    )

    # Capture the plain job id (not the ORM instance) in the on_commit closure — a
    # deferred callback must not close over a live row that could be stale by the
    # time it runs (transactional-outbox hygiene).
    job_id = str(job.id)

    def _dispatch() -> None:
        from trueppm_api.apps.projects.tasks import run_program_export

        try:
            run_program_export.delay(job_id)
        except Exception:  # pragma: no cover - broker-down path, drain recovers
            logger.warning(
                "broker unavailable; drain_program_exports will pick up export %s", job_id
            )

    transaction.on_commit(_dispatch)
    return job


# ---------------------------------------------------------------------------
# Project settings template — copy-at-create (#157, ADR-0242)
# ---------------------------------------------------------------------------

# The definitive allowlist of Project settings fields seeded by
# ``copy_settings_from`` at create time. Identity, lifecycle, sync bookkeeping,
# per-project counters, and relationships the caller supplies directly are
# deliberately excluded (ADR-0242 §1). This tuple is the single source of truth:
# the create serializer imports it, and a test asserts it against the live model
# field set so a settings column added later cannot silently escape the template.
SETTINGS_TEMPLATE_FIELDS: tuple[str, ...] = (
    # Plain stored settings — the project owns each value outright.
    "visibility",
    "timezone",
    "default_view",
    "estimation_mode",
    "board_cadence",
    "stale_task_threshold_days",
    "prioritization_model",
    # Default role for members added without an explicit role (ADR-0363, #157).
    "default_member_role",
    # Calendar — the shared Calendar row reference is copied, never cloned
    # (ADR-0242 §2): Calendar is a standalone workspace resource, so pointing the
    # new project at the same row matches the existing shared-calendar model.
    "calendar",
    # Live-inheritable overrides — copy the STORED value (including ``None`` =
    # inherit), never the resolved ``effective_*`` value (ADR-0242 §3). Copying the
    # effective value would silently pin every inherited setting onto the new
    # project and regress the inheritance chain (ADR-0107/0116/0135/0144): a
    # workspace/program admin could no longer change a default and have it flow
    # down. Preserving ``None`` lets the new project inherit from its *own*
    # program/workspace exactly where the source inherited.
    "methodology",
    "iteration_label",
    "public_sharing",
    "allow_guests",
    "mc_history_enabled",
    "mc_history_retention_cap",
    "mc_history_attribution_audience",
    "task_duration_change_percent_policy",
    "attachments_enabled",
    "allowed_attachment_types",
    "show_reporting",
    "show_time_tracking",
    "show_baselines",
    "show_monte_carlo",
    # The project default for Customize views (ADR-1801); ``None`` = no default.
    "default_hidden_views",
)


def apply_settings_template(validated_data: dict[str, Any], source: Any) -> dict[str, Any]:
    """Seed a new project's settings from a source project (copy-at-create, #157).

    Fills each :data:`SETTINGS_TEMPLATE_FIELDS` entry the caller did **not** already
    provide with the source project's **stored** value, mutating and returning
    ``validated_data``. Precedence is explicit-request-value > copied > model-default
    (ADR-0242 §3): only keys *absent* from ``validated_data`` are filled, so an
    explicit override in the create body always wins.

    The stored value is read straight off the source model instance — including
    ``None`` for an inheriting override — so the new project inherits from its own
    program/workspace exactly where the source inherited, rather than having the
    source's resolved value pinned onto it. The ``calendar`` FK copies the shared
    ``Calendar`` row reference (not a clone); list-valued columns
    (``allowed_attachment_types``) are copied by value so neither project aliases the
    other's list.

    ``timezone`` is the one field that is **normalized** rather than copied verbatim.
    This runs from ``ProjectSerializer.create()`` *after* field validation, so it is a
    write path ``validate_timezone`` never sees: a source project holding a
    pre-validator value such as ``"Pacific Time"`` would otherwise propagate it into
    every project templated from it, re-opening a hole the serializer closed. An
    unparseable stored zone is copied as ``""`` — the project's "inherit the
    workspace" sentinel — which is what the quiet-hours resolver already does with
    it at read time, so the new project behaves exactly as the source does, without
    carrying the bad string forward. Raising here would 400 a *create* for a defect
    on a *different* row the caller may not be able to edit.

    Args:
        validated_data: The create serializer's validated data, mutated in place.
        source: The source ``Project`` instance the settings are copied from.

    Returns:
        The same ``validated_data`` mapping, with absent settings fields filled.
    """
    for field in SETTINGS_TEMPLATE_FIELDS:
        if field in validated_data:
            continue  # Explicit request value wins over the template.
        # getattr on the ``calendar`` FK returns the related Calendar instance (or
        # None) — exactly the shape ModelSerializer.create() expects for the FK.
        value = getattr(source, field)
        if isinstance(value, list):
            value = list(value)  # Defensive copy: don't alias the source's list.
        elif field == "timezone":
            value = _copyable_timezone(value)
        validated_data[field] = value
    return validated_data


def _copyable_timezone(value: Any) -> str:
    """Return ``value`` if it is an IANA zone the serializer would accept, else ``""``.

    Same check as the ``validate_timezone`` serializer methods — ``ZoneInfo(value)`` in
    a try/except, not ``available_timezones()`` membership — so the copy path accepts
    exactly what the write path accepts. Blank stays blank: it is the inherit sentinel.
    """
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    stripped = (value or "").strip() if isinstance(value, str) else ""
    if not stripped:
        return ""
    try:
        ZoneInfo(stripped)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return ""
    return stripped


# ---------------------------------------------------------------------------
# Program-defaults seed — copy-at-create from the parent program (#1909)
# ---------------------------------------------------------------------------

# The fields a new project seeds from its parent program when the caller opts in
# with ``inherit_program_defaults`` (#1909, completing the "Use program defaults"
# acceptance line of #157). This is a **one-time manual copy at create time** — a
# convenience seed, NOT policy-enforced inheritance: the copied values are owned
# outright by the new project and are freely editable afterward, there is no lock,
# no ongoing sync, and no audit trail (locked/governed inheritance is Enterprise,
# trueppm-enterprise#47). It is the program analog of the project→project
# ``copy_settings_from`` template (ADR-0242).
#
# The set is deliberately the *intersection* of a Program's own settings columns
# with the project settings that do NOT already live-inherit from the program:
#
#   • ``methodology`` — NOT-NULL on both Program and Project, so the project's own
#     value always wins under the default SUGGEST policy (methodology.py): a new
#     project silently defaults to HYBRID and the program's methodology never flows
#     down at read time. Copying it at create is the only way to seed a project to
#     match its program's delivery model. (Effective resolution still honors a
#     workspace INHERIT/ENFORCE lock — copying only sets the stored value.)
#   • ``visibility`` — owned outright on both scopes (no inheritance resolver);
#     seeds the project's listing scope to match the program's privacy posture.
#
# Deliberately EXCLUDED: the nullable live-inherited overrides (iteration_label,
# public_sharing, allow_guests, mc_history_*, task_duration_change_percent_policy,
# attachments_*). A new project leaves these NULL, which already resolves to the
# program's value computed-on-read (ADR-0116/0135/0144/0151/0153). Copying the
# program's stored value onto them would PIN the value and break that live
# inheritance — the exact ADR-0242 §3 anti-pattern. Also excluded: settings with no
# program analog (timezone, default_view, estimation_mode, board_cadence,
# stale_task_threshold_days, prioritization_model, default_member_role, calendar,
# surface show_* toggles) — the Program has no column to copy from.
PROGRAM_DEFAULT_FIELDS: tuple[str, ...] = (
    "methodology",
    "visibility",
)


def apply_program_defaults(validated_data: dict[str, Any], program: Any) -> dict[str, Any]:
    """Seed a new project's settings from its parent program (copy-at-create, #1909).

    Fills each :data:`PROGRAM_DEFAULT_FIELDS` entry the caller did **not** already
    provide with the parent program's stored value, mutating and returning
    ``validated_data``. Precedence matches the project→project template
    (:func:`apply_settings_template`, ADR-0242 §3): explicit-request-value > copied >
    model-default, so only keys *absent* from ``validated_data`` are filled.

    ``program`` is the already-resolved ``Program`` instance from the create body
    (DRF's ``PrimaryKeyRelatedField`` loaded it, and ``validate_program`` has already
    confirmed the caller is ADMIN on it), so these scalar ``getattr`` reads add no
    query — there is no N+1 on the create path.

    This is a manual copy, not governed inheritance: the seeded values are owned by
    the new project and freely editable afterward (no lock/sync/audit — that is
    Enterprise).

    Args:
        validated_data: The create serializer's validated data, mutated in place.
        program: The parent ``Program`` instance to seed settings from.

    Returns:
        The same ``validated_data`` mapping, with absent program-default fields filled.
    """
    for field in PROGRAM_DEFAULT_FIELDS:
        if field in validated_data:
            continue  # Explicit request value wins over the copied program default.
        validated_data[field] = getattr(program, field)
    return validated_data


# ---------------------------------------------------------------------------
# Recoverable subtree deletion — shared by DELETE /projects/{id}/ and the seed
# importer's confirmed replace (ADR-0726, #2581)
# ---------------------------------------------------------------------------


def soft_delete_project(project: Any, *, actor: Any, reason: str | None = None) -> None:
    """Tombstone one project, cascade its children, audit it, and broadcast it.

    The recoverable half of ``ProjectViewSet.perform_destroy``, extracted so the
    seed importer's confirmed replace (ADR-0726) cannot drift from the ordinary
    delete path — the two differing was the whole of #2581.

    The project row is tombstoned synchronously (instant, and every read filters
    ``is_deleted=False``, so it reads as gone the moment this commits) while the
    potentially ~24k-row child tombstone cascade is offloaded to Celery (#1112).
    ``deleted_by`` is set *before* ``soft_delete()`` so it lands in the same
    UPDATE as ``is_deleted`` and the Trash list can show "Deleted by X" (#1113).

    Args:
        project: the ``Project`` to tombstone. Must not already be deleted.
        actor: the user to record as ``deleted_by`` and as the audit actor.
        reason: optional discriminator written into the audit metadata, so a
            replace-driven delete is distinguishable from a user-initiated one.
    """
    from trueppm_api.apps.projects.models import ProjectLifecycle
    from trueppm_api.apps.projects.program_schedule import (
        capture_escalation,
        enqueue_merged_set_recompute,
    )
    from trueppm_api.apps.projects.share_services import lock_share_cost_setting
    from trueppm_api.apps.sync.broadcast import broadcast_board_event, evict_project_group
    from trueppm_api.apps.workspace.services import record_audit_event

    project_id = str(project.pk)
    project_name = project.name
    # A draft was never part of the merged schedule, so its delete changes nobody's
    # float. The project's links are still live here; the child cascade tombstones
    # them later and settles the program again if the last one goes.
    was_escalated = (
        {}
        if project.lifecycle == ProjectLifecycle.DRAFT
        else capture_escalation(project.program_id)
    )
    project.deleted_by = actor
    with transaction.atomic(savepoint=False):
        lock_share_cost_setting(project)  # soft_delete() saves every column
        project.soft_delete()
    enqueue_merged_set_recompute(was_escalated)

    metadata: dict[str, Any] = {"mode": "soft"}
    if reason:
        metadata["reason"] = reason
    record_audit_event(
        event_type="project_deleted",
        actor=actor,
        target_type="project",
        target_id=project.pk,
        target_label=project_name,
        metadata=metadata,
    )

    enqueue_project_cascade_soft_delete(project_id)
    # Spelled as a direct call inside a lambda, not partial(broadcast_board_event, ...).
    # ``test_ws_event_type_set_is_frozen`` AST-scans for the event-type literal in the
    # argument slot of a ``broadcast_board_event`` *call*; under partial the callee is
    # ``partial``, so the literal becomes invisible to the freeze guard and the contract
    # test silently stops covering this event.
    transaction.on_commit(
        lambda: broadcast_board_event(project_id, "project_deleted", {"id": project_id})
    )
    # Registered after the broadcast so it runs after it: the group then delivers
    # ``project_deleted`` before the close. Without it, sockets opened before the
    # trash kept receiving the project's events (role is checked only at connect,
    # and a trashed project confers none — #4577).
    transaction.on_commit(lambda: evict_project_group(project_id))


def soft_delete_program_subtree(
    program: Any, *, actor: Any, reason: str | None = None
) -> list[str]:
    """Recoverably tear down a program and every project under it (ADR-0726 §3).

    Used by the seed importer's confirmed replace, where the alternative was the
    unconditional hard delete of #2581. Each project lands in Trash individually
    and every offline client receives a real tombstone.

    Three properties are load-bearing, not incidental. The first and third are
    shared with :func:`access.services.delete_program_cascade`; the second is
    specific to this function, which also tombstones the projects:

    1. **Program memberships are left live.** ``UserProgramSyncView`` builds its
       accessible set from ``ProgramMembership(user=…, is_deleted=False)`` and
       only then filters ``Program``. Soft-deleting the memberships would drop
       the program out of that set and the tombstone would never be delivered —
       the same end state as the hard delete this replaces, one layer down.
       ``PROTECT`` on the membership FK binds only a real ``DELETE``, so keeping
       the rows costs nothing here; role lookups ignore memberships on a
       soft-deleted program.
    2. **Projects are detached (``program = NULL``) before being tombstoned.**
       A restored project still pointing at a tombstoned program would be exactly
       the dangling reference ``delete_program_cascade`` exists to prevent, so a
       restored project comes back standalone. That includes a project that was
       already in Trash before the program was deleted: it is detached too, and
       left tombstoned (#4835).
    3. **The program row itself is only tombstoned**, never removed, so its
       ``server_version`` bump reaches sync consumers. It lands in program Trash
       with the detached project ids recorded, so ``POST /programs/{id}/restore/``
       can re-attach them (#2587).

    Returns:
        The ids of the projects that were tombstoned, in deletion order. Projects
        that were already trashed are detached but not listed.
    """
    from trueppm_api.apps.projects.models import Program, Project
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    # Lock the program row so a concurrent project-assign cannot land a new child
    # between the scan below and the program's own tombstone, leaving it orphaned
    # under a deleted parent.
    locked = Program.objects.select_for_update().filter(pk=program.pk).first()
    if locked is None:
        return []

    deleted_ids: list[str] = []
    detached: list[uuid.UUID] = []
    for project in Project.objects.select_for_update().filter(program_id=locked.pk):
        detached.append(project.pk)
        if project.is_deleted:
            # Already in Trash: detach only. Re-running soft_delete_project would
            # restart its retention clock and overwrite who deleted it.
            project.program = None
            project.save(update_fields=["program"])
            continue
        # Detach in memory only. ``VersionedModel.soft_delete`` saves without an
        # explicit ``update_fields``, so ``save()`` writes every concrete column —
        # the detach rides along in the same UPDATE and the same history row
        # rather than costing a second version bump.
        project.program = None
        soft_delete_project(project, actor=actor, reason=reason)
        deleted_ids.append(str(project.pk))

    # Recorded so a restore of this program can re-attach the projects (#2587).
    # They are in project Trash, so they come back under the program once each is
    # restored — the program restore itself never revives a project.
    locked.detached_project_ids = detached
    locked.deleted_by = actor if getattr(actor, "is_authenticated", False) else None
    locked.soft_delete()
    program_id = str(locked.pk)
    transaction.on_commit(
        lambda: broadcast_board_event(program_id, "program_deleted", {"id": program_id})
    )
    return deleted_ids


def restore_program(program: Any, *, actor: Any) -> list[str]:
    """Un-tombstone a program and re-attach the projects its delete detached (#2587).

    The inverse of both delete paths (``delete_program_cascade`` and
    :func:`soft_delete_program_subtree`). Runs inside the caller's transaction.

    * **Re-attach only what is still unparented.** A detached project may have been
      moved to another program since, by its own Admin; taking it back would undo a
      decision made after the delete. Live and trashed projects are both
      re-attached — a trashed one then comes back under this program when it is
      restored from project Trash, instead of standalone. Restoring the program
      never revives a trashed project: that stays the project Owner's call.
    * **Never split a dependency.** A project whose cross-project edge reaches a
      project that is not coming back with it stays detached
      (:func:`_reattachable_without_splitting_edges`).
    * **A program that lost its key gets a fresh one.** A seed re-import hands the
      replaced program's key to its rebuilt successor (ADR-1237), so the shell can
      come back keyless; deriving a new key mirrors ``ProjectViewSet.restore``.
    * Memberships were left live by the delete, so no row is restored — but their
      ``sync_seq`` / ``server_version`` are bumped. The sync roster filters
      ``program__is_deleted=False``, so a client that full-synced while the program
      was trashed never received them and the old cursor would hide them for good.

    Returns:
        The ids of the live projects that were re-attached — the ones whose open
        tabs need a ``project_updated`` broadcast.

    Raises:
        KeyAssignmentError: a fresh key could not be derived; the caller rolls back.
    """
    from django.db.models import F

    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import ObjectKeySource, Program, Project
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import enqueue_recalculate
    from trueppm_api.apps.sync.sequence import allocate_program_seq

    # Raises Program.DoesNotExist when a concurrent restore already won the lock;
    # the view maps that to the same 404 an already-restored program gets.
    locked = Program.objects.select_for_update().get(pk=program.pk, is_deleted=True)
    detached = list(locked.detached_project_ids or [])
    locked.restore()
    ProgramMembership.objects.filter(program=locked).update(
        server_version=F("server_version") + 1, sync_seq=allocate_program_seq()
    )
    if not locked.code:
        assign_key(
            locked,
            derive_key(locked.name, "program", exclude=locked),
            source=ObjectKeySource.DERIVED,
            actor=actor,
        )

    reattached_live: list[str] = []
    # pk order matches ``recalc_lock_order``: each enqueue below holds its project's
    # pending-row lock to commit.
    candidates = list(
        Project.objects.select_for_update()
        .filter(pk__in=detached, program__isnull=True)
        .order_by("pk")
    )
    keep = _reattachable_without_splitting_edges(locked.pk, {str(p.pk) for p in candidates})
    for project in candidates:
        if str(project.pk) not in keep:
            continue
        project.program = locked
        project.save(update_fields=["program"])
        if not project.is_deleted:
            reattached_live.append(str(project.pk))
            # Program calendar and escalation are recompute inputs (see
            # access.services._enqueue_program_membership_recalc).
            enqueue_recalculate(str(project.pk), reason=ScheduleRequestReason.TASK_CHANGE)
    program.refresh_from_db()
    return reattached_live


def _reattachable_without_splitting_edges(program_id: Any, project_ids: set[str]) -> set[str]:
    """The subset of ``project_ids`` that can rejoin ``program_id`` together (#4492).

    A detached project still holds its cross-project edges. Re-attaching it while
    an edge's other end stays out (moved to another program since, or never in
    this one) would leave that edge spanning two programs. Such a project stays
    detached, which is the state the delete left it in, and the restore goes on:
    one project its Admin can move back by hand beats refusing the whole program.
    Dropping one can separate another from it, so this runs to a fixed point.
    """
    from trueppm_api.apps.projects.program_schedule import separated_edge_rows

    keep = set(project_ids)
    while keep:
        rows = separated_edge_rows(dict.fromkeys(keep, program_id))
        drop = {str(p) for row in rows for p in (row[3], row[4])} & keep
        if not drop:
            break
        keep -= drop
    return keep


def store_seed_payload(payload_bytes: bytes) -> str:
    """Write an uploaded seed to ``default_storage`` and return its key.

    Deliberately callable *outside* a transaction. The write can be a
    multi-megabyte PUT to object storage, and the import request holds
    ``SELECT FOR UPDATE`` on the replaced program and each of its projects for
    the whole atomic block — doing the upload inside it would hold those locks
    across a network round-trip and put the same latency on the ``202``.

    The key is namespaced by a fresh UUID so two imports of the same filename
    never collide and the purge can delete one without touching the other. No
    part of the key comes from user input.
    """
    from django.core.files.base import ContentFile
    from django.core.files.storage import default_storage

    return str(
        default_storage.save(f"seed-imports/{uuid.uuid4()}.json", ContentFile(payload_bytes))
    )


def enqueue_program_import(
    *,
    program: Any,
    requested_by: Any,
    payload_path: str,
    filename: str = "",
    replace: bool = False,
    replaced_program_id: Any = None,
    replaced_project_ids: list[str] | None = None,
) -> Any:
    """Persist a queued seed import and best-effort dispatch it (ADR-0726, #2574).

    The import-side sibling of :func:`enqueue_program_export`, and the same
    transactional-outbox convention (ADR-0080): the job row and the stored
    payload commit with the request, ``.delay()`` is attempted from
    ``transaction.on_commit``, and a broker error is swallowed because
    ``drain_program_imports`` re-dispatches stuck ``pending`` rows.
    ``.delay()`` is only ever called from here and from the drain.

    De-dupes in-flight work per program: a rebuild is expensive and the request
    that reaches here has already performed any destructive replacement, so a
    second concurrent job would double the subtree rather than redo it. Returning
    the existing job is also what keeps an async import from converting a bounded
    per-request cost into an unbounded queue backlog.

    ``payload_path`` is a ``default_storage`` key written by
    :func:`store_seed_payload` *before* the caller opened its transaction. The
    payload lives in storage rather than on the row because a 5 MB seed in a
    ``JSONField`` would bloat a table the drain scans every 30 seconds — and it
    is written outside the transaction because on an S3-backed deployment that
    write is a multi-megabyte network PUT, which must not happen while the
    replaced program and every one of its projects are under ``SELECT FOR
    UPDATE``. A rollback after the write leaves an orphan object, which the
    retention purge already sweeps.
    """
    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    existing = ProgramImportJob.objects.filter(
        program=program,
        status__in=[ImportJobStatus.PENDING, ImportJobStatus.RUNNING],
    ).first()
    if existing is not None:
        return existing

    # ``expires_at`` is set at CREATION, not only on the terminal transition.
    # The purge filters ``expires_at__lt=now``, which excludes NULL — so a job
    # that reaches ``running`` and then loses its worker (the OOM shape a large
    # import has) would be reaped by neither the purge nor the drain, which only
    # re-dispatches rows still ``pending`` with no task id. Its payload would be
    # retained forever. Setting a floor here makes retention unconditional; the
    # terminal transitions refresh it from the same window.
    from trueppm_api.apps.projects.tasks import _import_retention_days

    retention = _import_retention_days()
    job = ProgramImportJob.objects.create(
        program=program,
        requested_by=requested_by,
        file_path=payload_path,
        filename=filename[:255],
        replace=replace,
        replaced_program_id=replaced_program_id,
        replaced_project_ids=list(replaced_project_ids or []),
        expires_at=(timezone.now() + timedelta(days=retention) if retention is not None else None),
    )

    # Capture the plain id, not the ORM instance — a deferred callback must not
    # close over a row that could be stale by the time it runs.
    dispatch_id = str(job.id)

    def _dispatch() -> None:
        from trueppm_api.apps.projects.tasks import run_program_import

        try:
            run_program_import.delay(dispatch_id)
        except Exception:  # pragma: no cover - broker-down path, drain recovers
            logger.warning(
                "broker unavailable; drain_program_imports will pick up import %s", dispatch_id
            )

    transaction.on_commit(_dispatch)
    return job


# ---------------------------------------------------------------------------
# CPM output lifecycle (#3578, ADR-1152)
# ---------------------------------------------------------------------------


CPM_OUTPUT_FIELDS: tuple[str, ...] = (
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "scheduled_start",
    "total_float",
    "free_float",
    "is_critical",
)
"""The eight engine-owned columns on ``Task`` whose contract ADR-1152 makes total.

Deliberately NOT ``duration``: it is ``IntegerField(default=1)``, non-nullable and
user-owned. The CPM write-back overwrites it for summary rows only (#3530) and does
not retain the prior value anywhere, so "clearing" it would mean inventing a number
rather than restoring one. A groomed-out summary keeping its rolled-up working-day
duration is a stale number, not a false assertion about a schedule — a different
problem, and not this one.

Every field here is nullable and is listed in ``_HISTORY_EXCLUDED_TASK``, so the
bulk ``update()`` below writes no ``HistoricalTask`` rows — matching the existing
CPM write-back, which is also history-silent by design (ADR-0091).
"""


def uncommitted_tasks(task_model: Any) -> Any:
    """Every ``Task`` row outside ``Task.committed``, soft-deleted rows included.

    The plain negation of ``CommittedTaskManager``, over the unfiltered ``objects``
    manager so it also runs on the historical model inside a migration.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import TaskStatus, TaskType

    return task_model.objects.filter(
        Q(status=TaskStatus.BACKLOG)
        | Q(type=TaskType.EPIC)
        | Q(is_recurring=True)
        | Q(is_deleted=True)
    )


def clear_uncommitted_cpm_output(
    task_model: Any,
    project_ids: Any = None,
    *,
    cleared_rows: list[tuple[Any, Any]] | None = None,
) -> int:
    """Null the CPM output columns on every row outside the committed set.

    ADR-1152 makes the eight columns' contract total: **non-null iff the row is in
    ``Task.committed``**. Without this, the invariant is unstatable — CPM writes
    back only the rows it just scheduled (``_apply_cpm_results``), and the schedulable
    population is ``Task.committed``, so a task that *leaves* that set (groomed to
    BACKLOG, retyped to EPIC, flagged recurring, soft-deleted) is never loaded again
    and keeps its last schedule indefinitely. That residue is read as current by
    roughly nine project-level aggregates over ``Task.objects`` and by the task
    serializer; on the dev database it made ``ProjectOverviewView`` report eight
    phantom late tasks, because its ``active_statuses`` list explicitly includes
    BACKLOG (#3578, split from #3539).

    WHY a widened queryset UPDATE here rather than clearing at each transition
    point: ``status`` / ``type`` / ``is_recurring`` / soft-delete are mutated from
    serializers, ``tasks/bulk/``, MS Project import, program moves, cascading delete
    and management commands. Clearing at each is unenforceable and the next write
    path reopens the hole. The recompute already *owns* these eight columns, so this
    completes an existing write path instead of minting a second owner — and it is
    self-healing: a row that slips through is cleared by the project's next pass.

    The predicate is the plain negation of ``CommittedTaskManager`` — soft-deleted
    rows included. They are invisible to today's readers, but that is a property of
    today's readers, not of the data: a restored row would come back asserting a
    critical path it is not on, and restore does not reliably trigger a recompute.
    Keeping the predicate a clean negation is also what keeps the invariant checkable
    in one expression.

    Args:
        task_model: the ``Task`` model — the real class at runtime, or the historical
            model from ``apps.get_model`` inside a migration. Both expose an
            unfiltered ``objects`` manager, which is what this needs.
        project_ids: restrict to these projects, or ``None`` for every project (the
            one-time backfill). The single-project pass passes its own id; the
            program pass passes every member project, not just the schedulable
            subset, because a member whose entire committed set was groomed away
            contributes no scheduled rows yet still holds residue.
        cleared_rows: when given, the ``(pk, project_id)`` of every row this call
            clears is appended to it, for the caller to stamp with a fresh
            ``sync_seq`` so the delta pull returns the nulls. The recompute passes a
            list: a card groomed to BACKLOG usually syncs its status before the
            recompute clears its dates, and without a new cursor value a resyncing
            client keeps those dates. The caller stamps, not this function, because
            the draw locks the project row until commit and has to come after the
            transaction's last task-row write (see ``stamp_rows_with_sync_seq``).
            Omitted for the backfill, which runs before any client could have pulled
            the cleared state and must not draw on every project's sequence at upgrade.

    Returns:
        The number of rows cleared — ``0`` in the steady state.
    """
    from django.db.models import Q

    # Only touch rows that actually carry output. Without this guard the UPDATE
    # rewrites every BACKLOG card in the project on every recompute; with it, the
    # steady state is a zero-row statement and the index on `project` keeps the
    # scan confined to the projects being recomputed.
    carries_output = Q()
    for field in CPM_OUTPUT_FIELDS:
        carries_output |= Q(**{f"{field}__isnull": False})
    cleared: dict[str, Any] = dict.fromkeys(CPM_OUTPUT_FIELDS, None)
    # ``milestone_at_day_end`` (#4079) is engine output too, but non-null — False
    # is its "no claim" value. Guarded by field presence because this also runs
    # against historical models in migrations that predate the column.
    if any(f.name == "milestone_at_day_end" for f in task_model._meta.get_fields()):
        carries_output |= Q(milestone_at_day_end=True)
        cleared["milestone_at_day_end"] = False
    # ``milestone_link_on`` (#5089) is the engine's link-instant hand-back; a row
    # that carries no output must not hand back a stale one. Guarded the same way.
    if any(f.name == "milestone_link_on" for f in task_model._meta.get_fields()):
        carries_output |= Q(milestone_link_on__isnull=False)
        cleared["milestone_link_on"] = None
    if any(f.name == "milestone_link_at_day_end" for f in task_model._meta.get_fields()):
        carries_output |= Q(milestone_link_at_day_end=True)
        cleared["milestone_link_at_day_end"] = False

    qs = uncommitted_tasks(task_model).filter(carries_output)
    if project_ids is not None:
        qs = qs.filter(project_id__in=project_ids)

    if cleared_rows is None:
        return int(qs.update(**cleared))

    from django.db import transaction

    from trueppm_api.apps.sync.sequence import STAMP_BATCH_SIZE

    # Read the matching rows first so the caller's stamp can name them; the steady
    # state is still one empty statement. The UPDATE re-applies the predicate, so a row
    # that rejoined the committed set in between is not cleared (only redelivered, which
    # is harmless), and one that left it in between is cleared by the next pass.
    rows = list(qs.values_list("pk", "project_id"))
    if not rows:
        return 0
    count = 0
    with transaction.atomic():
        for start in range(0, len(rows), STAMP_BATCH_SIZE):
            chunk = [pk for pk, _ in rows[start : start + STAMP_BATCH_SIZE]]
            count += int(qs.filter(pk__in=chunk).update(**cleared))
    # May include a row that rejoined the committed set between the SELECT and the
    # UPDATE: it is stamped without this transaction having locked it (narrow race,
    # accepted; the cost is a redelivered row).
    cleared_rows.extend(rows)
    return count


BACKFILL_PROJECT_CHUNK = 500
"""Projects per statement in the one-time backfill.

Sized like ``_WRITEBACK_BATCH_SIZE`` in ``scheduling/tasks.py``, which batches the
CPM write-back this backfill mirrors.
"""


def clear_all_uncommitted_cpm_output(
    task_model: Any, project_model: Any, chunk_size: int = BACKFILL_PROJECT_CHUNK
) -> int:
    """Project-chunked :func:`clear_uncommitted_cpm_output` across every project.

    WHY IT CHUNKS rather than issuing one unscoped statement. Unscoped, the ``WHERE``
    is ``(status=BACKLOG OR type=EPIC OR is_recurring OR is_deleted) AND (any of eight
    columns IS NOT NULL)``, and no index on ``Task`` covers that compound OR — so
    Postgres plans a **sequential scan of the whole ``projects_task`` table**. This
    runs from a migration, and migrations run on container start, so unscoped it is
    unbounded upgrade latency in exchange for clearing a residue expected to be small.

    Scoping each statement with ``project_id__in`` makes it index-served by
    ``Task.Meta.indexes[project]`` instead. The project ids come from
    ``projects_project``, which is two to three orders of magnitude smaller than
    ``projects_task``, so enumerating them does not reintroduce the scan this avoids.
    Chunked rather than one ``__in`` over every id, because that list is itself an
    unbounded query parameter.

    Idempotent: the helper only touches rows still carrying output, so re-running a
    completed chunk matches nothing and an interrupted backfill is safe to retry.

    Args:
        task_model: the ``Task`` model (``apps.get_model`` inside a migration).
        project_model: the ``Project`` model, read only for its id list.
        chunk_size: projects per statement.

    Returns:
        Total rows cleared across all chunks.
    """
    project_ids = list(project_model.objects.values_list("pk", flat=True))
    cleared = 0
    for start in range(0, len(project_ids), chunk_size):
        cleared += clear_uncommitted_cpm_output(
            task_model, project_ids=project_ids[start : start + chunk_size]
        )
    if cleared:
        logger.info("cleared CPM output on %d task(s) outside the committed set", cleared)
    return cleared


# ---------------------------------------------------------------------------
# Project and program keys (ADR-1237)
# ---------------------------------------------------------------------------


# KeyAssignmentError is imported at module top (re-exported so every existing
# ``from trueppm_api.apps.projects.services import KeyAssignmentError`` keeps
# working unchanged) — see the import block's comment for why it now lives in
# ``keys.py`` instead of here.


def _key_kind(obj: Any) -> str:
    from trueppm_api.apps.projects.keys import KIND_PROGRAM, KIND_PROJECT
    from trueppm_api.apps.projects.models import Program

    return KIND_PROGRAM if isinstance(obj, Program) else KIND_PROJECT


def is_key_taken(kind: str, key: str, *, exclude: Any = None) -> bool:
    """Whether ``key`` is held by anything of ``kind`` other than ``exclude``.

    "Held" spans current *and retired* ``ObjectKey`` rows, tombstones of purged
    objects included — that is the never-reuse rule — plus the ``code`` column
    itself, which covers a code written by a pre-0.4 pod during a rolling upgrade
    that has no ``ObjectKey`` row yet. A key ``exclude`` holds (its current key,
    or one of its own retired keys) is not taken *for it*: renaming back is
    allowed and reclaims the alias.
    """
    from trueppm_api.apps.projects.keys import KIND_PROGRAM
    from trueppm_api.apps.projects.models import ObjectKey, Program, Project

    fk = "program" if kind == KIND_PROGRAM else "project"
    rows = ObjectKey.objects.filter(kind=kind, key__iexact=key)
    model: Any = Program if kind == KIND_PROGRAM else Project
    codes = model.objects.filter(code__iexact=key)
    if exclude is not None and exclude.pk is not None:
        rows = rows.exclude(**{f"{fk}_id": exclude.pk})
        codes = codes.exclude(pk=exclude.pk)
    return rows.exists() or codes.exists()


def derive_key(name: str, kind: str, *, exclude: Any = None) -> str:
    """Suggest a free key for ``name`` (ADR-1237 §1): ``PLAT``, then ``PLAT2``…

    Project keys are the name's initials (or the first four characters of a
    one-word name), uppercased; program keys are the slugified name. A taken,
    reserved or UUID-shaped candidate steps to the next numeric suffix. The
    result is free *now*; a concurrent create can still take it first, which the
    unique index turns into a ``400`` rather than two rows.
    """
    from trueppm_api.apps.projects.keys import base_key_for, next_free_key

    base = base_key_for(name, kind)
    return next_free_key(base, kind, lambda c: is_key_taken(kind, c, exclude=exclude))


def suggest_free_key(key: str, kind: str) -> str:
    """The first free key at or after ``key`` in suffix order, for the "try PM2" hint."""
    from trueppm_api.apps.projects.keys import next_free_key

    return next_free_key(key, kind, lambda c: is_key_taken(kind, c))


def assign_key(
    obj: Any,
    key: str,
    *,
    source: str,
    actor: Any = None,
    save: bool = True,
) -> Any:
    """Make ``key`` the current key of ``obj`` (a ``Project`` or ``Program``). ADR-1237 §3.

    The single write path for ``code``. In one transaction it retires the
    current ``ObjectKey`` row, makes ``key`` current (inserting a row, or
    re-activating one of ``obj``'s own retired rows when the user renames back),
    and sets ``obj.code``.

    * **No-op** when ``key`` is already current (case-insensitively).
    * **Heals** an object with no current row (a blank-coded project a pre-0.4
      pod created during the rolling upgrade, or a freshly created one) by
      inserting its first row.
    * Refuses with :class:`KeyAssignmentError` when the key is held by anything
      else — current, retired, or a purged tombstone — and when the rename would
      leave ``obj`` with more than ``MAX_RETIRED_KEYS`` retired keys.

    Format is **not** checked here: callers validate user input first, and the
    importers pass keys they derived or grandfathered. That keeps one rule set
    (``keys.key_format_error``) in the serializers rather than two.

    Args:
        obj: a saved ``Project`` or ``Program``.
        key: the new key; normalized to the kind's case.
        source: an ``ObjectKeySource`` value recorded on the row.
        actor: the user responsible, recorded as ``created_by``.
        save: when ``False`` only ``obj.code`` is set in memory, for a caller
            (a serializer ``update``) that saves the object itself — one save,
            one history row, one ``server_version`` bump.

    Returns:
        The current ``ObjectKey`` row.
    """
    from django.db import IntegrityError

    from trueppm_api.apps.projects.keys import (
        CAP_MESSAGE,
        IN_USE_MESSAGE,
        KIND_PROGRAM,
        MAX_RETIRED_KEYS,
        normalize_key,
    )
    from trueppm_api.apps.projects.models import ObjectKey

    kind = _key_kind(obj)
    key = normalize_key(key, kind)
    if not key:
        raise KeyAssignmentError("A key is required.")
    fk = "program" if kind == KIND_PROGRAM else "project"
    owner = {fk: obj}

    with transaction.atomic():
        current = ObjectKey.objects.select_for_update().filter(**owner, is_current=True).first()
        if current is not None and current.key.upper() == key.upper():
            if obj.code != current.key:
                obj.code = current.key
                if save:
                    obj.save(update_fields=["code"])
            return current

        own_retired = ObjectKey.objects.filter(**owner, is_current=False, key__iexact=key).first()
        if own_retired is None and is_key_taken(kind, key, exclude=obj):
            raise KeyAssignmentError(IN_USE_MESSAGE)

        retired = ObjectKey.objects.filter(**owner, is_current=False).count()
        after = retired + (1 if current is not None else 0) - (1 if own_retired else 0)
        if after > MAX_RETIRED_KEYS:
            raise KeyAssignmentError(CAP_MESSAGE)

        try:
            # Savepoint: under ATOMIC_REQUESTS a lost race must surface as a 400,
            # not poison the request's transaction.
            with transaction.atomic():
                if current is not None:
                    current.is_current = False
                    current.save(update_fields=["is_current"])
                if own_retired is not None:
                    own_retired.is_current = True
                    own_retired.save(update_fields=["is_current"])
                    row = own_retired
                else:
                    row = ObjectKey.objects.create(
                        kind=kind,
                        key=key,
                        is_current=True,
                        source=source,
                        created_by=actor if getattr(actor, "is_authenticated", False) else None,
                        **owner,
                    )
        except IntegrityError as exc:
            raise KeyAssignmentError(IN_USE_MESSAGE) from exc

        obj.code = row.key
        if save:
            try:
                with transaction.atomic():
                    obj.save(update_fields=["code"])
            except IntegrityError as exc:
                raise KeyAssignmentError(IN_USE_MESSAGE) from exc
        return row


def retired_key_count(obj: Any) -> int:
    """How many retired keys ``obj`` holds — the web greys out the key field at the cap."""
    from trueppm_api.apps.projects.models import ObjectKey

    fk = "program" if _key_kind(obj) == "program" else "project"
    return ObjectKey.objects.filter(**{fk: obj}, is_current=False).count()


def release_keys_for_replace(obj: Any) -> list[Any]:
    """Detach every key row ``obj`` holds so a seed replacement can adopt them.

    A seed re-import tears a program down and rebuilds it from the same document
    — the same program to its owner, so its links should keep working and the
    rebuilt program must get its slug back. Without this, the never-reuse rule
    would hand the rebuild ``atlas-platform-launch-2`` (the old rows survive the
    delete as tombstones) and the *next* re-import, which looks candidates up by
    slug, would no longer find it.

    Only for objects a replace tears down: the program shell (restorable from
    program Trash, #2587, under a fresh key) and each replaced project, whose
    key moves to the rebuilt project of the same name. A project released this
    way stays in Trash keyless; restoring it derives a fresh key, so a restore
    still never collides (ADR-1237 §3).

    Clears ``code`` in the database so the soft-delete that follows (which saves
    every column from a freshly locked row) does not write it back. Returns the
    detached row ids, to hand to :func:`adopt_released_keys`.
    """
    from trueppm_api.apps.projects.models import ObjectKey

    fk = "program" if _key_kind(obj) == "program" else "project"
    ids = list(ObjectKey.objects.filter(**{fk: obj}).values_list("pk", flat=True))
    ObjectKey.objects.filter(pk__in=ids).update(**{fk: None})
    type(obj).objects.filter(pk=obj.pk).update(code="")
    obj.code = ""
    return ids


def adopt_released_keys(obj: Any, key_ids: list[Any], *, save: bool = True) -> bool:
    """Attach rows detached by :func:`release_keys_for_replace` to ``obj``.

    The row that was current stays current, so ``obj.code`` becomes the key the
    replaced object had. Returns ``False`` (adopting nothing) when there is no
    current row among ``key_ids`` or ``obj`` already has a key.
    """
    from trueppm_api.apps.projects.models import ObjectKey

    fk = "program" if _key_kind(obj) == "program" else "project"
    if not key_ids or ObjectKey.objects.filter(**{fk: obj}).exists():
        return False
    current = ObjectKey.objects.filter(pk__in=key_ids, is_current=True).first()
    if current is None:
        return False
    ObjectKey.objects.filter(pk__in=key_ids).update(**{fk: obj})
    obj.code = current.key
    if save:
        obj.save(update_fields=["code"])
    return True


def fan_out_cross_project_edges(
    rows: list[dict[str, Any]],
    *,
    created: bool,
    skip_project_ids: set[str] | frozenset[str] = frozenset(),
) -> None:
    """After a task/project cascade, recalc and notify the projects on the far side.

    A task or project soft-delete (or restore) cascades to cross-project edges, but its
    own view only handles its own project, so the other side kept stale CPM dates and
    never heard the edge change (#4592). For each row (from ``cross_project_edge_rows``)
    this broadcasts ``dependency_created`` / ``dependency_deleted`` to every endpoint
    project not in ``skip_project_ids`` and enqueues one recalc per such project for
    *accepted* edges (a pending edge is inert to CPM), plus the program members that are
    no end of any row but whose float the change reaches
    (``program_schedule.members_to_recompute``). The broadcasts are deferred with
    ``transaction.on_commit``; each recalc writes its outbox row in the caller's
    transaction and defers only the dispatch. A caller that also enqueues its own project
    wraps both in ``collect_recalculates`` so the pending-row locks are taken in one
    sorted order. The payload is the bare edge id, as for the direct dependency endpoints.
    """
    if not rows:
        return
    from trueppm_api.apps.projects.program_schedule import enqueue_after_cross_edge_change
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import (
        collect_recalculates,
        enqueue_recalculate,
        recalc_lock_order,
    )
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    def _recalc(pid: str) -> None:
        enqueue_recalculate(pid, reason=ScheduleRequestReason.CROSS_PROJECT_DEPENDENCY)

    # Literal event types, one direct call per helper, so the WS freeze-test AST
    # scanner registers them. The helpers bind per-iteration values (no late-binding
    # lambda-in-a-loop).
    def _created(pid: str, dep_id: str) -> None:
        transaction.on_commit(
            lambda: broadcast_board_event(pid, "dependency_created", {"id": dep_id})
        )

    def _deleted(pid: str, dep_id: str) -> None:
        transaction.on_commit(
            lambda: broadcast_board_event(pid, "dependency_deleted", {"id": dep_id})
        )

    recalc: set[str] = set()
    accepted_ends: set[str] = set()
    for row in rows:
        ends = {row["pred_pid"], row["succ_pid"]}
        if not row["pending_acceptance"]:
            accepted_ends |= ends
            recalc |= ends - set(skip_project_ids)
        for pid in ends - set(skip_project_ids):
            (_created if created else _deleted)(pid, row["id"])
    with collect_recalculates():
        for pid in recalc_lock_order(recalc):
            _recalc(pid)
        if accepted_ends:
            enqueue_after_cross_edge_change(accepted_ends, was_accepted=not created, queued=recalc)


def soft_delete_task_with_cross_fanout(task: Any) -> None:
    """``task.soft_delete()`` plus recalc/notify of the far side of cascaded cross edges.

    The one place every single-task delete surface (REST destroy, sync upload) goes
    through, so none can cascade away a cross-project edge without telling the
    project on the other end (#4592). Edges are collected BEFORE the cascade.
    """
    from trueppm_api.apps.projects.models import cross_project_edge_rows, task_subtree

    rows = cross_project_edge_rows(tasks=task_subtree(task))
    task.soft_delete()
    fan_out_cross_project_edges(rows, created=False, skip_project_ids={str(task.project_id)})


def fan_out_deleted_cross_edges(
    rows: list[dict[str, Any]], *, skip_project_ids: set[str] | frozenset[str] = frozenset()
) -> None:
    """Fan out only the collected edges that are actually tombstoned now.

    For batch paths (``POST /tasks/bulk/``) that collect up front but where a delete op
    can be rejected or rolled back afterwards: one extra query keeps a live edge from
    being announced as deleted.
    """
    if not rows:
        return
    from trueppm_api.apps.projects.models import Dependency

    gone = {
        str(pk)
        for pk in Dependency.objects.filter(
            pk__in=[r["id"] for r in rows], is_deleted=True
        ).values_list("pk", flat=True)
    }
    fan_out_cross_project_edges(
        [r for r in rows if r["id"] in gone], created=False, skip_project_ids=skip_project_ids
    )
