"""The forecast band of a milestone, as one server fact in one shape (#1103, ADR-1724).

``GET /projects/{id}/forecast/`` (``milestone_confidence``), the overview's
``next_milestone.forecast`` and a sprint's ``target_milestone_detail.forecast`` all call
:func:`milestone_confidence`, so no two surfaces can describe one milestone differently.

Nothing is forecast here. The numbers are the latest ``ForecastSnapshot``
(``services.reforecast_bound_milestone``); this module only says whether there is a band,
why not when there is none, and whether the plan has moved since it was taken.

Velocity privacy (ADR-0104, ADR-0106 §3): the shape carries dates and the coarse tier.
``velocity_low`` / ``velocity_high`` are not fields of it, for any reader, so there is no
per-caller branch to forget.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from typing import Any

from django.db.models import TextChoices


class MilestoneForecastStatus(TextChoices):
    COMPUTED = "computed", "Computed"
    NOT_COMPUTED = "not_computed", "Not computed"


class MilestoneForecastReason(TextChoices):
    """Why a milestone has no band. Part of the public contract: clients branch on it."""

    NO_SPRINT_BOUND = "no_sprint_bound", "No open or completed sprint is bound to the milestone"
    NO_FORECAST_YET = "no_forecast_yet", "No forecast has been made since a sprint was bound"
    NO_COMPUTED_FINISH = "no_computed_finish", "The milestone had no computed finish date"
    NO_RANGE = (
        "no_range",
        (
            "Too little history, no points left, or recent sprint results too low "
            "or too uneven to give a range"
        ),
    )


class MilestoneForecastStaleReason(TextChoices):
    FINISH_MOVED = "finish_moved", "The computed finish has moved since the forecast"
    AGED = "aged", "The forecast is older than its sprint is long, and more than a week old"


def milestone_confidence(milestones: Iterable[Any]) -> dict[Any, dict[str, Any]]:
    """``{milestone_pk: forecast}`` for a page of milestone tasks.

    A constant number of queries whatever the page size, plus one calendar batch only
    when some milestone's finish differs from the one it was forecast on.

    A band is served only when it is one. With fewer than two closed sprints, no points
    left, or recent sprint results too low or too uneven to give a range (the low end
    reaches 0),
    the reforecast collapses P50 and P80 onto the computed finish; showing that as two
    equal percentiles would claim certainty nobody computed, so it is ``not_computed``
    with the reason ``no_range``.
    """
    from trueppm_api.apps.projects.models import ForecastSnapshot
    from trueppm_api.apps.scheduling.services import project_zones

    by_pk = {m.pk: m for m in milestones}
    if not by_pk:
        return {}
    bound = _bound_sprint_days(by_pk)
    snapshots = {
        snap.milestone_id: snap
        for snap in ForecastSnapshot.objects.filter(milestone_id__in=bound)
        .order_by("milestone_id", "-taken_at")
        .distinct("milestone_id")
    }
    usable = {pk: snap for pk, snap in snapshots.items() if _gap(snap) is None}

    out: dict[Any, dict[str, Any]] = {}
    if usable:
        project_ids = {by_pk[pk].project_id for pk in usable}
        zones = project_zones(project_ids)
        closes = _sprint_closes(project_ids)
        pairs = {pk: (by_pk[pk], snap) for pk, snap in usable.items()}
        moved = _finish_moved(pairs)
        deltas = _p80_deltas(pairs)
        for pk, snap in usable.items():
            project_id = by_pk[pk].project_id
            out[pk] = _computed(
                snap,
                zone=zones.get(project_id),
                closes=closes.get(project_id, []),
                finish_moved=pk in moved,
                p80_delta_days=deltas.get(pk),
                sprint_days=bound[pk],
            )
    for pk in by_pk:
        if pk in out:
            continue
        if pk not in bound:
            reason = MilestoneForecastReason.NO_SPRINT_BOUND
        elif pk not in snapshots:
            reason = MilestoneForecastReason.NO_FORECAST_YET
        else:
            reason = _gap(snapshots[pk]) or MilestoneForecastReason.NO_FORECAST_YET
        out[pk] = _not_computed(reason)
    return out


def project_milestone_confidence(project_id: Any) -> list[dict[str, Any]]:
    """Every milestone of a project that a sprint is bound to, with its forecast.

    Milestones without a band are listed too, with the reason: a reader that finds a
    milestone missing cannot tell "no forecast" from "not asked".
    """
    from trueppm_api.apps.projects.models import (
        Sprint,
        SprintState,
        Task,
        format_qualified_task_ref,
    )

    bound = (
        Sprint.objects.filter(project_id=project_id, is_deleted=False)
        .exclude(state=SprintState.CANCELLED)
        .exclude(target_milestone_id=None)
        .values("target_milestone_id")
    )
    milestones = list(
        Task.objects.filter(pk__in=bound, is_deleted=False)
        .select_related("project")
        .order_by("early_finish", "name", "pk")
    )
    forecasts = milestone_confidence(milestones)
    return [
        {
            "milestone_id": m.pk,
            "milestone_qualified_id": format_qualified_task_ref(m),
            "milestone_name": m.name,
            "forecast": forecasts[m.pk],
        }
        for m in milestones
    ]


def _gap(snap: Any) -> MilestoneForecastReason | None:
    """Why this snapshot holds no band, or ``None`` when it does."""
    from trueppm_api.apps.projects.models import ForecastBasis

    if snap.p50 is None or snap.p80 is None:
        return MilestoneForecastReason.NO_COMPUTED_FINISH
    # A velocity snapshot with no velocity range is the collapsed case. Read off the
    # stored range, not off ``p50 == p80``: a steady team can round to a real band
    # zero days wide, and that is a result.
    if snap.basis == ForecastBasis.VELOCITY_BAND and snap.velocity_low is None:
        return MilestoneForecastReason.NO_RANGE
    return None


def _bound_sprint_days(milestone_pks: Iterable[Any]) -> dict[Any, int]:
    """``{milestone_pk: days}`` for the milestones a live sprint is bound to.

    The length of the bound sprint, counted as the reforecast counts it (the mean, when
    several are bound). It is how long a forecast that refreshes at sprint close stays
    current.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState

    lengths: dict[Any, list[int]] = {}
    for pk, start, finish in (
        Sprint.objects.filter(target_milestone_id__in=milestone_pks, is_deleted=False)
        .exclude(state=SprintState.CANCELLED)
        .values_list("target_milestone_id", "start_date", "finish_date")
    ):
        lengths.setdefault(pk, []).append(max(1, (finish - start).days + 1))
    return {pk: round(sum(days) / len(days)) for pk, days in lengths.items()}


