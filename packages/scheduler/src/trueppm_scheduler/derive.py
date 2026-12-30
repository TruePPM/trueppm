"""Derivation graph for computed schedule values (ADR-0218).

The CPM engine (:mod:`trueppm_scheduler.engine`) computes each task's
``early_start`` / ``early_finish`` / ``late_start`` / ``late_finish`` /
``total_float`` / ``free_float`` as the ``max`` (forward pass) or ``min``
(backward pass) of a set of candidate constraints, then discards *which* term
won. This module recovers the **why**: for a single target value it replays the
engine's own constraint formulas — reusing the exact private helpers the passes
use — and reports the binding constraint, every candidate contribution, the lag
and calendar-snap contribution of each, and which pass set the value.

The derivation is faithful **by construction**, not guessed: it evaluates the
same ``max``/``min`` the engine evaluated, over inputs (the predecessors'/
successors' final early/late dates) taken from a completed
:class:`~trueppm_scheduler.engine.ScheduleResult`. Because those inputs are
already final, deriving one task's one value needs only the ``<= degree(task)``
dependency edges incident to the task, read from an index of the project built once
per result (:class:`_ScheduleIndex`) — no graph rebuild and no whole-network re-pass —
and the reported binding date equals the engine's
computed value (asserted by the library's unit tests). Nothing is fabricated: a
contribution is emitted only for a constraint the engine actually evaluates.

Monte Carlo percentile derivation (P50/P80/P95) is intentionally *not* here — the
"why" behind a percentile (``cpm_finish``, ``delta_vs_cpm``, the ADR-0140
sensitivity tornado) is already a first-class engine output surfaced by the API
(#987); the API layer composes it rather than recomputing it.
"""

from __future__ import annotations

import enum
import weakref
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import date, timedelta
from operator import attrgetter
from typing import Any

from trueppm_scheduler._slots import pickle_as_field_dict
from trueppm_scheduler.engine import (
    _START_ANCHORED,
    InvalidScheduleInput,
    ScheduleResult,
    _compute_scheduled_start,
    _detached_link_start,
    _edge_anchor,
    _effective_duration_days,
    _finish_from_start,
    _float_late_instant,
    _free_start_ref,
    _held_at_actual_start,
    _inheriting_paths,
    _Inheritors,
    _Instant,
    _instant_day,
    _is_complete,
    _late_display,
    _link_finish_ref,
    _link_start,
    _link_start_ref,
    _milestone_finish_bound,
    _milestone_latest,
    _milestone_proposal,
    _milestone_refs,
    _milestone_replay,
    _next_working_day,
    _prev_working_day,
    _reads_instant,
    _require_project,
    _resolve_task_calendars,
    _retreat_calendar_days,
    _safe_offset,
    _sf_latest_start,
    _start_from_finish,
    _start_is_recorded,
    _start_read_cap_on,
    _working_days_between,
    schedule,
)
from trueppm_scheduler.engine.backward import _ff_latest_finish
from trueppm_scheduler.engine.calendar_math import (
    _elapsed_working_days,
    _signed_working_days_between,
)
from trueppm_scheduler.engine.deadline import (
    _deadline_ceilings,
    _deadline_day,
    _deadline_windows,
    _DeadlineWindow,
    _held_start,
    _instant_float,
    _successor_refs,
)
from trueppm_scheduler.engine.digraph import _topological_order
from trueppm_scheduler.engine.errors import UnknownTaskError as UnknownTaskError
from trueppm_scheduler.engine.errors import _result_date
from trueppm_scheduler.engine.forward import _data_date_floor
from trueppm_scheduler.engine.graph import _build_graph
from trueppm_scheduler.engine.milestones import _edge_bound, _inherits_reading, _milestone_link
from trueppm_scheduler.engine.results import _DERIVE_INDEX_ATTR, _scheduled_from
from trueppm_scheduler.engine.validate import _reject_children_map, _validate_project
from trueppm_scheduler.models import (
    Calendar,
    Dependency,
    DependencyType,
    Project,
    Task,
    _short_list,
    _short_repr,
)


class Quantity(enum.StrEnum):
    """A computed schedule value whose derivation can be explained.

    Values match the corresponding :class:`~trueppm_scheduler.models.Task`
    attribute names, so ``Quantity.EARLY_START.value == "early_start"``. This
    casing is a public contract (the API mirrors these strings as query values).
    A ``StrEnum``, so a member compares equal to (and serializes as) its value.
    Seven members: the four dates and two floats below, and ``SCHEDULED_START``.
    """

    #: Start of the remaining work (forward pass).
    EARLY_START = "early_start"
    #: Finish of the remaining work and of the whole span (forward pass).
    EARLY_FINISH = "early_finish"
    #: Latest start that delays no project finish or deadline (backward pass).
    LATE_START = "late_start"
    #: Latest finish that delays no project finish or deadline (backward pass).
    LATE_FINISH = "late_finish"
    #: Slack before the project finish moves or a deadline is missed (float pass).
    TOTAL_FLOAT = "total_float"
    #: Slack before a successor moves (float pass).
    FREE_FLOAT = "free_float"
    #: The task's span start (ADR-0752), as distinct from ``early_start``'s
    #: remaining-work window. ``scheduled_finish`` is deliberately NOT a
    #: member here — it is always identical to ``early_finish``, and a second
    #: name for one quantity in this allow-list would invite a client to ask
    #: the same question twice and get two answers (ADR-0752 §5).
    SCHEDULED_START = "scheduled_start"


class DerivationPass(enum.StrEnum):
    """Which part of the CPM algorithm produced a derived value."""

    FORWARD = "forward"
    BACKWARD = "backward"
    FLOAT = "float"


class ContributionKind(enum.StrEnum):
    """The constraint category of one :class:`DerivationContribution`.

    The complete set the engine emits. A ``StrEnum``, so a member compares equal
    to (and serializes as) its value. A later release may add a member, so a
    consumer switching on the kind should keep a default branch; renaming or
    removing a value is a breaking change.
    """

    #: The project start date floors the value.
    PROJECT_START = "project_start"
    #: The data date (``status_date``) floors the remaining work's start.
    DATA_DATE = "data_date"
    #: The task's own ``planned_start`` (start-no-earlier-than) floors its start.
    PLANNED_START_SNET = "planned_start_snet"
    #: The task's recorded ``actual_start`` pins the value.
    ACTUAL_START = "actual_start"
    #: The task's recorded ``actual_finish`` pins the value.
    ACTUAL_FINISH = "actual_finish"
    #: A predecessor's finish-to-start link constrains the start.
    PREDECESSOR_FS = "predecessor_fs"
    #: A predecessor's start-to-start link constrains the start.
    PREDECESSOR_SS = "predecessor_ss"
    #: A predecessor's finish-to-finish link constrains the finish.
    PREDECESSOR_FF = "predecessor_ff"
    #: A predecessor's start-to-finish link constrains the finish.
    PREDECESSOR_SF = "predecessor_sf"
    #: The project finish bounds the backward pass for a task with no successor.
    PROJECT_FINISH = "project_finish"
    #: The task's own ``planned_finish`` (a deadline) bounds its late finish. Added in
    #: 0.5; listed only when the deadline is before the project finish.
    DEADLINE = "deadline"
    #: A successor's finish-to-start link bounds the late finish.
    SUCCESSOR_FS = "successor_fs"
    #: A successor's start-to-start link bounds the late start.
    SUCCESSOR_SS = "successor_ss"
    #: A successor's finish-to-finish link bounds the late finish.
    SUCCESSOR_FF = "successor_ff"
    #: A successor's start-to-finish link bounds the late start.
    SUCCESSOR_SF = "successor_sf"
    #: The task's own ``early_start``, listed as a reference or as the start of the
    #: slack span in a float derivation. A completed task's late start cites this
    #: kind too, with the task's own ``late_start``.
    EARLY_START = "early_start"
    #: The task's own ``early_finish``, listed as a reference. A completed task's
    #: late finish cites this kind too, with the task's own ``late_finish``.
    EARLY_FINISH = "early_finish"
    #: The task's own ``late_start``, the far end of the slack span in a float
    #: derivation (never the binding term).
    LATE_START = "late_start"
    #: A successor's slack in a free-float derivation: how far the task can slip
    #: before it pushes that successor. The smallest one is binding.
    SUCCESSOR_FREE_SLACK = "successor_free_slack"
    #: Free float falls back to total float when no live successor bounds the slip
    #: (the value is zero when total float is negative).
    TOTAL_FLOAT = "total_float"
    #: The finish is laid forward from the start on the task's calendar: by the
    #: remaining duration, or by the full duration for a completed task.
    DURATION_FROM_EARLY_START = "duration_from_early_start"
    #: An FF or SF finish constraint pulled the start back below every start
    #: constraint (the engine's early-finish pullback branch).
    EARLY_FINISH_PULLBACK = "early_finish_pullback"
    #: The late start is the late finish less the task's duration on its calendar.
    DURATION_FROM_LATE_FINISH = "duration_from_late_finish"
    #: An SS or SF successor pulled the late start below the late-finish-derived
    #: start, so the late finish is that start plus the duration.
    DURATION_FROM_LATE_START = "duration_from_late_start"
    #: The late window raised to the early window by
    #: ``engine._apply_late_dates``, reachable whenever an early date sits on a
    #: non-working day (a recorded actual the engine keeps verbatim) and, through
    #: the LS-pullback branch, on a working-day ``early_finish`` too (#3963).
    LATE_WINDOW_FLOOR = "late_window_floor"
    #: A start computed, not recorded: the calendar back-off of the task's full
    #: duration from its finish. Cited for ``scheduled_start`` of an in-progress task
    #: with no ``actual_start`` (ADR-0752), and for ``early_start`` of a completed one
    #: whose finish is recorded or capped at the data date.
    FULL_DURATION_BACKOFF = "full_duration_backoff"


# Which pass produced each quantity — a fixed fact of the CPM algorithm.
_PASS_FOR_QUANTITY: dict[Quantity, DerivationPass] = {
    Quantity.EARLY_START: DerivationPass.FORWARD,
    Quantity.EARLY_FINISH: DerivationPass.FORWARD,
    Quantity.LATE_START: DerivationPass.BACKWARD,
    Quantity.LATE_FINISH: DerivationPass.BACKWARD,
    Quantity.TOTAL_FLOAT: DerivationPass.FLOAT,
    Quantity.FREE_FLOAT: DerivationPass.FLOAT,
    Quantity.SCHEDULED_START: DerivationPass.FORWARD,
}