def _sprint_closes(project_ids: set[Any]) -> dict[Any, list[tuple[Any, str]]]:
    """``{project_id: [(closed_at, sprint name)]}``, newest close first."""
    from trueppm_api.apps.projects.models import Sprint, SprintState

    closes: dict[Any, list[tuple[Any, str]]] = {}
    for project_id, closed_at, name in (
        Sprint.objects.filter(
            project_id__in=project_ids,
            is_deleted=False,
            state=SprintState.COMPLETED,
            closed_at__isnull=False,
        )
        .order_by("-closed_at")
        .values_list("project_id", "closed_at", "name")
    ):
        closes.setdefault(project_id, []).append((closed_at, name))
    return closes


def _finish_moved(pairs: dict[Any, tuple[Any, Any]]) -> set[Any]:
    """Milestones whose computed finish is no longer the one they were forecast on.

    Compared in working time (#4178): a milestone shown on Monday instead of Friday
    evening has not moved. A milestone that has lost its finish has.
    """
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars
    from trueppm_api.apps.scheduling.finish_reading import (
        finish_shift_days,
        task_finish_at_day_start,
    )

    differs = {
        pk: (milestone, snap)
        for pk, (milestone, snap) in pairs.items()
        if milestone.early_finish != snap.cpm_finish
        # Same day, other edge of it: a real move, unless the old edge was not recorded.
        or snap.cpm_finish_at_day_start not in (None, task_finish_at_day_start(milestone))
    }
    comparable = {
        pk: pair for pk, pair in differs.items() if pair[0].early_finish and pair[1].cpm_finish
    }
    moved = set(differs) - set(comparable)
    if comparable:
        calendars = project_sched_calendars({m.project_id for m, _ in comparable.values()})
        for pk, (milestone, snap) in comparable.items():
            before = (snap.cpm_finish, snap.cpm_finish_at_day_start)
            after = (milestone.early_finish, task_finish_at_day_start(milestone))
            if finish_shift_days(before, after, calendars.get(str(milestone.project_id))) != 0:
                moved.add(pk)
    return moved