@pickle_as_field_dict
@dataclass(slots=True, kw_only=True)
class DerivationContribution:
    """One candidate constraint that participated in computing a value.

    Exactly one contribution in a :class:`Derivation` carries ``is_binding=True``
    — the term the engine's ``max``/``min`` selected (its ``imposed_date`` equals
    the derived value for a date quantity). ``calendar_days_added`` is the number
    of days the calendar's own reading moved the raw offset (lag/duration arithmetic
    is calendar-agnostic; the calendar's own contribution is this snap), computed as
    ``(snapped_working_day - raw_offset).days`` — never estimated. It is negative
    when the successor's calendar reads a zero-lag or lead FF/SF anchor back to its
    last working day (ADR-1574, #4639).

    Attributes:
        kind: Constraint category, a :class:`ContributionKind` member such as
            ``project_start``, ``predecessor_fs`` or ``total_float``.
        source_task_id: Driving predecessor or successor task id for a link term;
            ``None`` for an anchor.
        source_task_name: The driving task's name, for citation; ``None`` for
            anchors.
        dep_type: The link's :class:`~trueppm_scheduler.DependencyType`
            (``FS``/``SS``/``FF``/``SF``); ``None`` for anchors.
        lag_days: Signed lag in calendar days on the link; ``None`` for anchors.
        imposed_date: The date this constraint forced onto the target; ``None``
            for a float slack term.
        calendar_days_added: Days the working-day snap added to the raw offset
            (negative when the successor's calendar read the anchor back);
            ``None`` when not applicable.
        slack_days: Working-day slack this term allows; ``None`` when not
            applicable.
        is_binding: ``True`` on the single contribution the engine selected.
    """

    #: Constraint category.
    kind: ContributionKind
    #: The driving predecessor/successor task id for a link term; ``None`` for an
    #: anchor (project start/finish, data date, SNET, recorded actual).
    source_task_id: str | None = None
    #: The driving task's human-readable name, for citation; ``None`` for anchors.
    source_task_name: str | None = None
    #: Dependency type of the link (``FS``/``SS``/``FF``/``SF``); ``None`` for anchors.
    dep_type: DependencyType | None = None
    #: Signed lag in calendar days on the link; ``None`` for anchors.
    lag_days: int | None = None
    #: The date this constraint forced onto the target; ``None`` for a float slack term.
    imposed_date: date | None = None
    #: Days the snap added to the raw offset (negative when read back); ``None`` when N/A.
    calendar_days_added: int | None = None
    #: Working-day slack this term allows (free-float successor slack / total-float span).
    slack_days: int | None = None
    is_binding: bool = False

    def to_dict(self) -> dict[str, Any]:
        """Return this contribution as a JSON-serializable dict.

        Returns:
            The contribution's fields with dates rendered as ISO-8601 strings, so
            an explanation can be serialized straight to an API response.
        """
        return {
            "kind": str(self.kind),
            "source_task_id": self.source_task_id,
            "source_task_name": self.source_task_name,
            "dep_type": str(self.dep_type) if self.dep_type is not None else None,
            "lag_days": self.lag_days,
            "imposed_date": self.imposed_date.isoformat() if self.imposed_date else None,
            "calendar_days_added": self.calendar_days_added,
            "slack_days": self.slack_days,
            "is_binding": self.is_binding,
        }


@pickle_as_field_dict
@dataclass(slots=True, kw_only=True)
class Derivation:
    """The server-computed *why* behind one computed schedule value.

    ``value`` is an ISO-8601 date string for a date quantity, or an integer count
    of working days for ``total_float`` / ``free_float``. ``binding`` is the single
    contribution the engine selected; ``contributions`` is every candidate it
    weighed (with the binding one flagged), so a consumer can show not just the
    winner but what it beat.

    Attributes:
        task_id: Id of the task the value belongs to.
        task_name: The task's name.
        quantity: Which value is explained, a :class:`Quantity` member such as
            ``early_start`` or ``total_float``.
        value: The derived value: an ISO-8601 date string, or an integer count
            of working days for the float quantities; ``None`` when absent.
        pass_: Which pass produced it, a :class:`DerivationPass` member
            (``forward``, ``backward`` or ``float``). Serialized as ``"pass"``; the
            underscore avoids the Python keyword.
        is_critical: Whether the task is on the critical path.
        binding: The contribution the engine selected, or ``None``.
        contributions: Every candidate weighed, with the binding one flagged.
    """

    task_id: str
    task_name: str
    quantity: Quantity
    value: str | int | None
    pass_: DerivationPass
    is_critical: bool
    binding: DerivationContribution | None
    contributions: list[DerivationContribution] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        """Return this derivation as a JSON-serializable dict.

        Note:
            The ``pass_`` attribute is emitted under the key ``"pass"`` — the
            trailing underscore exists only because ``pass`` is a Python keyword,
            and the wire contract uses the unsuffixed name.

        Returns:
            The derivation's fields, with ``binding`` and each entry of
            ``contributions`` recursively converted.
        """
        return {
            "task_id": self.task_id,
            "task_name": self.task_name,
            "quantity": str(self.quantity),
            "value": self.value,
            "pass": str(self.pass_),
            "is_critical": self.is_critical,
            "binding": self.binding.to_dict() if self.binding else None,
            "contributions": [c.to_dict() for c in self.contributions],
        }


def _cal_for(
    task_id: str,
    calendar: Calendar,
    task_calendars: dict[str, Calendar] | None,
) -> Calendar:
    """The calendar governing ``task_id``'s own date arithmetic (ADR-0120 D3)."""
    if task_calendars is None:
        return calendar
    return task_calendars.get(task_id, calendar)


def _days_between(a: date, b: date) -> int:
    """Signed calendar-day delta ``(b - a).days`` — the calendar-snap contribution."""
    return (b - a).days


def _completed_forward_contribs(
    task: Task,
    cal: Calendar,
    project_start: date,
    *,
    want_finish: bool,
    status_date: date | None = None,
) -> list[DerivationContribution]:
    """Provenance for a completed task, which the engine pins out of network logic (ADR-0136).

    Mirrors ``engine._pinned_placement``, and never cites a predecessor link: no
    predecessor moves a completed task. An ``actual_start`` / ``actual_finish`` term is
    emitted only for a *recorded* actual and carries the recorded day. A date the
    engine worked out from the duration says so instead: ``duration_from_early_start``
    for a finish laid forward from the start, ``full_duration_backoff`` for a start
    laid back from the finish. Citing an actual for one of those told a user (and an
    agent) that a fact was recorded when nobody recorded it.

    With no actuals at all the anchor is the un-floored project start, or the
    ``planned_start`` (SNET) when that is later (#4343). A zero-duration task is one
    instant, so whatever pins one of its dates binds both.
    """
    full_days = task.duration.days
    binds_start = not want_finish or full_days == 0
    binds_finish = want_finish or full_days == 0

    def backed_off_start() -> DerivationContribution:
        return DerivationContribution(
            kind=ContributionKind.FULL_DURATION_BACKOFF,
            imposed_date=task.early_start,
            slack_days=full_days,
            is_binding=not want_finish,
        )

    def laid_forward_finish() -> DerivationContribution:
        return DerivationContribution(
            kind=ContributionKind.DURATION_FROM_EARLY_START,
            imposed_date=task.early_finish,
            slack_days=full_days,
            is_binding=want_finish,
        )

    if task.actual_finish is not None:
        contribs = [
            DerivationContribution(
                kind=ContributionKind.ACTUAL_FINISH,
                imposed_date=task.actual_finish,
                is_binding=binds_finish,
            )
        ]
        if task.actual_start is not None:
            # A closed milestone is pinned at (actual_finish, actual_finish) by the
            # engine (#4458), so its actual_start is context only.
            contribs.append(
                DerivationContribution(
                    kind=ContributionKind.ACTUAL_START,
                    imposed_date=task.actual_start,
                    is_binding=not binds_finish,
                )
            )
        elif full_days:
            contribs.append(backed_off_start())
        return contribs

    if task.actual_start is not None:
        contribs = [
            DerivationContribution(
                kind=ContributionKind.ACTUAL_START,
                imposed_date=task.actual_start,
                is_binding=binds_start,
            )
        ]
        if not full_days:
            return contribs
        # The engine caps the full span at the data date but keeps the recorded start,
        # so a finish short of that span is the data date's doing, not the duration's.
        # Read off the engine's own placement so the two cannot disagree on the gate.
        full_finish = _finish_from_start(task.actual_start, full_days, cal)
        if (
            status_date is not None
            and task.early_finish is not None
            and task.early_finish < full_finish
        ):
            contribs.append(
                DerivationContribution(
                    kind=ContributionKind.DATA_DATE,
                    imposed_date=task.early_finish,
                    calendar_days_added=_days_between(status_date, task.early_finish),
                    is_binding=want_finish,
                )
            )
        else:
            contribs.append(laid_forward_finish())
        return contribs

    # 100%-complete with no recorded actuals: full duration from the later of the
    # un-floored project start and the SNET — exactly the two terms
    # engine._pinned_placement compares, with the one it picked flagged. The data date
    # is not a start candidate (completed work is historical), but it caps the finish
    # (#4539): when that span would run past it, the data date sets the finish, the
    # start is backed off from there, and the anchors are context only.
    start_base = _next_working_day(project_start, cal)
    anchors = [
        DerivationContribution(
            kind=ContributionKind.PROJECT_START,
            imposed_date=start_base,
            calendar_days_added=_days_between(project_start, start_base),
        )
    ]
    if task.planned_start is not None:
        snet = _next_working_day(task.planned_start, cal)
        anchors.append(
            DerivationContribution(
                kind=ContributionKind.PLANNED_START_SNET,
                imposed_date=snet,
                calendar_days_added=_days_between(task.planned_start, snet),
            )
        )
    latest = max(c.imposed_date for c in anchors if c.imposed_date is not None)
    # Same gate as the engine: a data date on or before the project start caps
    # nothing (#4635); one after it caps even on the start's own day (#5184).
    if (
        status_date is not None
        and status_date > project_start
        and _finish_from_start(latest, full_days, cal) > status_date
    ):
        cap = _prev_working_day(status_date, cal)
        capped = [
            DerivationContribution(
                kind=ContributionKind.DATA_DATE,
                imposed_date=cap,
                calendar_days_added=_days_between(status_date, cap),
                is_binding=binds_finish,
            )
        ]
        if full_days:
            capped.append(backed_off_start())
        return [*capped, *anchors]
    if binds_start:
        # The later anchor binds; a tie keeps the first, as _flag_binding does
        # for anchors.
        next(c for c in anchors if c.imposed_date == latest).is_binding = True
    return [*anchors, laid_forward_finish()] if full_days else anchors


def _derive_scheduled_start(
    task: Task, cal: Calendar
) -> tuple[str | None, list[DerivationContribution]]:
    """Explain ``scheduled_start`` (ADR-0752 §2): the task's span start.

    Mirrors :func:`engine._compute_scheduled_start`'s branches, each with its own
    honest citation:

    - Not started or complete: the remaining-work window *is* the span, so the
      binding citation is ``early_start`` itself.
    - In progress with a recorded ``actual_start``: that actual is the binding
      citation — work began when it began, however long ago, regardless of what
      the network would otherwise compute.
    - In progress with no ``actual_start``: the binding citation is the
      full-duration calendar back-off from ``early_finish`` (unaffected by
      progress — remaining work still ends when the task ends), so the
      contribution carries the ``early_finish`` it was computed from and the
      full duration (in ``slack_days``, following ``_forward_duration_binding``'s
      precedent of citing a duration count there). With no remaining work
      (``zero_remaining``, ADR-1474) the span is the elapsed days alone, backed off
      from the instant the task is placed on, so the count cited is those days.
    """
    early_start = _result_date(task, "early_start")
    early_finish = _result_date(task, "early_finish")
    if _is_complete(task) or (task.percent_complete or 0.0) <= 0:
        contribs = [
            DerivationContribution(
                kind=ContributionKind.EARLY_START, imposed_date=early_start, is_binding=True
            )
        ]
        return early_start.isoformat(), contribs

    if task.actual_start is not None:
        contribs = [
            DerivationContribution(
                kind=ContributionKind.ACTUAL_START, imposed_date=task.actual_start, is_binding=True
            )
        ]
        return task.actual_start.isoformat(), contribs

    full_days = task.duration.days
    scheduled_start = _start_from_finish(early_finish, full_days, cal)
    if task.zero_remaining and full_days > 0:
        full_days = _elapsed_working_days(full_days, task.percent_complete or 0.0)
        scheduled_start = _compute_scheduled_start(task, cal)
    contribs = [
        DerivationContribution(
            kind=ContributionKind.EARLY_FINISH, imposed_date=early_finish, is_binding=False
        ),
        DerivationContribution(
            kind=ContributionKind.FULL_DURATION_BACKOFF,
            imposed_date=scheduled_start,
            slack_days=full_days,
            is_binding=True,
        ),
    ]
    return scheduled_start.isoformat(), contribs


@dataclass(frozen=True)
class _LinkContext:
    """Milestone facts about one link, for replaying the #4079 instant rule.

    ``pred_instant`` is the predecessor's milestone instant (``None`` for ordinary
    work), ``pred_cal`` its calendar, and ``to_milestone`` whether the target is one.
    """

    pred_instant: _Instant | None = None
    pred_cal: Calendar = field(default_factory=Calendar)
    to_milestone: bool = False


# Provenance kind + label per dependency type, mirroring ``engine._forward_pass``.
_FORWARD_PRED_KIND: dict[DependencyType, ContributionKind] = {
    DependencyType.FS: ContributionKind.PREDECESSOR_FS,
    DependencyType.SS: ContributionKind.PREDECESSOR_SS,
    DependencyType.FF: ContributionKind.PREDECESSOR_FF,
    DependencyType.SF: ContributionKind.PREDECESSOR_SF,
}


def _pred_forward_contribution(
    pred: Task,
    dep_type: DependencyType,
    lag: timedelta,
    cal: Calendar,
    link: _LinkContext | None = None,
    keys: dict[int, tuple[date, bool]] | None = None,
) -> DerivationContribution:
    """One predecessor's early-* contribution, snapped to a working day.

    Reproduces the FS/SS/FF/SF anchoring of ``engine._edge_anchor``: FS/FF read
    the predecessor's ``early_finish`` (FS with the extra +1 inclusive→exclusive
    interval day), SS its start, and SF the last working day *before* its start on
    the predecessor's calendar (#4145) — the day before it with a positive lag
    (#4333); then ``engine._edge_bound`` places the bound on the successor's
    calendar: ``next_wd(anchor + lag)``, except a zero-lag or lead FF/SF link
    reads the anchor back first, ``next_wd(prev_wd_succ(anchor) + lag)``
    (ADR-1574, #4639). ``calendar_days_added`` is then negative when that read-back
    moves the bound earlier than the raw ``anchor + lag``. The start
    is ``engine._link_start``'s (#4523): a started task's recorded
    ``actual_start``; for in-progress work with none, its derived
    ``scheduled_start``; otherwise its ``early_start``.

    Milestones (#4079): a milestone predecessor anchors on its instant
    (``engine._edge_anchor``), and a milestone *target* is shown on the day of the
    raw instant the link proposes (``engine._milestone_proposal``, where FF into a
    milestone is FS, #4272). ``keys`` then receives
    the instant and its start-of-day reading, the key the engine compares on.
    """
    _result_date(pred, "early_start")
    pred_finish = _result_date(pred, "early_finish")
    ctx = link or _LinkContext()
    pred_instant = ctx.pred_instant
    anchor = _edge_anchor(
        dep_type,
        _link_start(pred),
        pred_finish,
        None if pred_instant is None else pred_instant[0],
        ctx.pred_cal,
        lag,
    )
    raw = _safe_offset(anchor, lag)
    imposed = _edge_bound(dep_type, anchor, lag, cal)
    key: tuple[date, bool] | None = None
    if ctx.to_milestone:
        # engine._place_milestone's own proposal (#4079, #4272): the link's anchor
        # instant plus the lag, unsnapped, with FF into a milestone read as FS.
        raw, start_display = _milestone_proposal(
            dep_type,
            lag,
            _link_start(pred),
            pred_finish,
            pred_instant,
            ctx.pred_cal,
            cal,
        )
        imposed = _instant_day(raw, start_display, cal)
        key = (raw, start_display)
    contribution = DerivationContribution(
        kind=_FORWARD_PRED_KIND[dep_type],
        source_task_id=pred.id,
        source_task_name=pred.name,
        dep_type=dep_type,
        lag_days=lag.days,
        imposed_date=imposed,
        calendar_days_added=_days_between(raw, imposed),
    )
    if keys is not None and key is not None:
        keys[id(contribution)] = key
    return contribution


def _flag_latest_instant(
    terms: list[DerivationContribution],
    keys: dict[int, tuple[date, bool]],
    shown: date | None = None,
) -> None:
    """Flag the term proposing the latest instant, as ``engine._place_milestone`` picks it.

    A floor term (no key) proposes the start of its own day. Among tied terms, the
    ones whose ``imposed_date`` is ``shown`` (the day the engine shows the milestone
    on) are kept first; among those, a real predecessor link wins, as
    :func:`_flag_binding` does.

    Why the shown day comes first: two terms can propose the same working-time
    position yet name different days. A link reaching the end of Saturday and a
    Sunday ``actual_start`` are one instant; the engine shows the verbatim Sunday,
    while the link's own imposed day is the Monday after it. Preferring the link
    there named a binding term whose ``imposed_date`` contradicts the value it is
    meant to explain — ``DerivationContribution`` promises they are equal.
    """

    def key_of(c: DerivationContribution) -> tuple[date, bool]:
        if id(c) in keys:
            return keys[id(c)]
        assert c.imposed_date is not None
        return (c.imposed_date, True)

    best = max(key_of(c) for c in terms)
    winners = [c for c in terms if key_of(c) == best]
    on_shown = [c for c in winners if shown is not None and c.imposed_date == shown]
    pool = on_shown or winners
    chosen = next((c for c in pool if c.source_task_id is not None), pool[0])
    chosen.is_binding = True


def _derive_forward(
    task: Task,
    preds: list[tuple[Task, DependencyType, timedelta]],
    cal: Calendar,
    project_start: date,
    status_date: date | None,
    *,
    want_finish: bool,
    links: list[_LinkContext] | None = None,
) -> tuple[str | int | None, list[DerivationContribution]]:
    """Replay :func:`engine._forward_pass` for one node, recording provenance.

    Returns the value (ISO date string) and the candidate contributions, with the
    binding one flagged. ``want_finish`` selects ``early_finish`` vs ``early_start``.
    ``links`` carries each predecessor's milestone context, parallel to ``preds``.
    """
    # Completed tasks are pinned and taken out of network logic (engine ADR-0136,
    # #4343); the honest binding is the recorded actual or the project start / SNET,
    # never a predecessor link.
    if _is_complete(task):
        contribs = _completed_forward_contribs(
            task, cal, project_start, want_finish=want_finish, status_date=status_date
        )
        value = task.early_finish if want_finish else task.early_start
        return (value.isoformat() if value else None, contribs)

    # --- Early-start candidates (mirror engine._forward_pass) ---
    # A task with an SF link is not floored at the project start (engine._sf_linked,
    # #4218/#4220), so that term is not a candidate for it and must not be offered.
    sf_linked = any(dep_type is DependencyType.SF for _, dep_type, _ in preds)
    contribs = _forward_floor_contribs(
        task, cal, project_start, status_date, include_project_start=not sf_linked
    )

    # FS/SS impose the early start (appended in-line); FF/SF impose the early finish
    # and are collected separately so the binding resolution below can flag them.
    ef_terms: list[DerivationContribution] = []
    ctxs = links if links is not None else [_LinkContext() for _ in preds]
    to_milestone = any(c.to_milestone for c in ctxs) if ctxs else False
    keys: dict[int, tuple[date, bool]] = {}
    for (pred, dep_type, lag), ctx in zip(preds, ctxs, strict=True):
        contribution = _pred_forward_contribution(pred, dep_type, lag, cal, ctx, keys)
        if dep_type in (DependencyType.FF, DependencyType.SF):
            ef_terms.append(contribution)
        else:
            contribs.append(contribution)

    if to_milestone:
        # A milestone is one instant (#4079): every term competes for the same
        # date, and its start and finish are that date.
        contribs.extend(ef_terms)
        _flag_latest_instant(contribs, keys, task.early_start)
        value = task.early_finish if want_finish else task.early_start
        return (value.isoformat() if value else None, contribs)

    # A snapshot, not a filter: every FF/SF term went to ``ef_terms`` above, so
    # ``contribs`` holds only early-start candidates until the extend below.
    es_terms = list(contribs)
    contribs.extend(ef_terms)

    value, derived = _resolve_forward_binding(task, es_terms, ef_terms, want_finish=want_finish)
    if derived is not None:
        contribs.append(derived)

    return (value.isoformat() if value else None, contribs)


def _resolve_forward_binding(
    task: Task,
    es_terms: list[DerivationContribution],
    ef_terms: list[DerivationContribution],
    *,
    want_finish: bool,
) -> tuple[date | None, DerivationContribution | None]:
    """Flag whichever candidate produced the engine's authoritative value.

    The engine's final values come from the ``ScheduleResult`` and are authoritative;
    this only decides which candidate to mark as binding. Start is bound by the ES
    term whose ``imposed_date`` equals the final ``early_start``; finish, by an EF
    term (FF/SF) when one drove it, else derived from the start (duration expansion).

    ``_flag_binding`` marks the matching term in place and returns it; ``None`` means
    no candidate produced the engine's value, so the second element of the returned
    tuple is the derived term that explains it.
    """
    if want_finish:
        derived = (
            None
            if _flag_binding(ef_terms, task.early_finish) is not None
            else _forward_duration_binding(task)
        )
        return task.early_finish, derived

    derived = (
        None
        if _flag_binding(es_terms, task.early_start) is not None
        else _forward_pullback_binding(task, ef_terms)
    )
    return task.early_start, derived