def _p80_deltas(pairs: dict[Any, tuple[Any, Any]]) -> dict[Any, int]:
    """Calendar days from each milestone's scheduled finish to its P80 (#1102); + = P80 later.

    A velocity band's P80 is the snapshot's ``cpm_finish`` plus a penalty in calendar days
    (``services._velocity_band_percentiles``), so it sits on the same edge of the day as
    that finish: its distance is the plain offset between the two dates. A finish that has
    moved since the snapshot shifts the answer by that move, measured in working time
    (#4178). A P80 that is not such an offset (a simulated finish day, or no
    ``cpm_finish``) is read as the end of its day. A milestone with no scheduled finish
    has no entry.
    """
    from trueppm_api.apps.projects.models import ForecastBasis
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars
    from trueppm_api.apps.scheduling.finish_reading import (
        finish_shift_days,
        task_finish_at_day_start,
    )

    # ``{pk: (live finish, the finish to measure to, days to add)}``
    readings: dict[Any, tuple[Any, Any, int]] = {}
    for pk, (milestone, snap) in pairs.items():
        if milestone.early_finish is None:
            continue
        live = (milestone.early_finish, task_finish_at_day_start(milestone))
        if snap.basis == ForecastBasis.VELOCITY_BAND and snap.cpm_finish is not None:
            target = (snap.cpm_finish, snap.cpm_finish_at_day_start)
            readings[pk] = (live, target, (snap.p80 - snap.cpm_finish).days)
        else:
            readings[pk] = (live, (snap.p80, False), 0)
    # An unrecorded edge (``None``) on the same day is not a difference.
    moved = {
        pk
        for pk, (live, target, _) in readings.items()
        if live[0] != target[0] or target[1] not in (None, live[1])
    }
    projects = {pairs[pk][0].project_id for pk in moved}
    calendars = project_sched_calendars(projects) if projects else {}
    deltas: dict[Any, int] = {}
    for pk, (live, target, offset) in readings.items():
        if pk in moved:
            calendar = calendars.get(str(pairs[pk][0].project_id))
            offset += finish_shift_days(live, target, calendar)
        deltas[pk] = offset
    return deltas


def _computed(
    snap: Any,
    *,
    zone: Any,
    closes: list[tuple[Any, str]],
    finish_moved: bool,
    p80_delta_days: int | None,
    sprint_days: int,
) -> dict[str, Any]:
    from django.utils import timezone

    from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
    from trueppm_api.apps.scheduling.risk_premium import STALE_AFTER_DAYS, run_age_days

    today: date = timezone.localdate(timezone=zone)
    age_days = run_age_days(snap.taken_at, today=today, zone=zone)
    stale_reason: str | None = None
    if finish_moved:
        stale_reason = MilestoneForecastStaleReason.FINISH_MOVED.value
    elif age_days is not None and age_days > max(STALE_AFTER_DAYS, sprint_days):
        stale_reason = MilestoneForecastStaleReason.AGED.value
    return {
        "status": MilestoneForecastStatus.COMPUTED.value,
        "reason": None,
        "p50": snap.p50,
        "p80": snap.p80,
        "p80_delta_days": p80_delta_days,
        "confidence": snap.confidence,
        "basis": snap.basis,
        "as_of": snap.taken_at,
        "as_of_sprint_name": next((n for at, n in closes if at <= snap.taken_at), None),
        "age_days": age_days,
        "is_stale": stale_reason is not None,
        "stale_reason": stale_reason,
        "definition": METRIC_DEFINITIONS["milestone_confidence"],
    }


def _not_computed(reason: MilestoneForecastReason) -> dict[str, Any]:
    from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS

    return {
        "status": MilestoneForecastStatus.NOT_COMPUTED.value,
        "reason": reason.value,
        "p50": None,
        "p80": None,
        "p80_delta_days": None,
        "confidence": None,
        "basis": None,
        "as_of": None,
        "as_of_sprint_name": None,
        "age_days": None,
        "is_stale": False,
        "stale_reason": None,
        "definition": METRIC_DEFINITIONS["milestone_confidence"],
    }