def _forward_floor_contribs(
    task: Task,
    cal: Calendar,
    project_start: date,
    status_date: date | None,
    *,
    include_project_start: bool = True,
) -> list[DerivationContribution]:
    """Return the non-network early-start candidates for a task.

    These are project start, data date, SNET, and — for in-progress work — the
    recorded ``actual_start`` floor.

    ``include_project_start`` is false for a task with an SF link, whose
    project-start floor is ``min(project start, SF placement)`` and never binds
    (#4218, #4220). Such a task takes no data date on or before the project start
    either (``engine._data_date_floor``, #4635, #5184), so none is offered: a candidate the
    engine never considered would read as a floor it ignored. Its SNET is offered
    wherever it falls, as the engine keeps it verbatim on an SF-linked task.

    ``actual_start`` (ADR-0132 §2, #2621) is only reachable here for a task that
    is not complete (``_derive_forward`` routes completed tasks through
    :func:`_completed_forward_contribs` instead); it is emitted unsnapped, unlike
    the calendar-anchored terms, mirroring ``engine._forward_pass``: actuals are
    truth and are never renegotiated onto a working day.
    """
    contribs: list[DerivationContribution] = []
    start_base = _next_working_day(project_start, cal)

    def offered(floor: date) -> bool:
        return include_project_start or _data_date_floor(floor, project_start, cal) is not None

    if include_project_start:
        contribs.append(
            DerivationContribution(
                kind=ContributionKind.PROJECT_START,
                imposed_date=start_base,
                calendar_days_added=_days_between(project_start, start_base),
            )
        )
    if status_date is not None and offered(status_date):
        snapped = _next_working_day(status_date, cal)
        contribs.append(
            DerivationContribution(
                kind=ContributionKind.DATA_DATE,
                imposed_date=snapped,
                calendar_days_added=_days_between(status_date, snapped),
            )
        )
    if task.actual_start is not None:
        contribs.append(
            DerivationContribution(
                kind=ContributionKind.ACTUAL_START,
                imposed_date=task.actual_start,
            )
        )
    if task.planned_start is not None:
        snapped = _next_working_day(task.planned_start, cal)
        contribs.append(
            DerivationContribution(
                kind=ContributionKind.PLANNED_START_SNET,
                imposed_date=snapped,
                calendar_days_added=_days_between(task.planned_start, snapped),
            )
        )
    return contribs


def _forward_duration_binding(task: Task) -> DerivationContribution:
    """Finish derived from the (start + duration) expansion, not an FF/SF term.

    The date this term produces is the ``early_finish`` itself.
    """
    return DerivationContribution(
        kind=ContributionKind.DURATION_FROM_EARLY_START,
        imposed_date=task.early_finish,
        is_binding=True,
        slack_days=_effective_duration_days(task),
    )


def _forward_pullback_binding(
    task: Task, ef_terms: list[DerivationContribution]
) -> DerivationContribution:
    """Rare: an FF/SF finish constraint pulled the start back below every ES term.

    This is the engine's EF-pullback branch. The finish driver is the honest cause;
    the date it forces onto the start is the ``early_start`` itself.
    """
    # The engine pulls back from the *latest* EF bound (``max(ef_constraints)``), so
    # that is the driver. An SF-linked task (#4218) reaches this with several SF terms
    # and no ES term at all, where the earliest one would name the wrong link.
    driver = max(ef_terms, key=lambda c: c.imposed_date or date.min) if ef_terms else None
    return DerivationContribution(
        kind=ContributionKind.EARLY_FINISH_PULLBACK,
        source_task_id=driver.source_task_id if driver else None,
        source_task_name=driver.source_task_name if driver else None,
        dep_type=driver.dep_type if driver else None,
        lag_days=driver.lag_days if driver else None,
        imposed_date=task.early_start,
        is_binding=True,
    )


def _derive_backward(
    task: Task,
    succs: list[tuple[Task, DependencyType, timedelta]],
    cal: Calendar,
    project_finish: date,
    *,
    want_start: bool,
    refs: _RefsFn | None = None,
    milestone_day: _DayFn | None = None,
    finish_instant: date | None = None,
    early_instant: date | None = None,
    milestone_ids: frozenset[str] = frozenset(),
    succ_cal_of: Callable[[str], Calendar] | None = None,
    deadline: date | None = None,
) -> tuple[str | int | None, list[DerivationContribution]]:
    """Replay :func:`engine._backward_pass` for one node, recording provenance.

    ``deadline`` is the latest finish day the task's own deadline allows, or for a
    milestone the latest instant (ADR-1763); deadlines downstream arrive through the
    successors' references.

    ``refs`` maps a successor to the ``(start, finish)`` references it offers (its
    late dates, or a milestone's instant positions). ``milestone_day`` is set when
    this task is a milestone (#4079): it shows a late *instant* bound as the day the
    engine would display for it, so each term is comparable with the value.
    """
    if _is_complete(task):
        # Completed → late == early → zero float. Each late date is the task's own
        # pinned date: the project finish does not hold finished work, so citing it
        # with this task's date named a finish the project does not have.
        contribs = [
            DerivationContribution(
                kind=ContributionKind.EARLY_START,
                imposed_date=task.late_start,
                is_binding=want_start,
            ),
            DerivationContribution(
                kind=ContributionKind.EARLY_FINISH,
                imposed_date=task.late_finish,
                is_binding=not want_start,
            ),
        ]
        value = task.late_start if want_start else task.late_finish
        return (value.isoformat() if value else None, contribs)

    if _start_is_recorded(task) and (milestone_day is None or _detached_link_start(task)):
        # An SS/SF link out of a started task measures from its recorded start and
        # bounds nothing its remaining work can do (engine._start_fixed_link, #4523),
        # also once no work remains (ADR-1474).
        succs = [s for s in succs if s[1] not in (DependencyType.SS, DependencyType.SF)]
    bounds: dict[int, date] = {}
    lf_terms, ls_terms = _backward_successor_terms(
        succs,
        cal,
        project_finish,
        refs=refs,
        milestone_day=milestone_day,
        finish_instant=finish_instant,
        bounds_out=bounds,
        milestone_ids=milestone_ids,
        succ_cal_of=succ_cal_of,
    )
    if deadline is not None:
        term = DerivationContribution(
            kind=ContributionKind.DEADLINE,
            imposed_date=deadline if milestone_day is None else milestone_day(deadline),
        )
        lf_terms.append(term)
        bounds[id(term)] = deadline
    contribs = [*lf_terms, *ls_terms]

    if milestone_day is not None and early_instant is not None:
        # A milestone's late date is one instant (#4079): every successor bound is
        # an LF-list term on the instant, and the tightest one sets it unless it
        # falls below the early instant, where the floor does.
        value = task.late_start if want_start else task.late_finish
        tightest = min(bounds[id(c)] for c in lf_terms)
        # Below the early date only a deadline can put it: then nothing was floored.
        missed = value is not None and task.early_start is not None and value < task.early_start
        if tightest >= early_instant or missed:
            winners = [c for c in lf_terms if bounds[id(c)] == tightest]
            chosen = next((c for c in winners if c.source_task_id is not None), winners[0])
            chosen.is_binding = True
        else:
            contribs.append(
                DerivationContribution(
                    kind=ContributionKind.LATE_WINDOW_FLOOR, imposed_date=value, is_binding=True
                )
            )
        return (value.isoformat() if value else None, contribs)

    if want_start:
        contribs.extend(_derive_backward_start_fallback(task, lf_terms, ls_terms, cal))
        value = task.late_start
    else:
        contribs.extend(_derive_backward_finish_fallback(task, lf_terms, ls_terms, cal))
        value = task.late_finish

    return (value.isoformat() if value else None, contribs)


def _derive_backward_start_fallback(
    task: Task,
    lf_terms: list[DerivationContribution],
    ls_terms: list[DerivationContribution],
    cal: Calendar,
) -> list[DerivationContribution]:
    """The late-start term(s) for :func:`_derive_backward`, when ``want_start`` is true.

    ``_flag_binding`` marks the matching term in place and returns it; ``None`` means no
    candidate produced the engine's value, so a derived term below is the cause. The
    late-window floor is checked first: it also produces a value no candidate term can
    name, and attributing it to the duration expansion would explain the right date with
    the wrong mechanism (#3963).
    """
    if _flag_binding(ls_terms, task.late_start) is not None:
        return []
    floor = _late_window_floor_binding(task, lf_terms, ls_terms, cal, want_start=True)
    return [floor if floor is not None else _backward_duration_binding(task)]


def _derive_backward_finish_fallback(
    task: Task,
    lf_terms: list[DerivationContribution],
    ls_terms: list[DerivationContribution],
    cal: Calendar,
) -> list[DerivationContribution]:
    """The late-finish term(s) for :func:`_derive_backward`, when ``want_start`` is false.

    Mirrors :func:`_derive_backward_start_fallback` for the finish side; see its
    docstring for the floor-before-pullback ordering rationale (#3963).
    """
    if _flag_binding(lf_terms, task.late_finish) is not None:
        return []
    floor = _late_window_floor_binding(task, lf_terms, ls_terms, cal, want_start=False)
    return [floor if floor is not None else _backward_pullback_binding(task, ls_terms)]


_RefsFn = Callable[..., tuple[date, date]]
_DayFn = Callable[[date], date]


def _late_dates(
    succ: Task, _dep_type: DependencyType | None = None, _lag: timedelta | None = None
) -> tuple[date, date]:
    """An ordinary successor's ``(late_start, late_finish)`` references."""
    return _result_date(succ, "late_start"), _result_date(succ, "late_finish")


def _as_seen_by(
    succ: Task, dep_type: DependencyType, milestone_ids: frozenset[str]
) -> DependencyType:
    """The type the engine inverts a link as: FF into a live milestone is FS (#4272)."""
    if dep_type == DependencyType.FF and succ.id in milestone_ids:
        return DependencyType.FS
    return dep_type


def _backward_successor_terms(
    succs: list[tuple[Task, DependencyType, timedelta]],
    cal: Calendar,
    project_finish: date,
    *,
    refs: _RefsFn | None = None,
    milestone_day: _DayFn | None = None,
    finish_instant: date | None = None,
    bounds_out: dict[int, date] | None = None,
    milestone_ids: frozenset[str] = frozenset(),
    succ_cal_of: Callable[[str], Calendar] | None = None,
) -> tuple[list[DerivationContribution], list[DerivationContribution]]:
    """Split the outgoing edges into late-finish and late-start candidate terms.

    Seeded with the project-finish anchor, which snaps to this node's own last
    workable day exactly as ``engine._backward_pass`` seeds it (#1820) — the
    provenance must cite the date the engine actually floors at, not a raw weekend
    ``project_finish``.

    ``milestone_ids`` are the live milestones: an FF link into one is inverted as
    FS, the type ``engine._milestone_link`` gives it (#4272), and keeps its FF label.
    """
    end = finish_instant or _safe_offset(project_finish, timedelta(days=1))
    # Anything may end as late as the finish instant (#4079), widened to the
    # midnight opening ``project_finish`` when that instant reads as start of day
    # (#4174, #4436) — ``engine._milestone_finish_bound``, not the raw instant.
    milestone_seed = _milestone_finish_bound(end, project_finish)
    seed = _prev_working_day(_safe_offset(milestone_seed, -timedelta(days=1)), cal)
    lf_terms: list[DerivationContribution] = [
        DerivationContribution(
            kind=ContributionKind.PROJECT_FINISH,
            imposed_date=seed if milestone_day is None else milestone_day(milestone_seed),
        )
    ]
    if bounds_out is not None:
        bounds_out[id(lf_terms[0])] = milestone_seed
    ls_terms: list[DerivationContribution] = []

    # FS/FF bound when this task may finish; SS/SF bound when it may start. The
    # link keeps its stored type even where it is inverted as another (#4272).
    bounds: dict[DependencyType, tuple[list[DerivationContribution], ContributionKind]] = {
        DependencyType.FS: (lf_terms, ContributionKind.SUCCESSOR_FS),
        DependencyType.FF: (lf_terms, ContributionKind.SUCCESSOR_FF),
        DependencyType.SS: (ls_terms, ContributionKind.SUCCESSOR_SS),
        DependencyType.SF: (ls_terms, ContributionKind.SUCCESSOR_SF),
    }

    for succ, dep_type, lag in succs:
        # A completed successor is out of network logic and imposes no backward
        # constraint (engine._backward_pass skips it, #1819); it must not appear as
        # a derivation term or the explanation would disagree with the late dates.
        if _is_complete(succ):
            continue
        terms, kind = bounds[dep_type]
        link_type = dep_type
        dep_type = _as_seen_by(succ, dep_type, milestone_ids)
        succ_start, succ_finish = (refs or _late_dates)(succ, dep_type, lag)
        # A work successor's own calendar reads an FF/SF link with no lag or a lead
        # (engine._edge_bound, #4639); a milestone takes its proposal unsnapped.
        link_cal = (
            None
            if succ.id in milestone_ids
            else (cal if succ_cal_of is None else succ_cal_of(succ.id))
        )

        if dep_type == DependencyType.FS:
            raw = _safe_offset(succ_start, -timedelta(days=1) - lag)
        elif dep_type == DependencyType.SS:
            raw = _safe_offset(succ_start, -lag)
        else:  # FF and SF both retreat from the successor's late finish.
            raw = _safe_offset(succ_finish, -lag)

        imposed = _prev_working_day(raw, cal)
        if dep_type == DependencyType.FF:
            imposed = _ff_latest_finish(succ_finish, lag, cal, link_cal)
        if dep_type == DependencyType.SF:
            # An SF link anchors on the working day *before* this task's start
            # (#4145), so the latest start it allows is one working day past the
            # retreated bound — ``engine._sf_latest_start``, not a bare retreat.
            # That extra day belongs to the link, not the calendar, so the raw
            # bound is ``W + 1 - lag`` at every lag (#4333, #5571) and
            # ``calendar_days_added`` counts only what the calendar moved.
            raw = _safe_offset(succ_finish, timedelta(days=1) - lag)
            imposed = _sf_latest_start(succ_finish, lag, cal, link_cal)
        if milestone_day is not None:
            # This task is a milestone (#4079): the bound is on its instant, and
            # every bound lands in the one LF list.
            terms = lf_terms
            raw = _safe_offset(succ_start if dep_type in _START_ANCHORED else succ_finish, -lag)
            bound = _milestone_latest(dep_type, lag, succ_start, succ_finish, cal, link_cal)
            imposed = milestone_day(bound)
        contribution = DerivationContribution(
            kind=kind,
            source_task_id=succ.id,
            source_task_name=succ.name,
            dep_type=link_type,
            lag_days=lag.days,
            imposed_date=imposed,
            calendar_days_added=_days_between(raw, imposed),
        )
        terms.append(contribution)
        if milestone_day is not None and bounds_out is not None:
            bounds_out[id(contribution)] = bound

    return lf_terms, ls_terms


def _prefloor_late_window(
    task: Task,
    lf_terms: list[DerivationContribution],
    ls_terms: list[DerivationContribution],
    cal: Calendar,
) -> tuple[date | None, date | None]:
    """Replay ``engine._apply_late_dates`` from the candidate terms, *without* its floor.

    This is the engine's own arithmetic over the same inputs, so the pair it
    returns is what the pass would have produced had the #3963 floor not been
    there. Comparing that against the value the engine actually reports is what
    makes :func:`_late_window_floor_binding` exact rather than a guess.

    Returns ``(None, None)`` when there are no LF terms to seed from — the engine
    always seeds one (the project-finish anchor), so this is defensive only, and
    the caller falls back to its existing attribution.
    """
    lf_dates = [c.imposed_date for c in lf_terms if c.imposed_date is not None]
    if not lf_dates:
        return None, None
    duration_days = _effective_duration_days(task)
    binding_lf = min(lf_dates)
    late_finish = binding_lf
    late_start = _start_from_finish(late_finish, duration_days, cal)

    ls_dates = [c.imposed_date for c in ls_terms if c.imposed_date is not None]
    if ls_dates:
        tightest_ls = min(ls_dates)
        if tightest_ls < late_start:
            late_start = tightest_ls
            late_finish = min(_finish_from_start(late_start, duration_days, cal), binding_lf)
    return late_start, late_finish


def _late_window_floor_binding(
    task: Task,
    lf_terms: list[DerivationContribution],
    ls_terms: list[DerivationContribution],
    cal: Calendar,
    *,
    want_start: bool,
) -> DerivationContribution | None:
    """The late window was raised to the early window (``engine._apply_late_dates``, #3963).

    Returns ``None`` when the floor is not what produced the value, leaving the
    caller's duration/pullback attribution in place.

    Without this, the floored value is explained as a duration expansion or an
    SS/SF pullback that never ran — the right date with the wrong mechanism, which
    is the failure ADR-0112 exists to prevent: an explanation an agent cannot act
    on is worse than no explanation, because it looks like one. ADR-0218 puts it
    as a prohibition — a derivation must not fabricate contributions.

    **The discriminator replays the pass rather than reading the calendar.** The
    first cut tested whether the value sat on a non-working day, reasoning that
    every backward term is working-day snapped so only the floor could produce one.
    That is sound for ``late_start`` but *not* for ``late_finish``: the LS-pullback
    branch takes ``min(finish_from_start(late_start, d), binding_lf)``, which can
    land below a working-day ``early_finish`` and be floored back up to it —
    measured at 3 of 11 floor activations over 4,000 generated projects, each one a
    fabricated explanation the calendar test waved through. :func:`_prefloor_late_window`
    computes what the pass would have produced without the floor, so the test is
    the floor's own condition and not a proxy for it.
    """
    value = task.late_start if want_start else task.late_finish
    early = task.early_start if want_start else task.early_finish
    if value is None or early is None or value != early:
        return None
    pre_start, pre_finish = _prefloor_late_window(task, lf_terms, ls_terms, cal)
    pre = pre_start if want_start else pre_finish
    if pre is None or pre >= early:
        return None
    return DerivationContribution(
        kind=ContributionKind.LATE_WINDOW_FLOOR,
        imposed_date=early,
        is_binding=True,
    )


def _backward_duration_binding(task: Task) -> DerivationContribution:
    """Late start derived from the late finish (duration expansion backward).

    The date this term produces is the ``late_start`` itself.
    """
    return DerivationContribution(
        kind=ContributionKind.DURATION_FROM_LATE_FINISH,
        imposed_date=task.late_start,
        is_binding=True,
        slack_days=_effective_duration_days(task),
    )


def _backward_pullback_binding(
    task: Task, ls_terms: list[DerivationContribution]
) -> DerivationContribution:
    """Rare: an SS/SF successor pulled late_start below the LF-derived start.

    This is the engine's LS-pullback branch: the forward re-expansion
    ``finish_from_start(late_start, duration)`` undercut every LF term, so
    ``late_finish`` matches none of them. The tightest SS/SF successor is the honest
    driver; the date its pullback forces onto the finish (via the duration expansion)
    is the ``late_finish`` itself.
    """
    driver = min(ls_terms, key=lambda c: c.imposed_date or date.max) if ls_terms else None
    return DerivationContribution(
        kind=ContributionKind.DURATION_FROM_LATE_START,
        source_task_id=driver.source_task_id if driver else None,
        source_task_name=driver.source_task_name if driver else None,
        dep_type=driver.dep_type if driver else None,
        lag_days=driver.lag_days if driver else None,
        imposed_date=task.late_finish,
        is_binding=True,
        slack_days=_effective_duration_days(task),
    )


def _flag_binding(
    terms: list[DerivationContribution], target: date | None
) -> DerivationContribution | None:
    """Flag and return the term whose ``imposed_date`` equals ``target``.

    When ``target`` is ``None`` (the EF/LS-pullback fallback), the tightest term is
    flagged instead — the finish constraint that pulled the start off its own terms.
    """
    if not terms:
        return None
    if target is not None:
        matches = [c for c in terms if c.imposed_date == target]
        if not matches:
            return None
        # On a tie (several terms impose the same binding date) prefer a real
        # driver — a predecessor/successor link — over a trivial anchor (project
        # start/finish, data date): "task B waits on task A" is a more useful
        # answer than "the project started then" when both are equally true.
        chosen = next((c for c in matches if c.source_task_id is not None), matches[0])
        chosen.is_binding = True
        return chosen
    # Fallback: the min imposed_date drove an EF pullback (forward) / the min drove
    # LS (backward). Both select the tightest (earliest) finish constraint.
    tightest = min(terms, key=lambda c: c.imposed_date or date.max)
    tightest.is_binding = True
    return tightest


def _derive_total_float(
    task: Task,
    cal: Calendar,
    instants: tuple[date, date] | None = None,
    deadline_days: int | None = None,
) -> tuple[int, list[DerivationContribution]]:
    """total_float = working days between early_start and late_start (engine def).

    For a milestone, ``instants`` is its ``(early, late)`` instant pair and the span
    is measured between them, as ``engine._compute_floats`` does (#4079), and
    ``deadline_days`` is its float against a deadline, when one reaches it. The span is
    signed: a late start before the early start is negative float (ADR-1763).
    """
    early_start = _result_date(task, "early_start")
    late_start = _result_date(task, "late_start")
    span = instants or (early_start, late_start)
    tf_days = _signed_working_days_between(span[0], span[1], cal)
    if deadline_days is not None:
        tf_days = min(tf_days, deadline_days)
    # The span has two endpoints but only one binding term (the invariant on
    # DerivationContribution): early_start, which carries the slack and is what
    # ``Derivation.binding`` already returned when both were flagged (#2181).
    contribs = [
        DerivationContribution(
            kind=ContributionKind.EARLY_START,
            imposed_date=early_start,
            is_binding=True,
            slack_days=tf_days,
        ),
        DerivationContribution(
            kind=ContributionKind.LATE_START, imposed_date=late_start, is_binding=False
        ),
    ]
    return tf_days, contribs


def _inverse_link_constraint(
    task: Task,
    succ: Task,
    dep_type: DependencyType,
    lag: timedelta,
    cal: Calendar,
    succ_refs: tuple[date, date] | None = None,
    milestone: tuple[date, _DayFn] | None = None,
    succ_cal: Calendar | None = None,
) -> tuple[date, int]:
    """Latest date this link permits, and the working-day slip to it.

    Inverts the forward constraint — retreating from the successor's *early* date by
    the calendar-day lag and snapping on this task's own calendar — rather than
    measuring the gap from the forward-imposed date, which diverged whenever a
    calendar-day lag re-landed across non-working days (#1828).

    ``succ_refs`` replaces the successor's early dates with a milestone successor's
    late-instant references, and ``milestone`` is this task's own ``(early_instant,
    day_fn)`` when it is a milestone (#4079): its slip is measured between instants.
    ``succ_cal`` is a work successor's calendar, which reads an FF/SF link with no
    lag or a lead (engine._edge_bound, #4639); ``None`` for a milestone successor.

    Returns ``(latest, slack)``.
    """
    _result_date(task, "early_start")
    early_finish = _result_date(task, "early_finish")
    succ_dates = _result_date(succ, "early_start"), _result_date(succ, "early_finish")
    succ_start, succ_finish = succ_refs or succ_dates

    if milestone is not None:
        early, day_fn = milestone
        latest = _milestone_latest(dep_type, lag, succ_start, succ_finish, cal, succ_cal)
        slack = (
            -_working_days_between(latest, early, cal)
            if latest < early
            else _working_days_between(early, latest, cal)
        )
        return day_fn(latest), slack
    if dep_type == DependencyType.FS:
        # Latest finish that leaves succ.early_start unmoved (inverse of the
        # forward FS constraint; matches the backward pass's LF retreat).
        latest = _prev_working_day(_safe_offset(succ_start, -timedelta(days=1) - lag), cal)
        return latest, _working_days_between(early_finish, latest, cal)
    if dep_type == DependencyType.SS:
        # Measured from the start the link anchors on (engine._link_start, #4523).
        latest = _retreat_calendar_days(succ_start, lag, cal)
        return latest, _working_days_between(_link_start(task), latest, cal)
    if dep_type == DependencyType.FF:
        latest = _ff_latest_finish(succ_finish, lag, cal, succ_cal)
        return latest, _working_days_between(early_finish, latest, cal)
    # SF: the successor's finish is bounded by the working day before this task's
    # start, so the latest start is one working day past the retreat (#4145).
    latest = _sf_latest_start(succ_finish, lag, cal, succ_cal)
    return latest, _working_days_between(_link_start(task), latest, cal)


_START_FIXED = (DependencyType.SS, DependencyType.SF)
"""Link types measured from a started task's recorded start (``engine._link_start``)."""


def _derive_free_float(
    task: Task,
    succs: list[tuple[Task, DependencyType, timedelta]],
    cal: Calendar,
    tf_days: int,
    early_refs: _RefsFn | None = None,
    milestone: tuple[date, _DayFn] | None = None,
    milestone_ids: frozenset[str] = frozenset(),
    succ_cal_of: Callable[[str], Calendar] | None = None,
) -> tuple[int, list[DerivationContribution]]:
    """Replay :func:`engine._compute_floats` free-float slack, recording provenance.

    Mirrors the post-#1828 engine exactly: for each live successor link the
    forward constraint is **inverted** — retreat from the successor's *early*
    date by the calendar-day lag, snapping on this task's own calendar — to find
    the latest date this task could finish (FS/FF) or start (SS/SF) without
    moving the successor. The slack is the working-day slip from the task's own
    early date to that latest date, measured on the task's own calendar. Free
    float is the minimum slack, capped at total float and never below zero; the
    binding successor is the tightest. (The earlier proxy measured the gap from
    the *forward*-imposed date to the successor's early date on the successor's
    calendar, which diverged whenever a calendar-day lag re-landed across
    non-working days.)

    Each contribution's ``imposed_date`` is the latest allowable date the link
    permits (the inverse constraint) — the date the slack is measured *to*.
    """
    contribs: list[DerivationContribution] = []
    ff_days = tf_days
    binding: DerivationContribution | None = None
    for succ, dep_type, lag in succs:
        # Skip completed successors, matching engine._compute_floats (#1819): a done
        # task imposes no live constraint, so it is not a free-float term. With all
        # successors complete, binding stays None and free float falls back to total
        # float (zero when total float is negative).
        if _is_complete(succ):
            continue
        detached = dep_type in _START_FIXED and not _reads_instant(task, dep_type)
        if (
            (milestone is None or detached)
            and dep_type in _START_FIXED
            and _start_is_recorded(task)
        ):
            # Measured from a recorded start (#4523): it limits no slip of this
            # task's remaining work, matching engine._free_float_days.
            continue
        # FF into a live milestone is inverted as FS (#4272); the term keeps FF.
        seen = _as_seen_by(succ, dep_type, milestone_ids)
        latest, slack = _inverse_link_constraint(
            task,
            succ,
            seen,
            lag,
            cal,
            early_refs(succ, seen, lag) if early_refs is not None else None,
            milestone,
            None
            if succ.id in milestone_ids
            else (cal if succ_cal_of is None else succ_cal_of(succ.id)),
        )
        slack = max(0, slack)
        c = DerivationContribution(
            kind=ContributionKind.SUCCESSOR_FREE_SLACK,
            source_task_id=succ.id,
            source_task_name=succ.name,
            dep_type=dep_type,
            lag_days=lag.days,
            imposed_date=latest,
            slack_days=slack,
        )
        contribs.append(c)
        if slack <= ff_days:
            ff_days = slack
            binding = c
    ff_days = max(0, ff_days)
    if binding is not None:
        binding.is_binding = True
    else:
        # No live successor bound the slip (none exist, all are complete, or every
        # link's slack exceeds total float): free float falls back to total float
        # (the returned value is zero when total float is negative).
        fallback = DerivationContribution(
            kind=ContributionKind.TOTAL_FLOAT, slack_days=tf_days, is_binding=True
        )
        contribs.append(fallback)
    return ff_days, contribs


@dataclass(frozen=True)
class _MilestoneMaps:
    """The whole-project half of the milestone rule: the same for every derivation."""

    instants: dict[str, _Instant]
    late_instants: dict[str, date]
    finish_instant: date
    link_instants: dict[str, _Instant]
    free_instants: dict[str, date]
    #: Every live milestone, as a set the per-task code can hold.
    ids: frozenset[str]
    #: Each task's links into live milestones that read its instant.
    successors: dict[str, list[tuple[str, Dependency]]]
    #: Memo of :func:`_inheriting_paths`, which summarizes each milestone once.
    inheritors: dict[str, _Inheritors] = field(default_factory=dict)


_NO_LINKS: Mapping[str, Dependency] = {}


@dataclass
class _ScheduleIndex:
    """What a derivation looks up in a project and its result, built once for the pair.

    Rebuilding these maps for every value made explaining every task of a schedule
    quadratic, so the index is kept on the :class:`ScheduleResult` beside the milestone
    pass state, private and off the dataclass like it.

    **When it is reused.** Only for a result :func:`schedule` returned for this very
    ``project`` object, and only while the project and the result still hold the same
    containers (``tasks``, ``dependencies``, ``calendar``, ``calendars`` and the
    result's ``tasks``) with the same length and last element (:meth:`describes`).
    Adding or removing a task or link, or assigning a new list, therefore rebuilds it.
    Editing a task in place, or replacing an element inside a list, is not detected,
    because finding it means reading the list, which is the cost this index removes: the
    result's own dates are stale by then too, and :func:`derive_value` documents that the
    project must be unchanged since it was scheduled. Any other result — unpickled,
    copied, or paired with another project object — is indexed afresh on each call.

    The containers are held by reference, not by ``id()``: an id can be reused once its
    object is freed, and a reused one would make a stale index look current.
    """

    project: weakref.ref[Project]
    containers: tuple[object, ...]
    sizes: tuple[int, ...]
    rows: dict[str, Task]
    calendars: dict[str, Calendar] | None
    preds: dict[str, dict[str, Dependency]]
    succs: dict[str, dict[str, Dependency]]
    #: The project has a task placed as an instant, so the milestone maps are needed.
    has_instants: bool
    #: Filled on first use: a value on a task the project lacks must be refused first.
    milestones: _MilestoneMaps | None = None
    #: The deadline sweep's windows (ADR-1763), filled on first use.
    windows: dict[str, _DeadlineWindow] | None = None

    @staticmethod
    def _held(project: Project, result: ScheduleResult) -> tuple[object, ...]:
        return (
            project.tasks,
            project.dependencies,
            result.tasks,
            project.calendars,
            project.calendar,
            project.tasks[-1] if project.tasks else None,
            project.dependencies[-1] if project.dependencies else None,
            result.tasks[-1] if result.tasks else None,
        )

    @staticmethod
    def _sizes(project: Project, result: ScheduleResult) -> tuple[int, ...]:
        return (
            len(project.tasks),
            len(project.dependencies),
            len(result.tasks),
            len(project.calendars or ()),
        )

    @classmethod
    def build(cls, project: Project, result: ScheduleResult) -> _ScheduleIndex:
        """Index ``project`` and ``result`` in one scan of the tasks and the links.

        The dicts keyed by the far endpoint mirror the engine graph's adjacency
        semantics exactly: insertion-ordered, and the last duplicate (predecessor,
        successor) pair wins. (schedule() rejects such duplicates outright, so the
        tiebreak only matters for a caller passing a prebuilt ``result`` for input the
        engine would refuse.)
        """
        preds: dict[str, dict[str, Dependency]] = {}
        succs: dict[str, dict[str, Dependency]] = {}
        for dep in project.dependencies:
            preds.setdefault(dep.successor_id, {})[dep.predecessor_id] = dep
            succs.setdefault(dep.predecessor_id, {})[dep.successor_id] = dep
        return cls(
            project=weakref.ref(project),
            containers=cls._held(project, result),
            sizes=cls._sizes(project, result),
            rows={t.id: t for t in result.tasks},
            calendars=_resolve_task_calendars(project),
            preds=preds,
            succs=succs,
            # Open work with no remaining work is an instant too (ADR-1474).
            has_instants=any(t.duration.days == 0 or t.zero_remaining for t in project.tasks),
        )

    def describes(self, project: Project, result: ScheduleResult) -> bool:
        """Whether this index still describes ``project`` and ``result`` (class docstring)."""
        return (
            self.project() is project
            and self.sizes == self._sizes(project, result)
            and all(
                a is b for a, b in zip(self.containers, self._held(project, result), strict=True)
            )
        )

    def milestone_maps(self, project: Project, result: ScheduleResult) -> _MilestoneMaps:
        """The project's milestone maps, computed on the first call."""
        if self.milestones is None:
            self.milestones = self._milestone_maps(project, result)
        return self.milestones

    def deadline_windows(
        self, project: Project, result: ScheduleResult
    ) -> dict[str, _DeadlineWindow]:
        """The windows ``schedule()`` applied, recomputed on the first call.

        Empty, with no graph built, on a project whose deadlines all fall on or after
        its finish, which is every project without one.
        """
        if self.windows is None:
            ceilings = _deadline_ceilings(
                project.tasks, project.tasks, None, project.start_date, result.project_finish
            )
            self.windows = {}
            if ceilings:
                g = _build_graph(project)
                self.windows = _deadline_windows(
                    self.rows,
                    _topological_order(g),
                    g,
                    ceilings,
                    self.milestone_maps(project, result).instants,
                    lambda tid: _cal_for(tid, project.calendar, self.calendars),
                )
        return self.windows

    def _milestone_maps(self, project: Project, result: ScheduleResult) -> _MilestoneMaps:
        if not self.has_instants:
            end = _safe_offset(result.project_finish, timedelta(days=1))
            return _MilestoneMaps({}, {}, end, {}, {}, frozenset(), {})
        replayed = _milestone_replay(project, result)
        late_instants = replayed[1]
        successors: dict[str, list[tuple[str, Dependency]]] = {}
        if late_instants:
            by_id = {t.id: t for t in project.tasks}
            for dep in project.dependencies:
                pred_task = by_id.get(dep.predecessor_id)
                if pred_task is not None and not _reads_instant(pred_task, dep.dep_type):
                    continue  # measured from a start, not the instant (ADR-1474)
                if dep.successor_id in late_instants:
                    successors.setdefault(dep.predecessor_id, []).append((dep.successor_id, dep))
        return _MilestoneMaps(*replayed, frozenset(late_instants), successors)


def _schedule_index(project: Project, result: ScheduleResult) -> _ScheduleIndex:
    """The kept index for this project and result, or a fresh one (:class:`_ScheduleIndex`)."""
    if not _scheduled_from(result, project):
        return _ScheduleIndex.build(project, result)
    kept = getattr(result, _DERIVE_INDEX_ATTR, None)
    if isinstance(kept, _ScheduleIndex) and kept.describes(project, result):
        return kept
    index = _ScheduleIndex.build(project, result)
    setattr(result, _DERIVE_INDEX_ATTR, index)
    return index


@dataclass
class _MilestoneContext:
    """What one derivation needs to replay the milestone-instant rule (#4079)."""

    late_refs: _RefsFn
    early_refs: _RefsFn
    milestone: tuple[date, _DayFn] | None
    own_instants: tuple[date, date] | None
    links: list[_LinkContext]
    finish_instant: date
    milestone_ids: frozenset[str] = frozenset()
    #: The latest finish (or instant) this task's own deadline allows (ADR-1763).
    deadline: date | None = None
    #: A milestone's float against the deadlines that reach it.
    deadline_days: int | None = None


def _milestone_context(
    project: Project,
    result: ScheduleResult,
    task: Task,
    preds: list[tuple[Task, DependencyType, timedelta]],
    cal: Calendar,
    index: _ScheduleIndex,
) -> _MilestoneContext:
    """Milestone kinds and instants around ``task``, recovered only when needed.

    A milestone's kind and late instant are not in the result and can chain through
    other milestones, so they come from the pass state :func:`schedule` kept on the
    result (``engine._milestone_replay``), or — for a result :func:`schedule` did
    not produce for this project object — from a full pass replay (#4524). Only a
    project with a zero-duration task, or one with no remaining work (ADR-1474),
    needs them; otherwise every accessor degrades to plain dates.

    The replay is keyed on the whole project, not on the tasks this derivation
    touches: every late date is seeded from the project's finish *instant*
    (``engine._finish_instant``), and a milestone anywhere — an unlinked terminal
    one included — can move it off the end of the finish day. Seeding an ordinary
    task from ``project_finish + 1`` there cites a finish the engine never used and
    blames a pullback that never ran (#4157). Without milestones the two seeds are
    the same instant.

    The whole-project maps are read from ``index`` (:meth:`_ScheduleIndex.milestone_maps`):
    building them reads every task and link once, and after that a derivation on the
    same index does work proportional to this task's links. A milestone's first
    derivation also summarizes the zero-lag milestone chain after it, once.
    """
    maps = index.milestone_maps(project, result)
    # Free float compares a milestone successor at its free-float instant (#4180).
    instants, late_instants = maps.instants, maps.late_instants
    link_instants, free_instants = maps.link_instants, maps.free_instants
    windows = index.deadline_windows(project, result)

    def cal_of(tid: str) -> Calendar:
        return _cal_for(tid, project.calendar, index.calendars)

    # The calendars a milestone's reading carries onto at zero lag, as the backward
    # pass caps it (engine._inheriting_paths, #4526). Only milestones have them.
    def inherited(tid: str) -> _Inheritors | None:
        if tid not in late_instants:
            return None
        return _inheriting_paths(
            tid,
            lambda n: maps.successors.get(n, []),
            late_instants.__contains__,
            cal_of,
            maps.inheritors,
            result.project_finish,
        )

    own = instants.get(task.id)

    def late_refs(succ: Task, dep_type: DependencyType, lag: timedelta) -> tuple[date, date]:
        late = late_instants.get(succ.id)
        if late is None:
            return _late_dates(succ)
        # The same per-link caps the backward pass applies (#4183, #4431).
        succ_cal = cal_of(succ.id)
        start_ref = _milestone_refs(late)[0]
        pf = result.project_finish
        is_milestone = own is not None and _reads_instant(task, dep_type)
        capped = (
            _link_start_ref(
                start_ref, dep_type, lag, is_milestone, succ_cal, pf, inherited(succ.id)
            ),
            _link_finish_ref(late, dep_type, succ_cal, pf),
        )
        # ...and the floor at the successor's recorded start those caps never go
        # below (#4960): without it, a successor milestone whose actual_start is a
        # non-working day of its own calendar is inverted from the capped reading,
        # and the derivation names a bound below the one the engine applied.
        network = _held_at_actual_start(capped, succ, late)
        window = windows.get(succ.id)
        if window is None:
            return network
        # A work successor's row already holds the tighter of the two late windows; a
        # milestone's instants are not on its row, so the deadline's are read here.
        link = _milestone_link(
            Dependency(predecessor_id=task.id, successor_id=succ.id, dep_type=dep_type, lag=lag)
        )
        if is_milestone and _inherits_reading(link):
            assert own is not None
            limit = _held_start(window, window.start, succ) if own[1] else window.finish
            return min(network[0], limit), network[1]
        limits = _successor_refs(window, succ, link)
        return min(network[0], limits[0]), min(network[1], limits[1])

    def early_refs(succ: Task, dep_type: DependencyType, lag: timedelta) -> tuple[date, date]:
        succ_start = _result_date(succ, "early_start")
        succ_finish = _result_date(succ, "early_finish")
        early = free_instants.get(succ.id)
        if early is None:
            # A work successor is measured from the working day its start sits at,
            # as engine._free_float_days measures it (#4332): a live task's verbatim
            # non-working ``actual_start`` is the same working-time position as the
            # next working day, and inverting from the raw date would explain a
            # zero slack — and a binding link — that the engine no longer reports.
            return _next_working_day(succ_start, cal_of(succ.id)), succ_finish
        # The same reading-tie bound engine._free_float_days applies (#4183), on
        # top of the free-float instant a lagged milestone successor is measured
        # at (#4180). The two never both act on the same instant: #4180 only
        # advances one that reads as start of day, and #4183's tie bound only
        # adjusts one that reads as end of day. The tie is read with this
        # milestone's shown reading, the edge it keeps as it slips from its shown
        # instant, not its link instant's (engine._free_float_days, #5227).
        succ_cal = cal_of(succ.id)
        _, finish_ref = _milestone_refs(early)
        raw = instants.get(succ.id)
        assert raw is not None  # free_instants is derived from instants (#4180)
        start_ref = _free_start_ref(
            (early, raw[1]),
            dep_type,
            lag,
            own if _reads_instant(task, dep_type) else None,
            succ_cal,
        )
        return start_ref, finish_ref

    milestone: tuple[date, _DayFn] | None = None
    own_instants: tuple[date, date] | None = None
    if own is not None and task.id in late_instants:
        own_early = own

        own_inherited = inherited(task.id)

        def day_of(instant: date) -> date:
            # The engine's display rule without its floor, so a bound below the
            # early instant stays visibly below it (and the floor is cited). The
            # engine shows the instant its own float runs to, capped for this
            # milestone's reading on its zero-lag inheritors too (#4526, #5092),
            # and never below the early instant — so a bound at or above it is
            # shown exactly as engine._apply_milestone_late_date shows it.
            pf = result.project_finish
            capped = _start_read_cap_on(instant, own_early[1], cal, own_inherited, pf)
            shown = max(capped, min(instant, own_early[0]))
            _result_date(task, "early_start")  # _late_display reads it
            return _late_display(shown, task, own_early, cal, pf)

        milestone = (own[0], day_of)
        own_instants = (
            own[0],
            _float_late_instant(
                late_instants[task.id], own, cal, result.project_finish, inherited(task.id)
            ),
        )
    deadline: date | None = None
    deadline_days: int | None = None
    window = windows.get(task.id)
    if window is not None and own is None:
        limit = _own_ceiling(project, result, task.id)
        deadline = None if limit is None else _deadline_day(limit, cal)
    elif window is not None and own is not None:
        deadline_days = _instant_float(window, own, link_instants.get(task.id, own), cal)[0]
        if window.own is not None:
            deadline = window.own[0] if own[1] else window.own[1]
    links = [
        _LinkContext(
            link_instants.get(p.id, instants.get(p.id)) if _reads_instant(p, dep_type) else None,
            cal_of(p.id),
            own is not None,
        )
        for p, dep_type, _ in preds
    ]
    return _MilestoneContext(
        late_refs,
        early_refs,
        milestone,
        own_instants,
        links,
        maps.finish_instant,
        maps.ids,
        deadline,
        deadline_days,
    )


def _own_ceiling(project: Project, result: ScheduleResult, task_id: str) -> date | None:
    """The deadline ``schedule()`` held this task to, or ``None``."""
    own = [t for t in project.tasks if t.id == task_id]
    return _deadline_ceilings(own, own, None, project.start_date, result.project_finish).get(
        task_id
    )


#: The task inputs schedule() copies onto a result row and derive a date from. A result
#: made from this version of the project carries the same values.
_ROW_INPUTS = (
    "duration",
    "planned_start",
    "planned_finish",
    "percent_complete",
    "actual_start",
    "actual_finish",
    "calendar_id",
    "zero_remaining",
    "live_day_end_on",
    "live_link_on",
    "live_link_at_day_end",
)
_row_inputs = attrgetter(*_ROW_INPUTS)


def _check_result_matches(project: Project, result: ScheduleResult) -> None:
    """Refuse a result made for another project or from other task inputs (#5025).

    Such a result used to answer with its own dates and ``project``'s links, so the
    binding constraint could explain a value ``project`` does not have. The task ids
    must be the same both ways: a task that is linked to nothing still moves
    ``project_finish``, and with it every late date and float. The result keeps no copy
    of the links, the calendars, ``start_date`` or ``status_date``, so a change to one
    of those cannot be seen.
    """
    if result.project_id != project.id:
        raise InvalidScheduleInput(
            f"The supplied result is for project {_short_repr(result.project_id)}, "
            f"not {_short_repr(project.id)}."
        )
    rows = {row.id: row for row in result.tasks}
    project_ids = {task.id for task in project.tasks}
    if rows.keys() != project_ids:
        parts = []
        if missing := [task.id for task in project.tasks if task.id not in rows]:
            parts.append("in project but not result: " + _short_list(missing))
        if extra := [row_id for row_id in rows if row_id not in project_ids]:
            parts.append("in result but not project: " + _short_list(extra))
        raise UnknownTaskError(
            "The supplied result does not match the project: task ids differ ("
            + "; ".join(parts)
            + "). Re-run schedule()."
        )
    for task in project.tasks:
        row = rows[task.id]
        if _row_inputs(row) == _row_inputs(task):
            continue
        name = next(n for n in _ROW_INPUTS if getattr(row, n) != getattr(task, n))
        raise InvalidScheduleInput(
            f"The supplied result does not match the project: task {_short_repr(task.id)} "
            f"has {name} {_short_repr(getattr(task, name))} in the project and "
            f"{_short_repr(getattr(row, name))} in the result. Re-run schedule()."
        )


def _resolve_result(project: Project, result: object) -> ScheduleResult:
    """``result``, or :func:`schedule` of ``project`` when it is ``None``.

    A supplied result skips the schedule() that validates ``project``, so refuse here
    what schedule() refuses, before anything reads the project (#4837), and then a
    result that is not this project's (#5025). Both checks read the whole project on
    every call. A result schedule() made from this very object skips them. With the index
    kept on that result (:class:`_ScheduleIndex`), the first value explained costs time
    proportional to the tasks and links, and each one after it to its own task's links.
    """
    if result is None:
        return schedule(project)
    if not isinstance(result, ScheduleResult):
        raise InvalidScheduleInput(
            f"result must be a ScheduleResult or None (got {type(result).__name__})."
        )
    if not _scheduled_from(result, project):
        _validate_project(project)
        _check_result_matches(project, result)
    return result


def derive_value(
    project: Project,
    task_id: str,
    quantity: Quantity | str,
    result: ScheduleResult | None = None,
) -> Derivation:
    """Explain how the CPM engine computed one value for one task (ADR-0218).

    Args:
        project: The project to schedule (or already scheduled, if ``result`` given).
        task_id: The task whose computed value is being explained.
        quantity: Which value to explain — a :class:`Quantity` or its string value
            (``early_start`` / ``early_finish`` / ``late_start`` / ``late_finish`` /
            ``total_float`` / ``free_float`` / ``scheduled_start``).
        result: A precomputed :class:`~trueppm_scheduler.engine.ScheduleResult` for
            ``project``. When omitted, ``schedule(project)`` is run. Passing the
            already-computed result avoids scheduling the network twice. The first
            call on a result also indexes the project; later calls on the same
            ``project`` and ``result`` objects reuse that index, so explaining every
            task costs one scan of the project plus each task's own links. It must
            come from ``schedule(project)`` on this same ``project`` object,
            unchanged since that call: a ``project`` mutated in place after
            scheduling yields stale derived values, with no error. A result from
            anywhere else (unpickled, or made from another object) is compared with
            ``project`` first and refused when its ``project_id``, its set of task
            ids or a task's inputs differ. It keeps no copy of the links, the
            calendars (``calendar`` and ``calendars``), ``start_date`` or
            ``status_date``, so a change to one of those is not detected and also
            yields stale values.

    Returns:
        A :class:`Derivation` naming the binding constraint, every candidate
        contribution, and which pass set the value.

    Raises:
        UnknownTaskError: If ``task_id`` names no task in the project, or ``result``
            and ``project`` do not hold the same task ids (the message names the
            ids that differ). When ``project`` gained tasks in place after
            :func:`schedule` returned ``result`` for it, the ids are not compared,
            and this is raised only if the derivation has to read a task that
            ``result`` has no row for.
        CyclicDependencyError: If ``result`` was supplied and the derivation reaches
            the milestone replay (the project has a zero-duration task) over a
            ``project`` that has gained a dependency cycle since ``result`` was
            computed. Without a zero-duration task no graph pass runs, so a stale
            cycle is not detected and a value is returned.
        InvalidScheduleInput: If ``project`` is not a :class:`Project`, or
            ``quantity`` is not a known quantity (the message lists the allowed
            values), or ``result`` is neither a :class:`ScheduleResult` nor ``None``,
            or a row the derivation reads lacks the date it needs (a result built by
            hand, never scheduled), or ``result`` is for another project or was
            computed from other task inputs (see ``result`` above).
            Also raised, from 0.5, when ``result`` is supplied and ``project`` is one
            :func:`schedule` would reject (for example a non-finite
            ``percent_complete``, a non-list ``tasks`` or a non-timedelta
            ``duration``): unless ``result`` is what :func:`schedule` returned for
            this very ``project`` object, ``project`` is validated as
            :func:`schedule` validates it, whether or not the project has a
            zero-duration task. The shortcut trusts the *object* :func:`schedule`
            returned, not its contents: changing ``project`` after
            :func:`schedule` (a non-finite ``percent_complete``, a replaced
            ``tasks`` tuple, ``p.tasks[1].duration = 2``) voids it and can raise a
            bare ``AttributeError`` or return a stale value. Re-run :func:`schedule`
            (or pass no ``result``) after any change.
        SchedulerError: Propagated from :func:`schedule` for a degenerate project,
            or from the milestone replay when a supplied ``result`` no longer
            matches ``project``.
    """
    _require_project(project)
    _reject_children_map(project)
    if isinstance(quantity, Quantity):
        q = quantity
    else:
        allowed = ", ".join(m.value for m in Quantity)
        message = f"quantity must be one of {allowed} (got {_short_repr(quantity)})."
        # Type-checked first: the enum's ValueError reprs the value (#5469).
        if not isinstance(quantity, str):
            raise InvalidScheduleInput(message)
        try:
            q = Quantity(quantity)
        except ValueError as err:
            raise InvalidScheduleInput(message) from err

    result = _resolve_result(project, result)

    index = _schedule_index(project, result)
    task_map = index.rows
    task = task_map.get(task_id) if isinstance(task_id, str) else None
    if task is None:
        raise UnknownTaskError(f"Task {_short_repr(task_id)} is not in the project.")

    task_calendars = index.calendars
    default_cal = project.calendar
    cal = _cal_for(task_id, default_cal, task_calendars)

    # Only the <= degree(task_id) edges incident to the target are ever read (#1859).
    pred_deps = index.preds.get(task_id, _NO_LINKS)
    succ_deps = index.succs.get(task_id, _NO_LINKS)

    # ``result`` may predate the project (a dependency added since it was computed),
    # in which case an endpoint of this task's own edges has no row in it. Name the
    # missing id rather than let the lookup below surface a bare KeyError.
    for far_id in (*pred_deps, *succ_deps):
        if far_id not in task_map:
            raise UnknownTaskError(
                f"Dependency of task {_short_repr(task_id)} references task "
                f"{_short_repr(far_id)}, which is not in the supplied result."
            )

    preds: list[tuple[Task, DependencyType, timedelta]] = [
        (task_map[pred_id], dep.dep_type, dep.lag) for pred_id, dep in pred_deps.items()
    ]
    succs: list[tuple[Task, DependencyType, timedelta]] = [
        (task_map[succ_id], dep.dep_type, dep.lag) for succ_id, dep in succ_deps.items()
    ]

    # Milestone instants (#4079). Their kind is not in the result, and it can chain
    # through other milestones upstream, so it comes from the pass state schedule()
    # kept, or a replay when the result did not come from schedule(project) (#4524).
    mctx = _milestone_context(project, result, task, preds, cal, index)
    late_refs, early_refs = mctx.late_refs, mctx.early_refs
    milestone, own_instants, links = mctx.milestone, mctx.own_instants, mctx.links

    value: str | int | None
    contribs: list[DerivationContribution]
    if q in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        value, contribs = _derive_forward(
            task,
            preds,
            cal,
            project.start_date,
            project.status_date,
            want_finish=q is Quantity.EARLY_FINISH,
            links=links,
        )
    elif q in (Quantity.LATE_START, Quantity.LATE_FINISH):
        value, contribs = _derive_backward(
            task,
            succs,
            cal,
            result.project_finish,
            want_start=q is Quantity.LATE_START,
            refs=late_refs,
            milestone_day=milestone[1] if milestone is not None else None,
            finish_instant=mctx.finish_instant,
            early_instant=milestone[0] if milestone is not None else None,
            milestone_ids=mctx.milestone_ids,
            succ_cal_of=lambda tid: _cal_for(tid, default_cal, task_calendars),
            deadline=mctx.deadline,
        )
    elif q is Quantity.SCHEDULED_START:
        value, contribs = _derive_scheduled_start(task, cal)
    else:  # TOTAL_FLOAT / FREE_FLOAT — both start from the same total-float replay.
        tf_days, tf_contribs = _derive_total_float(task, cal, own_instants, mctx.deadline_days)
        if q is Quantity.TOTAL_FLOAT:
            value, contribs = tf_days, tf_contribs
        else:
            value, contribs = _derive_free_float(
                task,
                succs,
                cal,
                tf_days,
                early_refs,
                milestone,
                mctx.milestone_ids,
                lambda tid: _cal_for(tid, default_cal, task_calendars),
            )

    binding = next((c for c in contribs if c.is_binding), None)
    return Derivation(
        task_id=task.id,
        task_name=task.name,
        quantity=q,
        value=value,
        pass_=_PASS_FOR_QUANTITY[q],
        is_critical=task.is_critical,
        binding=binding,
        contributions=contribs,
    )
