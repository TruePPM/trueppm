"""Core data structures for the TruePPM scheduler."""

from __future__ import annotations

import bisect
import enum
import json
import math
import re
import sys
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import MISSING, asdict, dataclass, field, fields
from datetime import date, datetime, timedelta
from functools import cache
from typing import Any, NoReturn, Self, TypeVar, get_args, get_type_hints

from trueppm_scheduler._slots import pickle_as_field_dict

PROJECT_FORMAT_VERSION = 1
"""Version of the project document :meth:`Project.from_dict` reads.

A document may state it as ``format_version``; one that does not is version 1.
"""

_REPR_LIMIT = 200


def _short_repr(value: object, limit: int = _REPR_LIMIT) -> str:
    """``repr(value)`` capped at ``limit`` characters, for error messages.

    A validator message that echoes client input with a bare ``repr()`` lets one
    request make the server reflect a payload of any size back in the error body
    (``str(exc)`` is what an embedding API returns as its 400 detail). The cap
    keeps the message diagnosable for a short value and bounded for a hostile one;
    a truncated repr ends in an ellipsis so the cut is visible.
    """
    # ``repr`` is itself an attack surface: a 100,000-deep list raises RecursionError, a
    # 5,000-digit int raises ValueError (the 4,300-digit conversion limit), and a
    # caller-defined ``__repr__`` can raise anything. A message formatter must never be
    # the thing that fails, so each falls back to a type-only description (#5469).
    if isinstance(value, str) and len(value) > limit:
        value = value[:limit]  # repr cost is then bounded by ``limit``, not the input size
    try:
        text = repr(value)
    except Exception:
        if isinstance(value, int) and not isinstance(value, bool):
            text = f"<int of {value.bit_length()} bits>"
        else:
            text = f"<{type(value).__name__}>"
    if len(text) > limit:
        return text[: max(0, limit - 1)] + "…"
    return text


def _count(n: int) -> str:
    """``n`` with thousands separators; a huge int falls back to a bounded repr.

    ``f"{n:,}"`` raises ValueError past 4,300 digits, which a ``max_runs`` raised that
    far would reach from a cap-exceeded message (#5469).
    """
    return f"{n:,}" if n.bit_length() <= 64 else _short_repr(n)


def _error_text(err: BaseException) -> str:
    """A caught exception's text, control characters escaped and capped at 200 characters.

    For every caught exception that is not already an ``InvalidScheduleInput``: the
    ``ValueError`` of a field parser here, and whatever ``json.loads`` or a standard
    constructor raises on a bad document. Nothing bounds or escapes the text of the
    second kind, so forwarding ``str(err)`` verbatim would re-open what
    :func:`_short_repr` closes (#5468).
    """
    text = str(err)
    cut = len(text) > _REPR_LIMIT
    escaped = "".join(
        c if c.isprintable() else c.encode("unicode_escape").decode("ascii")
        for c in text[:_REPR_LIMIT]
    )
    return escaped + "…" if cut else escaped


_LIST_ID_LIMIT = 10


def _short_list(items: Iterable[object], render: Callable[[Any], str] = _short_repr) -> str:
    """Comma-joined reprs of at most ten items, then ``… (+M more)``.

    Each item is capped by :func:`_short_repr`; this caps the list itself, which the
    per-item cap alone leaves proportional to the input (100,000 offending ids made a
    20 MB message, #5468).
    """
    shown: list[str] = []
    extra = 0
    for item in items:
        if len(shown) < _LIST_ID_LIMIT:
            shown.append(render(item))
        else:
            extra += 1
    return ", ".join(shown) + (f", … (+{extra} more)" if extra else "")


_REPR_SAMPLE = 3
_REPR_ID_LIMIT = 40


def _summary_repr(items: Sequence[object], sample: int = _REPR_SAMPLE) -> str:
    """Count plus the first few ids of a collection, for a bounded ``__repr__``.

    The summarizing reprs on :class:`Project` and the result types exist so a stray
    ``print()`` or REPL echo stays a line long at any project size; the size of the
    output must not depend on how many items there are. Each id is capped too, since
    an id is caller-supplied text. ``Task`` and ``Dependency`` items are shown by
    ``id`` / ``predecessor_id``-``successor_id``; anything else by its own ``repr``.
    """
    # A repr must never raise: it is what a failure message shows for a malformed
    # direct-object Project (``tasks=None``), the input the validators exist to refuse.
    if not isinstance(items, (list, tuple)):
        return _short_repr(items, _REPR_ID_LIMIT)
    shown: list[str] = []
    for item in items[:sample]:
        label = getattr(item, "id", None)
        if label is None and hasattr(item, "predecessor_id"):
            label = f"{item.predecessor_id}->{item.successor_id}"
        shown.append(_short_repr(item if label is None else label, _REPR_ID_LIMIT))
    if len(items) > sample:
        shown.append("…")
    return f"<{len(items)}: {', '.join(shown)}>" if shown else "<0>"


def _date_repr(value: object) -> str:
    """ISO form of a date for a summarizing repr; anything else falls back to ``repr``."""
    return value.isoformat() if isinstance(value, date) else _short_repr(value, _REPR_ID_LIMIT)


# Enum value-casing convention (frozen public contract).
#
# These string *values* are persisted to disk and round-tripped by PyPI
# consumers, so their casing is a 1.0 contract that must not change without a
# coordinated data migration in every store that holds them (including the
# TruePPM API, which mirrors both enums). Two deliberate, distinct conventions:
#
#   * Acronym enums use UPPERCASE values that *are* the acronym
#     (``DependencyType``: ``FS``/``FF``/``SS``/``SF`` — the industry CPM
#     convention shared by MS Project and Primavera and by the API
#     ``DependencyType``).
#   * Word enums use lowercase identifier values (``DeliveryMode``:
#     ``waterfall``/``scrum`` — matching the API ``DeliveryMode`` TextChoices).
#
# The casing therefore differs *between* the two enums by design; it is uniform
# *within* each value-kind. Do not "normalise" one to the other — that would
# break interop with the API and every serialized document already on disk.
class DependencyType(enum.StrEnum):
    """Relationship type between two tasks.

    Values are uppercase acronyms (``FS``/``FF``/``SS``/``SF``); see the
    enum-casing convention note above — this casing is a frozen public contract.
    A ``StrEnum``, so a member compares equal to its value.
    """

    FS = "FS"  # Finish-to-Start
    FF = "FF"  # Finish-to-Finish
    SS = "SS"  # Start-to-Start
    SF = "SF"  # Start-to-Finish


class DeliveryMode(enum.Enum):
    """How a task's duration uncertainty is modeled in Monte Carlo.

    Values are lowercase identifiers (``waterfall``/``scrum``); see the
    enum-casing convention note above — this casing is a frozen public contract.

    ``WATERFALL`` (the default when ``Task.delivery_mode`` is ``None``) samples
    from the task's three-point PERT estimate, or uses the deterministic duration
    when no estimate is set. ``SCRUM`` instead treats the task as a sprint-delivered
    body of work: its duration is sampled from the team's velocity distribution
    (``Project.velocity_samples``), estimating sprints-to-completion from the
    committed ``story_points`` rather than a per-task duration estimate.
    """

    WATERFALL = "waterfall"
    SCRUM = "scrum"


@pickle_as_field_dict
@dataclass(frozen=True, slots=True, kw_only=True)
class DateRange:
    """A contiguous range of dates (inclusive on both ends).

    Immutable (#2462). :class:`Calendar` caches a merged-interval index derived
    from its ``exceptions``, and an in-place edit of a range inside that list
    changed nothing the cache could observe — so ``is_working_day`` kept
    answering from the pre-edit index and the whole schedule computed on a
    calendar that no longer existed. Freezing the range makes the edit a loud
    ``FrozenInstanceError`` instead of a silent wrong answer; build a new
    ``DateRange`` (and assign a new ``Calendar.exceptions``) to change a range.

    Attributes:
        start: First date of the range (inclusive). Must be a plain ``date``, not
            a ``datetime``.
        end: Last date of the range (inclusive); must not be before ``start``. A
            single day is a range whose ``start`` and ``end`` are equal.
    """

    start: date
    end: date

    def __post_init__(self) -> None:
        """Validate that both bounds are plain dates and ``end`` is not before ``start``."""
        # A string bound is otherwise accepted and only surfaces later as a bare
        # AttributeError ('str' has no 'toordinal') deep in schedule() (#4518).
        for name in ("start", "end"):
            value = getattr(self, name)
            # datetime subclasses date but cannot be ordered against a plain date.
            if not isinstance(value, date) or isinstance(value, datetime):
                from trueppm_scheduler.engine.errors import InvalidScheduleInput

                raise InvalidScheduleInput(
                    f"DateRange {name} must be a date (got {type(value).__name__})."
                )
        if self.end < self.start:
            msg = f"end ({self.end}) must be >= start ({self.start})"
            raise ValueError(msg)

    def to_dict(self) -> dict[str, str]:
        """Serialize to a JSON-safe dict with ISO-8601 ``start``/``end`` dates."""
        return {"start": self.start.isoformat(), "end": self.end.isoformat()}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Self:
        """Build a :class:`DateRange` from a ``to_dict`` mapping.

        Args:
            data: A mapping with ``start`` and ``end`` date strings in strict
                ISO-8601 ``YYYY-MM-DD`` form.

        Returns:
            The reconstructed :class:`DateRange`.

        Raises:
            InvalidScheduleInput: If ``data`` is not a mapping, a key is missing or
                unknown, or a date is malformed.
        """
        return _read("Invalid date range", cls._from_document, data)

    @classmethod
    def _from_document(cls, data: Any) -> Self:
        """:meth:`from_dict` without the message prefix; may raise a ``ValueError``."""
        _check_object(data)
        _check_keys(data, DateRange)
        return cls(start=_parse_date(data["start"], "start"), end=_parse_date(data["end"], "end"))


@pickle_as_field_dict
@dataclass(slots=True, kw_only=True)
class Task:
    """A schedulable unit of work.

    Note:
        ``planned_finish`` is a **deadline** (from 0.5; earlier versions accept and
        ignore it). It reports and never schedules: early dates, the project finish
        and Monte Carlo are the same with or without it. It lowers the late dates of
        the task and of everything that feeds it, so ``total_float`` is negative by
        the working days a committed date is missed by. ``planned_start`` *does*
        schedule, as a start-no-earlier-than floor.

    Note:
        A zero-duration milestone's ``early_start == early_finish`` is the day it
        is *shown* on, not an instant; ``milestone_at_day_end`` says which edge of
        that day it sits on. The shown day can move across a weekend or holiday
        while the working-time position does not, so compare two milestone dates
        in working time, not as a calendar-day difference. The full display rule
        is on :class:`~trueppm_scheduler.engine.ScheduleResult` (#4178).

    Note:
        Which start/finish to read. The date fields come from five vocabularies;
        they answer different questions and none is a synonym for another. In
        order of what a consumer usually wants:

        1. **Recorded** (``actual_start`` / ``actual_finish``): what happened.
           Input, never overwritten. Authoritative for any date that has already
           occurred; a task with ``actual_finish`` is complete and pinned to its
           recorded dates.
        2. **Span** (``scheduled_start``, with ``early_finish`` as its finish):
           where the task's *whole* work sits, whatever its state (ADR-0752).
           Read this to draw a bar or answer "when does this task's work begin".
           The finish has no separate field because remaining work ends when the
           task ends, so ``early_finish`` already is the span finish.
        3. **Remaining-work window** (``early_start`` / ``early_finish``): the
           forward-pass result for the work still to do. For a not-started or
           complete task it equals the span; for an in-progress task it starts
           at the project ``status_date`` and covers only the remaining share of
           ``duration`` (ADR-0132), so ``early_finish - early_start`` is *not*
           ``duration``. Read this for load, float and what is left to schedule,
           never as the task's span.
        4. **Late** (``late_start`` / ``late_finish``): the backward-pass limit
           that neither delays the project finish nor misses a deadline.
           ``late - early`` is the slack that ``total_float`` reports; with a missed
           deadline the late dates are before the early ones.
        5. **Planned** (``planned_start`` / ``planned_finish``): the user's
           intent, an input. ``planned_start`` is a start-no-earlier-than floor
           the engine honors; ``planned_finish`` is a deadline it reports against
           (see the note above). Neither is a result.

        ``early_*``, ``late_*`` and ``scheduled_start`` are outputs that
        ``schedule()`` overwrites; ``planned_*`` and ``actual_*`` are inputs.

    Attributes:
        id: Task identifier; a string, unique within the project.
        name: Display name.
        duration: Work estimate in whole working days (a ``timedelta``); a
            sub-day value is refused. For an in-progress task the engine schedules
            only the remaining portion (see ``percent_complete``).
        planned_start: User-set start-no-earlier-than constraint, honored as a
            floor by the CPM pass. ``None`` means unconstrained.
        planned_finish: Deadline: the day the task should be finished by, inclusive.
            A non-working day is read as the last working day before it on the task's
            own calendar. Bounds late dates and floats only (see the note above); on a
            summary it bounds every leaf under it, on a completed task nothing. A
            value on or after the project finish changes nothing. ``None`` means no
            deadline.
        early_start: Computed. Earliest start of the *remaining* work (for an
            in-progress task the data date, or a later ``planned_start`` or
            predecessor constraint, ADR-0132). An input value is ignored
            and overwritten by ``schedule()``.
        early_finish: Computed. Earliest finish; also the finish of a milestone's
            shown day. An input value is overwritten.
        late_start: Computed. Latest start that does not delay the project
            finish or miss a deadline. An input value is overwritten.
        late_finish: Computed. Latest finish that does not delay the project
            finish or miss a deadline. An input value is overwritten.
        total_float: Computed. How long the task can slip without delaying the
            project finish or missing a deadline, counted in the task's own working
            days. Negative only when a deadline on the task or downstream of it
            cannot be met: the working days it is behind.
        free_float: Computed. How long the task can slip without delaying any
            successor. Never negative, and zero when total float is.
        is_critical: Computed. ``True`` when the task's total float is zero or less
            and it is not complete.
        percent_complete: Progress in [0, 100]; a value outside the range is
            refused, not clamped. Only the remaining share of ``duration`` is
            scheduled, forward from the project ``status_date`` (ADR-0132).
        actual_start: Recorded start date, or ``None`` if work has not begun.
        actual_finish: Recorded finish date. When set the task is complete and
            pinned to its recorded dates: not re-scheduled, and not re-sampled
            in Monte Carlo.
        optimistic_duration: Three-point (PERT) optimistic estimate used by
            Monte Carlo, or ``None``.
        most_likely_duration: Three-point most-likely estimate, or ``None``.
        pessimistic_duration: Three-point pessimistic estimate, or ``None``.
        delivery_mode: ``DeliveryMode.SCRUM`` makes the task sample from the
            project's velocity distribution in Monte Carlo using ``story_points``;
            ``None`` is treated as ``WATERFALL``.
        story_points: Committed story points for a ``SCRUM`` task, or ``None``.
        calendar_id: Per-task calendar (ADR-0120 D3). When set, this task's
            *duration* arithmetic uses ``Project.calendars[calendar_id]`` instead of
            the pass-level ``Project.calendar`` — the substrate for a program-scoped
            CPM pass where tasks from different member projects each keep their own
            working week in one merged schedule. ``None`` (the default) means "use
            the pass-level calendar". When the project's ``calendars`` registry is
            ``None`` or empty, a set id is ignored and the task uses the pass-level
            calendar, so single-calendar documents schedule unchanged. When the
            registry is non-empty, an id naming no entry in it is **refused** with
            :class:`~trueppm_scheduler.engine.InvalidScheduleInput` by every entry
            point — it is never silently scheduled on the pass-level calendar, where
            a typo would yield a plausible schedule on the wrong working week.
        live_day_end_on: Input only, read on a **completed milestone** with
            recorded actuals (#4525). The day the caller's previous run showed
            this milestone on with ``milestone_at_day_end`` True — that run's
            ``early_finish`` — or ``None``. It is the whole of the sign-off pin's
            edge (ADR-0136, #5017): when it names the recorded day
            (``actual_finish``, else ``actual_start``) the milestone sits at the
            end of that day, and otherwise at the start of it. No predecessor is
            read, open or complete, so closing a milestone on its forecast day
            keeps the edge it had live, and nothing about its predecessors moves
            its successors afterward. A caller that persists schedule output (as
            the TruePPM API does) passes it back; with ``None`` (the default) a
            closed milestone sits at the start of its recorded day. Ignored on any
            other task.
        zero_remaining: Input. ``True`` says an open task with work has **no
            remaining work** (ADR-1474, #4819) while ``duration`` and
            ``percent_complete`` still describe the work that was done. It is how
            :func:`~trueppm_scheduler.perturb_task_duration` expresses a what-if
            pull-in that uses up all remaining work: the task is placed as an
            instant, like a milestone, so finish-to-start and finish-to-finish
            links out of it measure from that instant, but its start-to-start and
            start-to-finish links keep measuring from its recorded
            ``actual_start`` when it has one; with progress and no recorded start
            they measure from the instant (#5182). It does not complete the task.
            Ignored on a completed task and on a zero-duration milestone, which
            already has no remaining work.
        live_link_on: Input only, read on a **completed milestone** with
            recorded actuals that sits at the start of its recorded day (#5089).
            The ``milestone_link_on`` the caller's previous run returned for this
            milestone, or ``None``. It is the midnight a calendar-day lag out of
            the closed milestone counts from: kept as given when it is one of the
            midnights that are the same working-time point as the start of the
            recorded day (that day and the non-working run before it), and
            otherwise clamped into that run, so no predecessor is read and an edit
            to a completed predecessor's lag or recorded finish moves none of the
            milestone's successors. On the project-start day it is not clamped
            below, since the project start only bounds where a milestone is shown
            (#4225). The clamp applies only to the successors: the milestone's
            ``milestone_link_on`` returns this value unchanged, so a clamp forced
            by an input that is later reverted (a moved project start) does not
            outlive it. With ``None`` (the default) the midnight is re-read from the
            milestone's completed predecessors (#4690), so such an edit can still
            move a lagged successor, in the direction of the edit. Ignored on any
            other task.
        live_link_at_day_end: Input only, read together with ``live_link_on``. The
            ``milestone_link_at_day_end`` the caller's previous run returned for
            this milestone: the edge its links' midnight was read on. Without it a
            milestone closed on the project-start day can move a milestone linked
            from it with no lag from the end of one working day to the start of the
            next, because the midnight alone does not say which edge it was read
            on. Honored only on the project-start day, the only day a live
            milestone can be shown at the start of while its links read as the end
            of the day before; ``False`` (the default) links from the start of a
            day. Ignored without ``live_link_on``.
        scheduled_start: Computed. Start of the task's whole span (ADR-0752): for
            an in-progress task this is where the work began, whereas
            ``early_start`` is where the remaining work begins. An input value is
            overwritten.
        milestone_at_day_end: Computed. For a zero-duration milestone, ``True``
            when its instant is the end of the day it is shown on
            (``early_start``), ``False`` for the start of that day; always
            ``False`` on a task that is not a milestone. An input value is
            overwritten. Never diff two shown days as a slip; see
            :class:`~trueppm_scheduler.engine.ScheduleResult`.
        milestone_link_on: Computed. For a zero-duration milestone, the date
            whose midnight its successors' links measure from (the end of a day
            reads as the next day's midnight); ``None`` on any other task. It
            differs from ``early_start`` when a lag lands the milestone in
            non-working time (``A -FS+1d-> M`` with ``A`` done on Friday links
            from Sunday and is shown on Monday) or a floor holds it. A caller that
            persists schedule output hands it back as ``live_link_on`` (#5089); on
            a milestone that read a hand-back it is that hand-back, unchanged. An
            input value is overwritten.
        milestone_link_at_day_end: Computed with ``milestone_link_on``: ``True``
            when that midnight is read as the end of the day before it, ``False``
            when it is read as the start of its own day, and ``False`` on any other
            task. It differs from ``milestone_at_day_end`` only for a milestone the
            project start alone holds: that one is shown at the start of the
            project-start day while its successors measure from the earlier position
            its links gave it. A caller that hands ``milestone_link_on`` back as
            ``live_link_on`` hands this back as ``live_link_at_day_end``; on a
            milestone that read a hand-back it is that hand-back, unchanged. An
            input value is overwritten.
        summary_at_day_end: Computed by
            :func:`~trueppm_scheduler.roll_up_summary` on the summary row it
            returns: ``True`` when the summary's ``early_finish`` is the end of
            that day, ``False`` when it is the start of it, which is so only when
            every leaf finishing on that day is a start-of-day milestone. Read a
            start-of-day finish as the end of the working day before it, as for a
            milestone. ``None`` on every row that is not a rolled-up summary,
            including every row ``schedule()`` returns; an input value is
            overwritten there.
    """

    id: str
    name: str
    duration: timedelta

    # Planned dates (user-set). ``planned_start`` is a start-no-earlier-than floor in
    # the forward pass; ``planned_finish`` is a deadline, a ceiling on late dates that
    # moves nothing (ADR-1763).
    planned_start: date | None = None
    planned_finish: date | None = None

    # CPM-computed dates
    early_start: date | None = None
    early_finish: date | None = None
    late_start: date | None = None
    late_finish: date | None = None

    # Float
    total_float: timedelta = field(default_factory=timedelta)
    free_float: timedelta = field(default_factory=timedelta)

    # Status
    is_critical: bool = False
    # Progress (ADR-0132). Consumed by both schedule() and monte_carlo() as a
    # remaining-duration driver: an in-progress task contributes only
    # ``duration`` less its elapsed days of remaining work (10 days at 25% leaves
    # 8; ADR-0132 §2a). Elapsed is ``duration * percent_complete/100`` computed
    # exactly on the decimal the value prints as, snapped to a whole day within
    # 1e-9 and otherwise floored, and below 100% never the whole duration
    # (``_elapsed_working_days``, #5034). It is scheduled forward from the
    # project ``status_date`` (the data date), not its full estimate from
    # project start. A value outside [0, 100] is refused with an error, not
    # clamped (#4513).
    percent_complete: float = 0.0

    # Actuals (ADR-0132). When ``actual_finish`` is set the task is treated as
    # complete and pinned to its recorded dates — not re-scheduled or (in Monte
    # Carlo) re-sampled. ``actual_start`` records when work began; both default
    # to absent, so a document with no actuals schedules exactly as before.
    actual_start: date | None = None
    actual_finish: date | None = None

    # Three-point estimation (PERT)
    optimistic_duration: timedelta | None = None
    most_likely_duration: timedelta | None = None
    pessimistic_duration: timedelta | None = None

    # Agile-aware Monte Carlo (#411). ``delivery_mode=SCRUM`` + ``story_points``
    # make the task sample from the project's velocity distribution instead of a
    # three-point estimate. ``None`` delivery_mode == WATERFALL (backward compatible
    # with every existing serialized document — both fields default to absent).
    delivery_mode: DeliveryMode | None = None
    story_points: float | None = None

    # Per-task calendar (ADR-0120 D3). Documented under ``Attributes:`` in the
    # class docstring so ``help(Task)`` shows the unknown-id refusal (#4516).
    calendar_id: str | None = None

    # Span start (ADR-0752). ``early_start`` means the *remaining-work window*
    # for an in-progress task (ADR-0132); ``scheduled_start`` means the task's
    # whole span instead, so a bar/consumer that wants "where does this task's
    # work begin" never has to branch on task state. See
    # :func:`trueppm_scheduler.engine._compute_scheduled_start` for the
    # per-state derivation table. ``scheduled_finish`` is deliberately NOT a
    # field here — it is always identical to ``early_finish`` (remaining work
    # ends when the task ends), so a second stored/computed date would just be
    # a copy; callers that want it read ``early_finish`` under that name.
    scheduled_start: date | None = None

    # Where a zero-duration milestone sits within the day it is shown on (#4079).
    # A milestone is an instant; ``early_start == early_finish`` is only the day it
    # is *shown* on. ``True`` means the instant is the END of that day — the
    # milestone follows work (``A(Mon..Fri) -FS-> M`` shows ``M`` at the close of
    # Friday). ``False`` means the START of that day — it is held by a floor
    # (project start, SNET, data date, recorded actual start) or an SS link from
    # work, or a lag lands it on or just after non-working time and it is shown at
    # the start of the next working day (#4173) — and for every task that is not a
    # milestone. A completed milestone with recorded actuals keeps the edge it had
    # live (#4433, #4525), and its instant is on its recorded day (``actual_finish``,
    # else ``actual_start``): ``True`` exactly when ``live_day_end_on`` names that
    # day (the previous run's end-of-day reading), since the sign-off pin alone
    # decides it (#5017); no predecessor is read. The
    # end of a Friday and the start of the next Monday are the same point in
    # working time, so the shown day can hop a weekend with no working-time move:
    # never diff two shown days as a slip (#4178, see ``ScheduleResult``).
    # Computed by the engine; an input value is ignored and overwritten.
    milestone_at_day_end: bool = False
    # Input only; see ``live_day_end_on`` under Attributes (#4525).
    live_day_end_on: date | None = None
    # Input only; see ``zero_remaining`` under Attributes (ADR-1474, #4819).
    zero_remaining: bool = False
    # Input only; see ``live_link_on`` under Attributes (#5089).
    live_link_on: date | None = None
    # Computed; see ``milestone_link_on`` under Attributes (#5089).
    milestone_link_on: date | None = None
    # Input only; see ``live_link_at_day_end`` under Attributes.
    live_link_at_day_end: bool = False
    # Computed; see ``milestone_link_at_day_end`` under Attributes.
    milestone_link_at_day_end: bool = False
    # Computed; see ``summary_at_day_end`` under Attributes. Separate from
    # ``milestone_at_day_end``, whose ``False`` on a zero-duration row already means
    # "start of the day" and on work means "not a milestone".
    summary_at_day_end: bool | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize the task to a JSON-safe dict.

        Durations are emitted as seconds (floats), dates as ISO-8601 strings, and
        ``delivery_mode`` as its enum value — the inverse of :meth:`from_dict`.

        Raises:
            InvalidScheduleInput: If a field holds a value :meth:`from_dict` would
                refuse on the way back in — a wrong type (a string date, a
                ``datetime``, an ``int`` duration, a non-``bool`` flag, a
                non-:class:`DeliveryMode` ``delivery_mode``), a non-finite number,
                or a ``percent_complete`` outside [0, 100] (#4517).
        """
        _validate_task_fields(self)
        result: dict[str, Any] = _serialize(asdict(self))
        # ``zero_remaining`` is emitted only when set, as the Rust engine does
        # (``skip_serializing_if = "is_false"``). A document for a network that does
        # not use it is then byte-identical to one from before the key existed, so
        # the Monte Carlo seed and answer-stamp ``input_hash`` derived from it do not
        # move on upgrade, and an older engine still reads it (ADR-1474).
        if not self.zero_remaining:
            del result["zero_remaining"]
        # The #5089 link-instant pair and the summary finish edge are emitted only when
        # set, for the same reason.
        for name in ("live_link_on", "milestone_link_on", "summary_at_day_end"):
            if result[name] is None:
                del result[name]
        for name in ("live_link_at_day_end", "milestone_link_at_day_end"):
            if not result[name]:
                del result[name]
        return result

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Self:
        """Build a :class:`Task` from a :meth:`to_dict` mapping.

        Args:
            data: A task mapping. ``duration`` and the PERT/float fields are
                seconds (int/float) or timedeltas; date fields are strict
                ISO-8601 ``YYYY-MM-DD`` strings; ``delivery_mode`` is a
                :class:`DeliveryMode` value.

        Returns:
            The reconstructed :class:`Task`.

        Raises:
            InvalidScheduleInput: If ``data`` is not a mapping, a required field is
                missing or malformed, a key is not a :class:`Task` field, a numeric
                field is non-finite, or ``delivery_mode`` is not a known mode. The
                message names the field and the task id.
        """
        return _read("Invalid task document", cls._from_document, data, _task_label)

    @classmethod
    def _from_document(cls, data: Any) -> Self:
        """:meth:`from_dict` without the message prefix; may raise a ``ValueError``."""
        _check_object(data)
        _check_keys(data, cls)
        d = dict(data)
        _require_str(d, "id", "task")
        _require_str(d, "name", "task")
        d["duration"] = _parse_timedelta(d["duration"], "duration")
        d["total_float"] = _parse_timedelta(d.get("total_float", 0), "total_float")
        d["free_float"] = _parse_timedelta(d.get("free_float", 0), "free_float")
        _require_bool(d, "is_critical")
        _require_bool(d, "milestone_at_day_end")
        _require_bool(d, "zero_remaining")
        _require_bool(d, "live_link_at_day_end")
        _require_bool(d, "milestone_link_at_day_end")
        if d.get("summary_at_day_end") is not None:
            _require_bool(d, "summary_at_day_end")
        # Rust ``percent_complete: f64`` refuses an explicit null; Python used
        # to treat it as 0% (#4708). An absent key still defaults to 0.
        if "percent_complete" in d and d["percent_complete"] is None:
            raise ValueError("percent_complete must be a number, got NoneType: None.")
        _check_finite(d, "percent_complete")
        _check_percent_range(d)
        _check_finite(d, "story_points")
        _coerce_task_dates(d)
        _coerce_pert_durations(d)
        _coerce_delivery_mode(d)
        # Rust ``calendar_id: Option<String>``; a non-string id is refused by
        # schedule() too, so accepting it here split the accepted set (#4517).
        if d.get("calendar_id") is not None and not isinstance(d["calendar_id"], str):
            raise ValueError(
                f"calendar_id must be a string or null (got {_short_repr(d['calendar_id'])})."
            )
        return cls(**d)


# --- Document reading: what a message says about where it went wrong (#5028, #5029) ---

_LABEL_ID_LIMIT = 80

_T = TypeVar("_T")


def _no_label(data: Any) -> str:
    return ""


def _read(
    where: str,
    parse: Callable[[Any], _T],
    data: Any,
    label: Callable[[Any], str] = _no_label,
) -> _T:
    """``parse(data)``, with a failure re-raised as ``InvalidScheduleInput`` saying where.

    Each object of a document is read through one call, so the prefixes stack from the
    outside in (``Invalid project document: tasks[1] (id 'b'): duration must be ...``).
    ``label`` runs only on a failure. A message this module wrote as an
    ``InvalidScheduleInput`` is already bounded and escaped and is kept whole; capping it
    again at each level would cut the reason off behind a long id. Any other
    exception goes through :func:`_error_text`.
    """
    try:
        return parse(data)
    except (KeyError, ValueError, TypeError, AttributeError) as err:
        # Function-local import: models <-> engine is circular at module load.
        from trueppm_scheduler.engine.errors import InvalidScheduleInput

        text = str(err) if isinstance(err, InvalidScheduleInput) else _error_text(err)
        raise InvalidScheduleInput(f"{where}{label(data)}: {text}") from err


def _task_label(data: Any) -> str:
    """`` (id 'b')`` for a task document with a string id, else nothing."""
    task_id = data.get("id") if isinstance(data, Mapping) else None
    return f" (id {_short_repr(task_id, _LABEL_ID_LIMIT)})" if isinstance(task_id, str) else ""


def _dependency_label(data: Any) -> str:
    """`` ('a' -> 'b')`` for a dependency document; ``?`` stands for an unusable endpoint."""
    if not isinstance(data, Mapping):
        return ""
    ends = [data.get("predecessor_id"), data.get("successor_id")]
    if not any(isinstance(end, str) for end in ends):
        return ""
    shown = [_short_repr(end, _LABEL_ID_LIMIT) if isinstance(end, str) else "?" for end in ends]
    return f" ({' -> '.join(shown)})"


def _check_object(data: Any, what: str = "") -> None:
    """Refuse a document (or a nested part of one) that is not a JSON object."""
    if not isinstance(data, Mapping):
        raise ValueError(f"{what}must be a JSON object, got {type(data).__name__}.")


@cache
def _document_keys(cls: type) -> tuple[frozenset[str], tuple[str, ...]]:
    """The keys a ``cls`` document may carry, and the ones it must.

    Derived from the dataclass, as ``project.schema.json`` is, so a new field is
    readable without a second list to keep in step. Computed fields are included:
    ``to_dict`` emits them and ``from_dict`` reads its own output back.
    """
    own = [f for f in fields(cls) if f.init]  # a calendar's private caches are not init
    required = tuple(f.name for f in own if f.default is MISSING and f.default_factory is MISSING)
    return frozenset(f.name for f in own), required


def _check_keys(data: Mapping[Any, Any], cls: type, extra: frozenset[str] = frozenset()) -> None:
    """Refuse a key the format does not define, then a required one that is absent.

    A dropped key is a silent wrong schedule: a misspelled ``dep_type`` or ``lag`` used
    to schedule as a plain FS link with no warning (#5029). The unknown key is reported
    first because it is usually the misspelling of the one that is missing.
    """
    allowed, required = _document_keys(cls)
    allowed |= extra
    if not allowed.issuperset(data):
        unknown = [key for key in data if key not in allowed]
        names = _short_list(unknown, lambda key: _short_repr(key, _REPR_ID_LIMIT))
        raise ValueError(f"unknown key(s): {names}.")
    for name in required:
        if name not in data:
            raise ValueError(f"missing required field {name!r}.")


def _read_each(
    data: Mapping[str, Any],
    field_name: str,
    parse: Callable[[Any], _T],
    label: Callable[[Any], str] = _no_label,
) -> list[_T]:
    """Read every element of a list field, naming the index of the one that fails."""
    return [
        _read(f"{field_name}[{i}]", parse, item, label)
        for i, item in enumerate(_list_field(data, field_name))
    ]


def _read_calendars(raw: Any) -> dict[str, Calendar] | None:
    """The per-task calendar registry (ADR-0120 D3); ``None`` means one calendar."""
    if raw is None:
        return None
    _check_object(raw, "calendars ")
    # JSON keys are always strings; a Python-dict caller's int key would not
    # survive to_json (#4517).
    if any(not isinstance(cid, str) for cid in raw):
        raise ValueError("calendars keys must be string calendar ids.")
    return {
        cid: _read(f"calendars[{_short_repr(cid, _LABEL_ID_LIMIT)}]", Calendar._from_document, cal)
        for cid, cal in raw.items()
    }


def _require_str(d: dict[str, Any], field_name: str, owner: str) -> None:
    """Reject a non-string ``id``/``name`` on the ``from_dict`` path (#4130).

    The Rust engine's ``id``/``name`` are ``String`` under serde, so an integer id
    fails to parse there; Python used to accept it, scheduling the task as an
    isolated node (a dependency endpoint is string-checked, so it can never match),
    while an unhashable id (list/dict) or ``None`` leaked a bare TypeError/ValueError
    from the graph. :func:`_check_keys` has already refused a missing key.
    """
    if field_name in d and not isinstance(d[field_name], str):
        from trueppm_scheduler.engine.errors import InvalidScheduleInput

        raise InvalidScheduleInput(
            f"{owner} {field_name} must be a string (got {type(d[field_name]).__name__}: "
            f"{_short_repr(d[field_name])})."
        )


def _require_number(value: Any, field_name: str) -> None:
    """Reject anything that is not a real JSON number (``int``/``float``, not ``bool``).

    ``float()`` accepts ``"259200"``, ``"2.592e5"``, ``" 86400 "`` and ``"259_200"``,
    and ``bool`` is an ``int`` subclass, so a bare ``float(val)`` let documents
    through that the Rust engine's serde rejects (``invalid type: string, expected
    f64``) — acceptance the 1.0 document format would otherwise inherit (#4512).
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(
            f"{field_name} must be a number, got {type(value).__name__}: {_short_repr(value)}."
        )
    # An int beyond f64 range makes float() raise a bare OverflowError that escapes
    # the InvalidScheduleInput wrappers; Rust's serde rejects the same literal.
    if isinstance(value, int) and abs(value) > sys.float_info.max:
        raise ValueError(f"{field_name} is out of range for a finite number.")


def _require_bool(d: dict[str, Any], field_name: str) -> None:
    """Reject a non-``bool`` boolean field (Rust: ``invalid type, expected a boolean``)."""
    if field_name in d and not isinstance(d[field_name], bool):
        raise ValueError(
            f"{field_name} must be a boolean, got {type(d[field_name]).__name__}: "
            f"{_short_repr(d[field_name])}."
        )


def _check_percent_range(d: dict[str, Any]) -> None:
    """Reject a ``percent_complete`` outside [0, 100] (#4513).

    Mirrors the engine's ``_validate_task_numerics`` so the document path refuses at
    parse time, as it already does for a non-finite value.
    """
    value = d.get("percent_complete")
    if value is not None and not 0 <= float(value) <= 100:
        raise ValueError("percent_complete must be between 0 and 100.")


def _check_finite(d: dict[str, Any], field_name: str) -> None:
    """Reject a non-finite numeric field.

    ``from_json`` rejects NaN/Infinity at the JSON layer, but the ``from_dict`` path
    bypasses ``json.loads`` — without this an infinite ``story_points`` slips through
    parse and only blows up later as a bare ``OverflowError`` inside the velocity
    sampler (``int(np.ceil(inf/mean))``), bypassing the documented input contract
    (#1010). NaN is harmless (it fails the ``> 0`` sampler gate); Infinity is not.
    """
    value = d.get(field_name)
    if value is None:
        return
    _require_number(value, field_name)
    if not math.isfinite(float(value)):
        raise ValueError(f"{field_name} must be a finite number.")


def _list_field(d: Mapping[str, Any], field_name: str) -> list[Any]:
    """Return ``d[field_name]`` (default ``[]``), refusing a non-list (#4521).

    Rust's ``Vec<T>`` accepts only a JSON array; iterating ``""`` or ``{}`` parsed
    as an empty collection in Python. The ValueError is wrapped as
    ``InvalidScheduleInput`` by ``Project.from_dict``.
    """
    value = d.get(field_name, [])
    if not isinstance(value, list):
        raise ValueError(
            f"{field_name} must be a list (got {type(value).__name__}: {_short_repr(value)})."
        )
    return value


def _check_velocity_samples(velocity_samples: Any) -> None:
    """Reject a non-finite velocity sample on the ``from_dict`` path.

    ``from_json`` rejects non-finite literals up front, but a dict built in Python can
    smuggle an ``inf`` sample that later poisons the bootstrap mean in the velocity
    sampler (#1010). The bare ``ValueError`` is re-wrapped as ``InvalidScheduleInput``
    by the caller, matching the rest of the deserialization surface.
    """
    if velocity_samples is None:
        return
    # Rust ``Option<Vec<Option<f64>>>`` takes only a JSON array; iterating ``""`` or
    # ``{}`` parsed as "no samples" in Python (#4521).
    if not isinstance(velocity_samples, list):
        raise ValueError(
            f"velocity_samples must be a list (got {type(velocity_samples).__name__}: "
            f"{_short_repr(velocity_samples)})."
        )
    for s in velocity_samples:
        if s is not None:
            _require_number(s, "velocity_samples")
            if not math.isfinite(float(s)):
                raise ValueError(f"velocity_samples must be finite numbers (got {_short_repr(s)}).")


def _check_sprint_length(sprint_length_days: Any) -> None:
    """Pin ``sprint_length_days`` to an int on the ``from_dict`` path (#2178).

    It reaches ``project.sprint_length_days <= 0`` and the velocity sampler's index
    math unchecked otherwise: a non-numeric value (``"abc"``, a list, a dict) leaked a
    bare ``TypeError`` from the ``<=`` compare, and a fractional value (``2.5``) was
    silently accepted while the Rust engine only round-trips an integer sprint length —
    the silent Python↔Rust type divergence #1862 closed for
    ``hours_per_day``/``working_days``.

    ``bool`` is an ``int`` subclass but never a meaningful sprint length, so it is
    rejected explicitly.
    """
    if sprint_length_days is None:
        return
    if isinstance(sprint_length_days, bool) or not isinstance(sprint_length_days, int):
        raise ValueError(
            f"sprint_length_days must be an integer (got {_short_repr(sprint_length_days)})."
        )
    if sprint_length_days <= 0:
        # A zero or negative sprint has no working days to deliver points in; it used
        # to disable velocity forecasting silently (#5013), like an absent value.
        raise ValueError(
            "sprint_length_days must be a positive integer (got "
            f"{_short_repr(sprint_length_days)})."
        )


def _coerce_task_dates(d: dict[str, Any]) -> None:
    """Parse every strict ISO-8601 date field in place."""
    for f in _TASK_DATE_FIELDS:
        if d.get(f) is not None:
            d[f] = _parse_date(d[f], f)


def _coerce_pert_durations(d: dict[str, Any]) -> None:
    """Parse the three PERT duration fields in place."""
    for f in ("optimistic_duration", "most_likely_duration", "pessimistic_duration"):
        if d.get(f) is not None:
            d[f] = _parse_timedelta(d[f], f)


def _coerce_delivery_mode(d: dict[str, Any]) -> None:
    """Parse ``delivery_mode`` in place, naming the allowed values on failure.

    Same first-run-legibility treatment as ``dep_type`` (#947): name the field and
    list the allowed modes instead of surfacing a bare enum ``ValueError``.
    """
    from trueppm_scheduler.engine.errors import InvalidScheduleInput

    if d.get("delivery_mode") is None:
        return
    # Type-checked before the lookup: the enum's own ValueError reprs the value, which
    # raises RecursionError for a deeply nested one (#5469).
    raw = d["delivery_mode"]
    allowed = ", ".join(m.value for m in DeliveryMode)
    message = f"Invalid delivery_mode {_short_repr(raw)}; must be one of: {allowed}."
    if not isinstance(raw, (str, DeliveryMode)):
        raise InvalidScheduleInput(message)
    try:
        d["delivery_mode"] = DeliveryMode(raw)
    except ValueError as err:
        raise InvalidScheduleInput(message) from err


@pickle_as_field_dict
@dataclass(slots=True, kw_only=True)
class Dependency:
    """A precedence relationship between two tasks.

    Attributes:
        predecessor_id: Id of the task that constrains the successor.
        successor_id: Id of the task being constrained.
        dep_type: Link type (``FS`` by default).
        lag: Offset applied to the link, a ``timedelta`` (negative is a lead).
            Counted in **calendar days**, not working days: the offset is applied
            as elapsed time from the predecessor's date, and only the resulting
            candidate date is then snapped forward to the next working day on
            the **successor's** calendar (``Task.calendar_id`` when set, else the
            project calendar). A 2-day FS lag after a Friday finish therefore
            lands on Monday, the same as no lag. A lead (negative lag) follows
            the same rule and snaps forward, never backward. A sub-day lag is
            refused with ``InvalidScheduleInput``. An FF or SF link between
            tasks on **different** calendars reads its anchor on the
            predecessor's calendar and places the successor's finish on the
            successor's: with no lag the successor only has to reach the anchor
            in working time on its own week, and a lead counts back from that
            finish (ADR-1574).
    """

    predecessor_id: str
    successor_id: str
    dep_type: DependencyType = DependencyType.FS
    lag: timedelta = field(default_factory=timedelta)

    def to_dict(self) -> dict[str, Any]:
        """Serialize to a JSON-safe dict (``dep_type`` as its value, lag as seconds).

        Raises:
            InvalidScheduleInput: If an id is not a string, ``dep_type`` is not a
                :class:`DependencyType`, or ``lag`` is not a ``timedelta`` (#4517).
        """
        _validate_dependency_fields(self)
        return {
            "predecessor_id": self.predecessor_id,
            "successor_id": self.successor_id,
            "dep_type": self.dep_type.value,
            "lag": self.lag.total_seconds(),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Self:
        """Build a :class:`Dependency` from a :meth:`to_dict` mapping.

        Args:
            data: A mapping with ``predecessor_id``, ``successor_id``, an optional
                ``dep_type`` (defaults to ``FS``), and an optional ``lag`` in
                seconds.

        Returns:
            The reconstructed :class:`Dependency`.

        Raises:
            InvalidScheduleInput: If ``data`` is not a mapping (``None``, a string,
                a list, ...), a required key is missing, a key is not a
                :class:`Dependency` field, ``predecessor_id``/``successor_id`` is not
                a string, ``dep_type`` is not a known dependency type, or ``lag`` is
                not a finite number of seconds (strings and bools refused) (#4522).
                The message names the field and both endpoints.
        """
        return _read("Invalid dependency document", cls._from_document, data, _dependency_label)

    @classmethod
    def _from_document(cls, data: Any) -> Self:
        """:meth:`from_dict` without the message prefix; may raise a ``ValueError``."""
        _check_object(data)
        _check_keys(data, Dependency)
        d = dict(data)
        # The Rust ``predecessor_id``/``successor_id`` are ``String`` under serde, so
        # a non-string id fails to parse there; Python used to accept it (#4521).
        _require_str(d, "predecessor_id", "dependency")
        _require_str(d, "successor_id", "dependency")
        return cls(
            predecessor_id=d["predecessor_id"],
            successor_id=d["successor_id"],
            dep_type=_parse_dep_type(d.get("dep_type", "FS")),
            lag=_parse_timedelta(d.get("lag", 0), "lag"),
        )


def _parse_dep_type(raw: Any) -> DependencyType:
    """``raw`` as a :class:`DependencyType`, listing the allowed values on failure.

    The enum's own ``'XX' is not a valid DependencyType`` neither names the field nor
    says what *is* allowed (#947).
    """
    allowed = ", ".join(t.value for t in DependencyType)
    message = f"Invalid dep_type {_short_repr(raw)}; must be one of: {allowed}."
    # Type-checked first: the enum's ValueError reprs the value (#5469).
    if not isinstance(raw, str):
        _invalid(message)
    try:
        return DependencyType(raw)
    except ValueError:
        _invalid(message)


def _mask_days_between(lo: int, hi: int, mask: int) -> int:
    """Ordinals in ``[lo, hi)`` whose weekday is set in the ``working_days`` bitmask.

    ``date.fromordinal(1)`` is a Monday, so an ordinal's weekday bit is
    ``(o - 1) % 7`` — the same Monday=0 numbering :meth:`Calendar.is_working_day`
    reads from ``date.weekday()``. Module-level (rather than nested in
    :class:`Calendar` or :mod:`engine`) because both :class:`Calendar`'s exception
    coalescing (#4176) and :func:`engine._working_days_between` need it — moved
    here from :mod:`engine` when the coalescing decision started depending on it.
    """
    n = hi - lo
    if n <= 0:
        return 0
    full_weeks, rem = divmod(n, 7)
    count = full_weeks * (mask & 0b1111111).bit_count()
    # The weekday of an ordinal repeats every 7, so the leftover days are read from
    # ``lo`` itself rather than from ``lo + full_weeks * 7``.
    for o in range(lo, lo + rem):
        count += (mask >> ((o - 1) % 7)) & 1
    return count


@pickle_as_field_dict
@dataclass(slots=True, kw_only=True)
class Calendar:
    """Defines working time for scheduling calculations.

    working_days is a 7-bit mask where bit 0 = Monday, bit 6 = Sunday.
    Default 0b0011111 (Mon-Fri).

    Note:
        Concurrency: a ``Calendar`` is mutable and carries a lazily built
        internal exception index; it is **not synchronized**. Sharing one
        instance across threads that only read it (for example concurrent
        :func:`~trueppm_scheduler.schedule` calls) is fine. Mutating it
        (reassigning ``working_days`` or ``exceptions``) while another thread
        schedules against it is unsupported; build a new ``Calendar`` per change.

    Note:
        Reserved-but-inert fields: ``hours_per_day`` and ``timezone`` are
        accepted for serialization parity but are **not yet consumed** by the
        engine — scheduling is in whole-day units, so ``Calendar(hours_per_day=4)``
        does *not* produce half-day scheduling. Sub-day scheduling is a future
        change (#1216).

    Attributes:
        working_days: 7-bit mask of working weekdays, bit 0 = Monday through
            bit 6 = Sunday. Defaults to ``0b0011111`` (Monday to Friday).
        exceptions: Non-working :class:`DateRange` runs (holidays, shutdowns),
            inclusive on both ends. Any iterable is accepted on construction and
            normalized to a tuple; to change the set, assign a new value rather
            than mutating in place.
        hours_per_day: Reserved: round-trips for parity but is not consumed; the
            engine schedules in whole days.
        timezone: Reserved: round-trips for parity but is not consumed.
    """

    working_days: int = 0b0011111
    # Normalized to a tuple in __post_init__ (#2462) so the cached exception index
    # below cannot go stale: a tuple cannot be appended to or element-assigned, and
    # DateRange is frozen, so the only way to change the exception set is to assign
    # a NEW object to this attribute — which the cache detects by identity. Any
    # iterable of DateRange is accepted on construction, so ``Calendar(exceptions=[...])``
    # (the common call, including the TruePPM API's) is unaffected; only in-place
    # mutation, which was silently wrong before, now raises.
    exceptions: Sequence[DateRange] = field(default_factory=tuple)
    # RESERVED (#826): the engine schedules in whole-day units, so hours_per_day
    # and timezone are NOT consumed by CPM/Monte Carlo today — they round-trip for
    # API/calendar parity only. hours_per_day in particular is a knob users will
    # assume affects calculation; it does not (yet). Documented rather than removed
    # so serialized calendars stay valid; sub-day scheduling is a future change.
    hours_per_day: float = 8.0
    timezone: str = "UTC"

    # Cached sorted/merged exception intervals as parallel ordinal lists, for an
    # O(log E) is_working_day lookup instead of an O(E) linear scan (#1206). The
    # calendar walk calls is_working_day once per day stepped, so the old linear
    # scan made a schedule on a calendar with thousands of exceptions O(span x E)
    # — minutes of synchronous work. Lazily built on first use. Excluded from init,
    # repr, equality, and the manual to_dict — not part of the public surface.
    #
    # Runs are also coalesced across any gap that contributes no mask-working day
    # (e.g. a weekend), not just overlap/adjacency (#4176): a "closed until further
    # notice" period written as thousands of weekly Mon-Fri ranges is otherwise
    # thousands of *disjoint* intervals — one per week — even though it is a single
    # continuous closure once the already-non-working weekend gaps are accounted
    # for, and the snap/subtraction helpers below cost one step per interval. The
    # third array is a prefix sum of each run's own mask-working-day count, letting
    # :meth:`_exception_mask_days` answer a span query in O(log E) even when the
    # runs are NOT coalescible (genuinely separate closures) rather than O(runs
    # overlapping the span).
    #
    # Validity is keyed on the IDENTITY of the exceptions object the index was built
    # from, and the cached source holds a strong reference to it (#2462), *and* on the
    # ``working_days`` mask the coalescing decision depends on (#4176) — a calendar
    # is mutable and the cached mask catches a same-identity ``exceptions`` rebuilt
    # under a different mask. The previous ``(len, id)`` token was unsound twice
    # over: a same-length in-place replacement changed neither term, so the stale
    # index was served; and ``id()`` is unique only among *live* objects, so a
    # dropped list's address could be reused by a new same-length one. Holding the
    # reference pins the identity for as long as the cache claims it, and the
    # tuple/frozen-DateRange normalization above makes every remaining mutation
    # shape either impossible or a new object.
    #
    # The index, its source object and its mask live in ONE tuple, assigned in a
    # single statement (#4543): a reader on another thread then sees either the old
    # complete triple or the new one, never a fresh index paired with a stale
    # source/mask. (Under the GIL the worst case of the old three-write form was a
    # redundant rebuild; this makes the publish one pointer write on any build.)
    _exc_cache: tuple[tuple[list[int], list[int], list[int]], Sequence[DateRange], int] | None = (
        field(default=None, init=False, repr=False, compare=False)
    )

    # The field objects the public calendar walks last validated (#5470). The API
    # calls those walks once per day, and ``_validate_calendar_fields`` is O(E), so
    # it runs once per field set rather than once per call. Compared by identity and
    # held by strong reference, like the index cache above: reassigning any of the
    # four fields re-validates.
    _checked: tuple[int, float, str, Sequence[DateRange]] | None = field(
        default=None, init=False, repr=False, compare=False
    )

    def __setattr__(self, name: str, value: Any) -> None:
        """Set an attribute, normalizing ``exceptions`` to an immutable tuple."""
        # Normalize any accepted iterable to the immutable tuple the cache relies on.
        # Done in __setattr__ rather than __post_init__ so it covers *both* entry
        # points — the generated __init__ (which assigns through here) and a later
        # ``cal.exceptions = [...]`` reassignment. Normalizing only at construction
        # would leave a reassigned plain list in place, and in-place mutation of
        # that list would be silently stale all over again (#2462).
        if name == "exceptions" and not isinstance(value, tuple):
            try:
                value = tuple(value)
            except TypeError as err:
                from trueppm_scheduler.engine.errors import InvalidScheduleInput

                raise InvalidScheduleInput(
                    f"Calendar exceptions must be a list (got {_short_repr(value)})."
                ) from err
        # object.__setattr__, not zero-arg super(): slots=True rebuilds the class, which
        # leaves super()'s __class__ cell pointing at the discarded original.
        object.__setattr__(self, name, value)

    def _ensure_valid(self) -> None:
        """:func:`_validate_calendar_fields`, skipped while the fields are unchanged.

        Only a success is remembered, so a malformed calendar is refused on every call.
        """
        checked = self._checked
        if (
            checked is not None
            and checked[0] is self.working_days
            and checked[1] is self.hours_per_day
            and checked[2] is self.timezone
            and checked[3] is self.exceptions
        ):
            return
        _validate_calendar_fields(self, "Calendar")
        # A non-tuple can only arrive by bypassing __setattr__, and could then be
        # mutated in place without changing identity, so it is never remembered.
        if type(self.exceptions) is tuple:
            self._checked = (
                self.working_days,
                self.hours_per_day,
                self.timezone,
                self.exceptions,
            )

    def is_working_day(self, d: date) -> bool:
        """Return whether ``d`` is a working day under this calendar.

        The predicate the whole engine rests on: every date advance in the CPM
        forward and backward passes, every lag snap, and every Monte Carlo sample
        walks days through this method. It is also the natural thing for an
        embedder to call directly.

        A date is a working day when its weekday is set in the ``working_days``
        bitmask **and** it does not fall inside any exception range. Exceptions are
        merged into disjoint intervals and binary-searched, so the cost is
        logarithmic in the exception count rather than linear — which is what keeps
        a calendar with tens of thousands of holidays usable inside the passes.

        Args:
            d: The date to test.

        Returns:
            ``True`` if work can be scheduled on ``d``, else ``False``.
        """
        # date.weekday(): Monday=0, Sunday=6
        if not (self.working_days >> d.weekday()) & 1:
            return False
        if not self.exceptions:
            return True
        # Inlined rather than delegated to _exception_run: this is the per-day hot
        # path of every calendar walk, and the extra call cost ~14% of schedule().
        starts, ends, _ = self._exception_intervals()
        o = d.toordinal()
        # The intervals are merged and disjoint, so d is an exception iff it falls
        # within the single interval whose start is the rightmost <= d. A day the
        # mask-off-gap coalescing (#4176) folded INTO a run (e.g. a weekend between
        # two exception weeks) never reaches this check: the mask test above already
        # returned False for it, so whether the merged run "contains" it is moot.
        i = bisect.bisect_right(starts, o) - 1
        return not (i >= 0 and o <= ends[i])

    def _exception_run(self, o: int) -> tuple[int, int] | None:
        """The merged exception interval containing ordinal ``o``, or ``None``.

        Returned as inclusive ``(start, end)`` ordinals. The engine's snap helpers
        use it to cross a whole exception run in one step instead of testing every
        day inside it (#4161), including across a mask-off-only gap between two
        otherwise-separate runs (#4176) — the caller only ever asks for a masked
        *working* day's ordinal (see ``_snap_to_working_day``), so a run this
        returns is never one the coalescing folded a gap day into.
        """
        if not self.exceptions:
            return None
        starts, ends, _ = self._exception_intervals()
        # The intervals are merged and disjoint, so o is an exception iff it falls
        # within the single interval whose start is the rightmost <= o.
        i = bisect.bisect_right(starts, o) - 1
        if i >= 0 and o <= ends[i]:
            return starts[i], ends[i]
        return None

    def _exception_intervals(self) -> tuple[list[int], list[int], list[int]]:
        """Return sorted, coalesced exception intervals as parallel ordinal lists.

        Also returns a prefix sum of each run's mask-working-day count
        (#1206, #4176).

        Rebuilt only when a *new* exceptions object is assigned, or the same one is
        reread under a different ``working_days`` mask — the cache holds a strong
        reference to the exceptions object it was built from and compares by
        identity (#2462), and separately compares the mask by value. Both are sound
        because the exception set is an immutable tuple of frozen ranges (cannot
        change without becoming a different object) and the mask is a plain int
        (compared by value is exactly "did it change").

        Two runs are coalesced not just when they overlap or sit day-adjacent, but
        whenever *every* day in the gap between them is already excluded by the
        ``working_days`` mask (#4176) — a "closed until further notice" period
        written as thousands of weekly Mon-Fri ranges is, once the intervening
        weekends are accounted for, a single continuous closure, and merging it
        back into one run is what makes the snap helpers and
        :meth:`_exception_mask_days` cost one step instead of one per week. This
        subsumes the plain overlap/adjacency case: a zero-or-negative-length gap
        always has zero mask-working days in it.
        """
        cache = self._exc_cache
        if cache is not None and cache[1] is self.exceptions and cache[2] == self.working_days:
            return cache[0]
        mask = self.working_days
        ranges = sorted((e.start.toordinal(), e.end.toordinal()) for e in self.exceptions)
        starts: list[int] = []
        ends: list[int] = []
        for s, e in ranges:
            if starts and _mask_days_between(ends[-1] + 1, s, mask) == 0:
                ends[-1] = max(ends[-1], e)
            else:
                starts.append(s)
                ends.append(e)
        prefix = [0] * (len(starts) + 1)
        for i, (s, e) in enumerate(zip(starts, ends, strict=True)):
            prefix[i + 1] = prefix[i] + _mask_days_between(s, e + 1, mask)
        index = (starts, ends, prefix)
        # Strong reference to ``self.exceptions``: pins the identity the check above
        # relies on, so the source object cannot be collected and have its address
        # reused (#2462). One assignment publishes index, source and mask together.
        self._exc_cache = (index, self.exceptions, mask)
        return index

    def _exception_mask_days(self, lo: int, hi: int) -> int:
        """Count mask-working days inside exception runs overlapping ``[lo, hi)``.

        This is the subtraction :func:`_working_days_between` needs.

        O(log E) via the prefix sum :meth:`_exception_intervals` builds over the
        coalesced runs (#4176): summing every overlapping run one at a time is
        O(overlapping runs), which — before the same method's mask-off-gap
        coalescing — was one run per original ``exceptions`` entry a span crossed.
        Only the first and last overlapping runs need their own arithmetic (they
        may be clipped to ``lo``/``hi``); every run strictly between them is summed
        in one prefix-sum subtraction.
        """
        if not self.exceptions:
            return 0
        starts, ends, prefix = self._exception_intervals()
        mask = self.working_days
        # Rightmost run starting <= lo (may or may not overlap [lo, hi)); runs are
        # sorted and disjoint, so every later run's start is > lo.
        a = max(0, bisect.bisect_right(starts, lo) - 1)
        # Last run with a start < hi; if it precedes `a`, nothing overlaps.
        b = bisect.bisect_left(starts, hi) - 1
        if b < a:
            return 0
        if a == b:
            s = max(starts[a], lo)
            e = min(ends[a] + 1, hi)
            return _mask_days_between(s, e, mask)
        s0 = max(starts[a], lo)
        e0 = ends[a] + 1
        # ``_mask_days_between`` returns 0 for an empty or inverted span, which is
        # what a run clipped entirely out of [lo, hi) needs — no guard required.
        first = _mask_days_between(s0, e0, mask)
        middle = prefix[b] - prefix[a + 1]
        s_last = starts[b]
        e_last = min(ends[b] + 1, hi)
        last = _mask_days_between(s_last, e_last, mask)
        return first + middle + last

    def to_dict(self) -> dict[str, Any]:
        """Serialize to a JSON-safe dict.

        Emits the ``working_days`` bitmask, serialized ``exceptions``, and the
        reserved-but-inert ``hours_per_day``/``timezone`` fields. The private
        exception-index cache is excluded — it is rebuilt lazily on load.

        Raises:
            InvalidScheduleInput: If ``working_days`` is not an integer bitmask in
                [0, 127], ``hours_per_day`` is not a finite number, ``timezone`` is
                not a string, or an exception is not a :class:`DateRange` of plain
                dates — anything :meth:`from_dict` would refuse (#4517).
        """
        _validate_calendar_fields(self, "Calendar")
        return {
            "working_days": self.working_days,
            "exceptions": [e.to_dict() for e in self.exceptions],
            "hours_per_day": self.hours_per_day,
            "timezone": self.timezone,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Self:
        """Build a :class:`Calendar` from a :meth:`to_dict` mapping.

        Args:
            data: A mapping with an optional ``working_days`` integer bitmask in
                ``[0, 127]`` (defaults to Mon-Fri), an ``exceptions`` list of
                date-range mappings, and optional ``hours_per_day``/``timezone``.

        Returns:
            The reconstructed :class:`Calendar`.

        Raises:
            InvalidScheduleInput: If ``data`` is not a mapping, a key is not a
                :class:`Calendar` field, ``working_days`` is not an integer bitmask
                in range, ``exceptions`` is not a list of date ranges,
                ``hours_per_day`` is not a number, or ``timezone`` is not a string.
        """
        return _read("Invalid calendar document", cls._from_document, data)

    @classmethod
    def _from_document(cls, data: Any) -> Self:
        """:meth:`from_dict` without the message prefix; may raise a ``ValueError``."""
        from trueppm_scheduler.engine.errors import InvalidScheduleInput

        _check_object(data)
        _check_keys(data, Calendar)
        # Validate the bitmask at parse time: a string/float/negative working_days
        # is silently accepted here and only blows up later inside schedule() as a
        # bare TypeError on ``working_days & mask`` (#1209). bool is an int subclass
        # but never a valid mask, so reject it explicitly.
        wd = data.get("working_days", 0b0011111)
        if isinstance(wd, bool) or not isinstance(wd, int) or not (0 <= wd < 0b1000_0000):
            raise InvalidScheduleInput(
                f"working_days must be an integer bitmask in [0, 127] (got {_short_repr(wd)})."
            )
        # The reserved-but-inert hours_per_day/timezone fields were duck-typed here
        # (any value passed straight through) while the Rust engine's serde is
        # type-strict — ``hours_per_day: f64`` accepts only a JSON number and
        # ``timezone: String`` only a JSON string. A document with
        # ``{"hours_per_day": "eight"}`` therefore parsed in Python and failed in
        # Rust: a silent cross-engine divergence (#1862). Validate the types here to
        # match serde's acceptance exactly. bool is an int subclass in Python but is
        # not a JSON number to serde, so reject it explicitly.
        hpd = data.get("hours_per_day", 8.0)
        if isinstance(hpd, bool) or not isinstance(hpd, (int, float)):
            raise InvalidScheduleInput(f"hours_per_day must be a number (got {_short_repr(hpd)}).")
        # A non-finite value would serialize as the ``Infinity`` literal
        # ``from_json`` refuses (#4517). It reaches here from a Python dict, and from
        # JSON too: ``json.loads`` parses an overflowing literal such as ``1e400``
        # to ``inf`` without going through the NaN/Infinity constant hook.
        if not _is_finite_real(hpd):
            raise InvalidScheduleInput(
                f"hours_per_day must be a finite number (got {_short_repr(hpd)})."
            )
        tz = data.get("timezone", "UTC")
        if not isinstance(tz, str):
            raise InvalidScheduleInput(f"timezone must be a string (got {_short_repr(tz)}).")
        # Rust ``exceptions: Vec<DateRange>`` accepts only a JSON array. Python
        # iterated any iterable, so ``""``/``{}`` parsed as "no exceptions" and
        # ``null``/``5`` leaked a bare TypeError on a direct call (#4521).
        return cls(
            working_days=wd,
            exceptions=_read_each(data, "exceptions", DateRange._from_document),
            hours_per_day=hpd,
            timezone=tz,
        )

    @classmethod
    def compose(cls, calendars: Iterable[Calendar]) -> Calendar:
        """Overlay several calendars into one effective non-working mask (#906).

        A day is **non-working** in the composed calendar iff **any** source
        calendar marks it non-working — the union of every source's non-working
        time. Two independent axes carry that union:

        - **Weekly pattern**: ``working_days`` is the bitwise-AND of every
          source mask, so a weekday counts as working only when *every* source
          treats it as working (e.g. a Mon-Fri project calendar AND-ed with a
          Mon-Thu part-time calendar yields Mon-Thu).
        - **Exception ranges**: the composed ``exceptions`` is the concatenation
          of every source's ranges. ``is_working_day`` already merges overlapping
          intervals lazily (``_exception_intervals``), so overlapping holidays
          across calendars collapse correctly and the O(log E) lookup is
          preserved — no interval structure is needed here (issue #906 Q3).

        ``hours_per_day``/``timezone`` are reserved-but-inert (they do not affect
        whole-day CPM), so the first source's values are carried for parity and
        the rest are ignored rather than reconciled.

        This is the OSS composition seam enterprise extends by contributing
        additional sources (e.g. per-resource PTO) to ``calendars`` — it takes a
        plain iterable of dataclasses and stays Django-free.

        Args:
            calendars: The source calendars to overlay, in display order. An
                empty iterable yields the Mon-Fri/8h/UTC default.

        Returns:
            A new :class:`Calendar` whose non-working time is the union of every
            source's non-working time.

        Raises:
            InvalidScheduleInput: If ``calendars`` is not iterable or holds anything
                other than :class:`Calendar` instances.
        """
        from trueppm_scheduler.engine.errors import InvalidScheduleInput

        try:
            cals = list(calendars)
        except TypeError as err:
            raise InvalidScheduleInput(
                f"calendars must be an iterable of Calendar (got {type(calendars).__name__})."
            ) from err
        for c in cals:
            if not isinstance(c, Calendar):
                raise InvalidScheduleInput(
                    f"calendars must contain only Calendar instances (got {type(c).__name__})."
                )
        if not cals:
            return cls()
        working_days = cals[0].working_days
        for c in cals[1:]:
            working_days &= c.working_days
        exceptions: list[DateRange] = []
        for c in cals:
            exceptions.extend(c.exceptions)
        return cls(
            working_days=working_days,
            exceptions=exceptions,
            hours_per_day=cals[0].hours_per_day,
            timezone=cals[0].timezone,
        )


# weakref_slot: schedule() keeps a weak reference to the Project for derive_value's
# milestone replay cache (#4524); slots=True would otherwise drop __weakref__.
@pickle_as_field_dict
@dataclass(slots=True, weakref_slot=True, kw_only=True)
class Project:
    """Top-level container for a scheduled project.

    Attributes:
        id: Project identifier.
        name: Display name.
        start_date: Date the schedule is anchored to when there is no
            ``status_date``.
        tasks: The tasks to schedule.
        dependencies: Precedence links between ``tasks``.
        calendar: The project-wide working calendar.
        velocity_samples: The team's historical throughput series (completed
            story points per closed sprint), bootstrap-sampled by scrum tasks in
            Monte Carlo as one team capacity shared by every SCRUM task with
            story points (ADR-1412). A zero-point sprint is an observation and is
            sampled like any other. Without this and ``sprint_length_days`` a
            SCRUM task falls back to its three-point estimate or deterministic
            duration, and :attr:`MonteCarloResult.velocity_fallback_reasons` says
            why when a history was given (#5013).
        sprint_length_days: Sprint cadence in *working* days of ``calendar``.
            Required for velocity forecasting; defaults to ``None`` (no
            velocity forecast). Must be a positive integer when set.
        status_date: Data date: the "as-of" anchor for progress-aware
            forecasting. Completed work is held fixed and remaining or
            not-started work is scheduled no earlier than this date. ``None``
            means no status anchor (schedule from ``start_date``). Callers must
            resolve a null status date to today *before* calling; the engine is
            pure and never reads the wall clock.
        calendars: Optional registry of calendar id to :class:`Calendar` that
            tasks opt into via ``Task.calendar_id``. ``None`` or empty means
            everything schedules on ``calendar``. When non-empty, a
            ``calendar_id`` with no entry is refused with
            :class:`InvalidScheduleInput`, never silently scheduled on
            ``calendar``. Lag on an edge is consumed on the successor's calendar.
        children_map: Optional WBS structure: summary task id to the ids of its
            direct children (ADR-0599, #4171). ``None`` (the default) or empty
            means every task is a leaf. When set, ``tasks`` must be the
            *un-expanded* graph: every key names a summary task in ``tasks`` and
            dependencies may name summaries. :func:`~trueppm_scheduler.schedule`
            and :func:`~trueppm_scheduler.monte_carlo` apply it through
            :func:`~trueppm_scheduler.expand_summary_dependencies` before their
            passes, so their results carry leaf tasks only; derive a summary's
            row with :func:`~trueppm_scheduler.roll_up_summary`. A key naming no
            task in ``tasks`` (a project that was already expanded) is refused
            with :class:`InvalidScheduleInput`. ``schedule()``, ``monte_carlo()``,
            ``to_graph()`` and ``CostModel.validate()`` apply the map;
            ``derive_value()`` raises on it; ``perturb_task_duration()``
            refuses a summary id and otherwise keeps the map.

    Note:
        Concurrency: :func:`~trueppm_scheduler.schedule` and
        :func:`~trueppm_scheduler.monte_carlo` do not mutate the ``Project``
        they are given and keep no module-level mutable state, so concurrent
        calls are safe. A shared ``Calendar`` is not synchronized; see
        :class:`Calendar`.
    """

    id: str
    name: str
    start_date: date
    tasks: list[Task] = field(default_factory=list)
    dependencies: list[Dependency] = field(default_factory=list)
    calendar: Calendar = field(default_factory=Calendar)
    velocity_samples: list[float] | None = None
    sprint_length_days: int | None = None
    status_date: date | None = None
    calendars: dict[str, Calendar] | None = None
    children_map: dict[str, list[str]] | None = None

    def __repr__(self) -> str:
        """Summarize the project: counts and the first few ids, never every task.

        The dataclass default repr is O(tasks): 26 KB at 50 tasks, megabytes at 50k,
        which is what a stray ``print(project)`` or REPL echo would emit. This one is
        a single bounded line. It is a display form, not a constructor expression:
        ``eval(repr(project))`` does not rebuild the project. Use :meth:`to_dict` for
        the full-fidelity form, which :meth:`from_dict` reads back.
        """
        return (
            f"Project(id={_short_repr(self.id, _REPR_ID_LIMIT)}, "
            f"name={_short_repr(self.name, _REPR_ID_LIMIT)}, "
            f"start_date={_date_repr(self.start_date)}, "
            f"tasks={_summary_repr(self.tasks)}, "
            f"dependencies={_summary_repr(self.dependencies)})"
        )

    def to_dict(self) -> dict[str, Any]:
        """Serialize the whole project graph to a JSON-safe dict.

        Recursively serializes tasks, dependencies, and the calendar(s); dates
        become ISO-8601 strings and the optional per-task calendar registry is
        emitted as ``null`` when unused. The inverse of :meth:`from_dict`.

        Every field is checked against what :meth:`from_dict` accepts before it is
        serialized, so the output always loads back; see the serializable-field
        validation note at the bottom of this module for why this runs here rather
        than at construction.

        Raises:
            InvalidScheduleInput: If any field — on the project, its calendar(s),
                tasks or dependencies — holds a value :meth:`from_dict` would refuse,
                e.g. a string ``start_date``, ``tasks=None``, ``calendar=None``, a
                non-dict ``calendars`` or one keyed by a non-string id, or a
                wrong-typed task/dependency field (#4517).
        """
        _validate_project_scalar_fields(self)
        doc: dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "start_date": self.start_date.isoformat(),
            "tasks": [t.to_dict() for t in self.tasks],
            "dependencies": [d.to_dict() for d in self.dependencies],
            "calendar": self.calendar.to_dict(),
            "velocity_samples": (
                list(self.velocity_samples) if self.velocity_samples is not None else None
            ),
            "sprint_length_days": self.sprint_length_days,
            "status_date": self.status_date.isoformat() if self.status_date else None,
            "calendars": (
                {cid: cal.to_dict() for cid, cal in self.calendars.items()}
                if self.calendars
                else None
            ),
        }
        # Emitted only when set, so a flat project's document is unchanged: the
        # retiring Rust engine parses with ``deny_unknown_fields`` and cannot apply
        # summaries, so it keeps accepting every flat document and refuses a WBS one
        # rather than scheduling summaries as leaves (ADR-0599, ADR-1573).
        # ``format_version`` is not emitted for the same reason: a version 1 document is
        # one that does not state a version, so documents, and the seeds and input hashes
        # an embedder derives from them, are the same as before the key existed.
        if self.children_map:
            doc["children_map"] = {sid: list(kids) for sid, kids in self.children_map.items()}
        return doc

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Self:
        """Build a :class:`Project` from a :meth:`to_dict` mapping.

        Args:
            data: A project mapping with ``id``, ``name``, ``start_date`` and
                optional ``tasks``, ``dependencies``, ``calendar``, velocity
                inputs, ``status_date``, per-task ``calendars`` registry, the
                ``children_map`` WBS structure (absent or ``null`` means flat), and
                ``format_version`` (absent means 1, the only version there is).

        Returns:
            The reconstructed :class:`Project`.

        Raises:
            InvalidScheduleInput: If the document is not a mapping, its
                ``format_version`` is not supported, a required field is missing, a
                key is unknown (on the project or on any nested object), any nested
                task/dependency/calendar is malformed (non-finite velocity samples
                included), or ``tasks``, ``dependencies`` or ``velocity_samples`` is
                not a list. The message names the field and where it is: the index
                and id of a task, the index and endpoints of a dependency.
        """
        return _read("Invalid project document", cls._from_document, data)

    @classmethod
    def _from_document(cls, data: Any) -> Self:
        """:meth:`from_dict` without the message prefix; may raise a ``ValueError``."""
        _check_object(data)
        # Before the key check: a newer document's version explains its new keys.
        # The type is checked too, because ``1.0 == 1`` and ``True == 1`` in Python.
        version = data.get("format_version", PROJECT_FORMAT_VERSION)
        if type(version) is not int or version != PROJECT_FORMAT_VERSION:
            raise ValueError(
                f"unsupported format_version {_short_repr(version)}; "
                f"this release reads version {PROJECT_FORMAT_VERSION}."
            )
        _check_keys(data, Project, extra=frozenset({"format_version"}))
        velocity_samples = data.get("velocity_samples")
        _check_velocity_samples(velocity_samples)
        sprint_length_days = data.get("sprint_length_days")
        _check_sprint_length(sprint_length_days)
        calendars = _read_calendars(data.get("calendars"))
        # WBS structure (#4171). Shape only here; empty child lists, cycles and
        # the summary-link rules are schedule()'s to refuse, as for a cycle in
        # ``dependencies``.
        children_map = data.get("children_map")
        shape_error = _children_map_shape_error(children_map)
        if shape_error is not None:
            raise ValueError(shape_error)
        d = dict(data)
        _require_str(d, "id", "project")
        _require_str(d, "name", "project")
        return cls(
            id=d["id"],
            name=d["name"],
            start_date=_parse_date(d["start_date"], "start_date"),
            tasks=_read_each(d, "tasks", Task._from_document, _task_label),
            dependencies=_read_each(
                d, "dependencies", Dependency._from_document, _dependency_label
            ),
            calendar=_read("calendar", Calendar._from_document, d.get("calendar", {})),
            velocity_samples=velocity_samples,
            sprint_length_days=sprint_length_days,
            status_date=(
                _parse_date(d["status_date"], "status_date")
                if d.get("status_date") is not None
                else None
            ),
            calendars=calendars,
            children_map=(
                {sid: list(kids) for sid, kids in children_map.items()}
                if children_map is not None
                else None
            ),
        )

    def to_json(self, **kwargs: Any) -> str:
        """Serialize the project to a JSON string.

        Args:
            **kwargs: Forwarded to :func:`json.dumps` (e.g. ``indent``).

        Returns:
            The project's :meth:`to_dict` form encoded as JSON.

        Raises:
            InvalidScheduleInput: If the project holds a field :meth:`from_json`
                would refuse to load back (see :meth:`to_dict`).
        """
        return json.dumps(self.to_dict(), **kwargs)

    @classmethod
    def from_json(cls, s: str) -> Self:
        """Build a :class:`Project` from a JSON string produced by :meth:`to_json`.

        Non-standard JSON literals (``NaN``/``Infinity``/``-Infinity``) are
        rejected so a hostile document cannot smuggle a non-finite value into the
        engine.

        Args:
            s: A JSON document describing a project.

        Returns:
            The reconstructed :class:`Project`.

        Raises:
            InvalidScheduleInput: If the JSON is malformed, nested too deeply, or
                describes an invalid project (see :meth:`from_dict`).
        """
        # json.loads accepts the non-standard literals NaN/Infinity/-Infinity by
        # default; reject them so a hostile document can't smuggle a non-finite
        # duration (→ OverflowError) or percent_complete (→ invalid JSON on the
        # way back out) into the engine.
        from trueppm_scheduler.engine.errors import InvalidScheduleInput

        try:
            data = json.loads(
                s,
                parse_constant=_reject_nonfinite,
                object_pairs_hook=_reject_duplicate_keys,
            )
        except (ValueError, TypeError) as err:  # JSONDecodeError is a ValueError
            raise InvalidScheduleInput(f"Invalid project JSON: {_error_text(err)}") from err
        except RecursionError as err:
            # Deeply nested JSON (e.g. ``"[" * 20000``) overflows the parser's C
            # recursion limit; RecursionError is neither ValueError nor TypeError,
            # so without this a ~20 KB untrusted payload escaped the contract as a
            # raw RecursionError / DoS (#1207).
            raise InvalidScheduleInput("Project JSON is nested too deeply to parse.") from err
        return cls.from_dict(data)


# --- Serialization helpers ---


def _reject_nonfinite(token: str) -> Any:
    """parse_constant hook: reject NaN / Infinity / -Infinity in a project document."""
    raise ValueError(
        f"Non-finite JSON literal {_short_repr(token)} is not allowed in a project document."
    )


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """object_pairs_hook: reject a JSON object with a repeated key (#1862).

    ``json.loads`` silently keeps the *last* value for a duplicate key, so a
    document carrying (say) ``"duration"`` twice would schedule with the second
    value with no diagnostic. The Rust/WASM engine's serde deserializer rejects
    the identical document with a ``duplicate field`` error, so the lenient Python
    side is a silent cross-engine divergence: the same JSON schedules in one engine
    and fails to parse in the other. Reject a repeated key here so both engines
    agree that a duplicate key is malformed input, not a merge.
    """
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(
                f"Duplicate JSON key {_short_repr(key)} is not allowed in a project document."
            )
        result[key] = value
    return result


def _serialize(obj: Any) -> Any:
    """Recursively convert dataclass-asdict output to JSON-safe types."""
    if isinstance(obj, dict):
        return {k: _serialize(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_serialize(v) for v in obj]
    if isinstance(obj, (date, datetime)):
        return obj.isoformat()
    if isinstance(obj, timedelta):
        return obj.total_seconds()
    if isinstance(obj, enum.Enum):
        return obj.value
    return obj


# Strict ISO-8601 *extended calendar* date: exactly YYYY-MM-DD with ASCII digits.
# [0-9] (not \d) so Unicode digits can't sneak past into date.fromisoformat.
_STRICT_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _parse_date(val: Any, field_name: str) -> date:
    """Parse a date string, accepting strict ``YYYY-MM-DD`` only.

    Python 3.11+ ``date.fromisoformat`` is lenient — it also accepts compact
    (``"20260401"``), week-date (``"2026-W15-1"``), and ordinal (``"2026-092"``)
    forms. The Rust/WASM engine's strict ``YYYY-MM-DD`` parser accepts
    ``%Y-%m-%d`` only, so a lenient form would schedule in Python but fail to
    parse in Rust — a silent cross-engine divergence (#1861). The
    deserialization surface therefore pins the single canonical format that
    ``to_dict``/``to_json`` emit and both engines parse.

    Args:
        val: The raw value from a deserialized document.
        field_name: The document field being parsed, named in the error.

    Returns:
        The parsed :class:`datetime.date`.

    Raises:
        ValueError: If ``val`` is not a string in strict ``YYYY-MM-DD`` form or
            is not a real calendar date. Callers wrap this in the public
            ``InvalidScheduleInput`` like the rest of the deserialization
            surface.
    """
    if not isinstance(val, str) or not _STRICT_DATE_RE.fullmatch(val):
        raise ValueError(
            f"{field_name} must be an ISO-8601 date string in YYYY-MM-DD format, got "
            f"{_short_repr(val)}."
        )
    # The regex pins the shape; fromisoformat still validates the calendar
    # (month in 1..12, day in range for the month). Its own text names no field.
    try:
        return date.fromisoformat(val)
    except ValueError as err:
        raise ValueError(
            f"{field_name} is not a real calendar date, got {_short_repr(val)}."
        ) from err


def _parse_timedelta(val: Any, field_name: str) -> timedelta:
    """Parse the ``field_name`` timedelta from seconds (int/float) or a timedelta.

    Rejects non-finite values: ``timedelta(seconds=inf)`` raises a bare
    ``OverflowError`` that callers don't expect, so normalise it to a
    ``ValueError`` here (covers the ``from_dict`` path, which does not go
    through ``json.loads``).
    """
    if isinstance(val, timedelta):
        return val
    _require_number(val, field_name)
    seconds = float(val)
    if not math.isfinite(seconds):
        raise ValueError(
            f"{field_name} must be a finite number of seconds, got {_short_repr(val)}."
        )
    try:
        td = timedelta(seconds=seconds)
    except OverflowError as err:  # finite but beyond timedelta's range (e.g. 1e300)
        raise ValueError(f"{field_name} is out of range, got {_short_repr(val)}.") from err
    # Quantization guard (#1862). ``timedelta`` has microsecond resolution, so a
    # raw seconds value with a sub-microsecond fraction — e.g. 86400.0000001 s
    # (1 day + 100 ns) — is silently *rounded* to the nearest microsecond here
    # (→ exactly 1 day) and then passes the downstream whole-day check. The Rust
    # engine instead validates the *raw* f64 (``seconds % 86400.0 == 0``) and
    # rejects the same value, so the sub-µs fraction was a silent cross-engine
    # divergence. Detect the quantization by round-tripping: any timedelta that
    # ``to_dict`` ever emits is an exact microsecond multiple, so ``total_seconds()``
    # reproduces the input exactly; a value that does not round-trip carried
    # sub-µs precision that would be lost. Rejecting it here — before the timedelta
    # erases the evidence — is what item #1818 (which caught only the ≥0.5 µs,
    # representable half) could not, and it does not regress #1818: whole-day
    # multiples within the duration/lag caps are exactly representable in f64 and
    # round-trip cleanly, so a legitimate whole-day duration is never over-rejected.
    if td.total_seconds() != seconds:
        raise ValueError(
            f"{field_name} {_short_repr(seconds)}s carries sub-microsecond precision that would be "
            "silently quantized; the Rust engine rejects it, so it is rejected here too."
        )
    return td


# --- Serializable-field validation (#4517) ---
#
# One set of field-type rules for the two ways a project reaches the engine: a
# document through ``from_dict``/``from_json``, and a directly constructed object
# through ``schedule()``/``monte_carlo()``/``derive_value()``. Before this, the
# direct-object validators only guarded fields the CPM pass *reads*, so a project
# with ``Calendar(hours_per_day="x")`` or ``Task(early_start="x")`` scheduled fine,
# but its own ``to_json()`` output was refused by ``from_json()``; and ``to_dict()``
# leaked a bare ``AttributeError``/``TypeError`` on a field it could not serialize.
#
# The rules run at the two serialization-relevant boundaries, ``to_dict`` and the
# engine's ``_validate_project``, and deliberately NOT in ``__post_init__``. Every
# model here is a mutable dataclass, so a construction-time check could not see a
# field assigned afterwards (the engine's own validators exist precisely because
# callers build and then mutate), and it would change construction behavior for
# every PyPI consumer, including code that builds a partial object and fills it in
# before scheduling. Checking where the value is consumed keeps construction lenient
# and makes the accepted set identical across the entry points: an object
# ``schedule()`` accepts serializes, and ``from_dict`` accepts what it serializes to.


def _invalid(msg: str) -> NoReturn:
    """Raise the public :class:`InvalidScheduleInput` (function-local import, no cycle)."""
    from trueppm_scheduler.engine.errors import InvalidScheduleInput

    raise InvalidScheduleInput(msg)


def _is_finite_real(value: Any) -> bool:
    """``True`` for an ``int``/``float`` (not ``bool``) that converts to a finite float.

    ``math.isfinite`` raises a bare ``OverflowError`` on an ``int`` beyond float
    range, so the conversion is guarded rather than assumed.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _check_plain_date_field(value: Any, label: str, *, optional: bool = True) -> None:
    """``value`` must be a ``date`` that is not a ``datetime`` (or ``None`` if optional).

    A ``datetime`` serializes as ``YYYY-MM-DDTHH:MM:SS``, which the strict
    ``_parse_date`` refuses on the way back in.
    """
    if value is None and optional:
        return
    if not isinstance(value, date) or isinstance(value, datetime):
        expected = "a date or None" if optional else "a date"
        _invalid(f"{label} must be {expected} (got {type(value).__name__}: {_short_repr(value)}).")


def _check_timedelta_field(value: Any, label: str, *, optional: bool) -> None:
    """``value`` must be a ``timedelta`` whose seconds form round-trips exactly.

    ``to_dict`` emits ``total_seconds()``; a float that does not rebuild the same
    timedelta is refused by ``_parse_timedelta``'s quantization guard on load.
    """
    if value is None and optional:
        return
    if not isinstance(value, timedelta):
        _invalid(f"{label} must be a timedelta (got {type(value).__name__}: {_short_repr(value)}).")
    try:
        exact = timedelta(seconds=value.total_seconds()) == value
    except OverflowError:
        exact = False
    if not exact:
        _invalid(f"{label} {_short_repr(value)} cannot be represented exactly in seconds.")


def _check_str_field(value: Any, label: str, *, optional: bool = False) -> None:
    if value is None and optional:
        return
    if not isinstance(value, str):
        _invalid(f"{label} must be a string (got {type(value).__name__}: {_short_repr(value)}).")


def _validate_calendar_fields(cal: Calendar, label: str) -> None:
    """Refuse a calendar field ``Calendar.from_dict`` would refuse.

    ``working_days`` is held to the parse-time ``[0, 127]`` range here as well; the
    engine's own guard only rejected a non-int and an empty low-7-bit mask, so ``200``
    or ``-1`` scheduled as a direct object and failed ``from_dict`` (#4435).
    """
    wd = cal.working_days
    if isinstance(wd, bool) or not isinstance(wd, int) or not 0 <= wd < 0b1000_0000:
        _invalid(
            f"{label} working_days must be an integer bitmask in [0, 127] (got {_short_repr(wd)})."
        )
    if not _is_finite_real(cal.hours_per_day):
        _invalid(
            f"{label} hours_per_day must be a finite number (got {_short_repr(cal.hours_per_day)})."
        )
    _check_str_field(cal.timezone, f"{label} timezone")
    for exc in cal.exceptions:
        if not isinstance(exc, DateRange):
            _invalid(
                f"{label} exceptions must contain only DateRange instances "
                f"(got {type(exc).__name__}: {_short_repr(exc)})."
            )
        for bound in ("start", "end"):
            _check_plain_date_field(
                getattr(exc, bound), f"{label} exception {bound}", optional=False
            )
        # DateRange.__post_init__ enforces this, but a frozen-dataclass bypass
        # (``object.__setattr__``) does not; DateRange.from_dict would refuse it.
        if exc.end < exc.start:
            _invalid(f"{label} exception end ({exc.end}) must be >= start ({exc.start}).")


def _timedelta_field_fast(t: Task, name: str, value: Any, *, optional: bool) -> None:
    """Validate one task timedelta field, formatting its label only when it fails.

    An exact ``timedelta`` with no microseconds is a whole number of seconds, which a
    float holds exactly (``timedelta.max`` is ~8.64e13 s, far below 2**53), so it always
    round-trips and the full check is skipped. Anything else — ``None`` on a required
    field, a subclass, a fractional-second value — takes :func:`_check_timedelta_field`
    unchanged.
    """
    if type(value) is timedelta and not value.microseconds:
        return
    if value is None and optional:
        return
    _check_timedelta_field(value, f"Task {_short_repr(t.id)} {name}", optional=optional)


# Derived from the dataclass's own annotations rather than enumerated by hand: a
# hand-written list is a guard narrower than the class it names, and a date field
# appended to ``Task`` later would otherwise ship with no type check at all.
# ``from __future__ import annotations`` keeps ``Field.type`` as the source string.
def _admits_date(hint: object) -> bool:
    """True when a resolved annotation is ``date`` or a union containing ``date``."""
    return hint is date or date in get_args(hint)


# Derived from the resolved annotations (``get_type_hints`` evaluates the stringified
# ``from __future__`` annotations), so ``None | date`` and ``Optional[date]`` count
# the same as ``date | None``; matching the annotation source string would silently
# drop a re-spelled field. Declaration order is preserved.
def _date_field_names(cls: type) -> tuple[str, ...]:
    """Names of ``cls``'s dataclass fields whose resolved annotation admits a ``date``."""
    hints = get_type_hints(cls)
    return tuple(f.name for f in fields(cls) if _admits_date(hints[f.name]))


_TASK_DATE_FIELDS = _date_field_names(Task)


_TASK_BOOL_FIELDS = (
    "is_critical",
    "milestone_at_day_end",
    "zero_remaining",
    "live_link_at_day_end",
    "milestone_link_at_day_end",
)


def _validate_task_fields(t: Task) -> None:
    """Refuse a task field ``Task.from_dict`` would refuse, computed fields included.

    The engine overwrites the computed dates/floats on its own copy, so it never
    *read* a garbage input value there; but ``to_dict`` serializes it verbatim and
    the result would not load back.

    This runs once per task on every ``schedule()``, so a valid field must cost no
    string formatting: each field takes an exact-type fast path (``type(x) is ...``,
    never ``isinstance``, so a ``bool`` in an int slot or a ``datetime`` in a date slot
    is not waved through) and only a field that misses it reaches the full check, with
    its label built there. Fields are visited in the same order as the full checks, so
    the first error reported for a multi-error task is unchanged.
    """
    _check_str_field(t.id, "Task id")
    tid = t.id
    if type(t.name) is not str:
        _check_str_field(t.name, f"Task {_short_repr(tid)} name")
    _timedelta_field_fast(t, "duration", t.duration, optional=False)
    _timedelta_field_fast(t, "total_float", t.total_float, optional=False)
    _timedelta_field_fast(t, "free_float", t.free_float, optional=False)
    _timedelta_field_fast(t, "optimistic_duration", t.optimistic_duration, optional=True)
    _timedelta_field_fast(t, "most_likely_duration", t.most_likely_duration, optional=True)
    _timedelta_field_fast(t, "pessimistic_duration", t.pessimistic_duration, optional=True)
    for name in _TASK_DATE_FIELDS:
        value = getattr(t, name)
        if value is not None and type(value) is not date:
            _check_plain_date_field(value, f"Task {_short_repr(tid)} {name}")
    for name in _TASK_BOOL_FIELDS:
        if type(getattr(t, name)) is not bool:
            _invalid(
                f"Task {_short_repr(tid)} {name} must be a bool (got "
                f"{_short_repr(getattr(t, name))})."
            )
    if t.summary_at_day_end is not None and type(t.summary_at_day_end) is not bool:
        _invalid(
            f"Task {_short_repr(tid)} summary_at_day_end must be a bool or None (got "
            f"{_short_repr(t.summary_at_day_end)})."
        )
    pct = t.percent_complete
    # None is refused as well: Task.from_dict refuses an explicit null (Rust's
    # ``percent_complete: f64``), so accepting it here broke the round-trip (#4881).
    if not _is_finite_real(pct) or not 0 <= pct <= 100:
        _invalid(
            f"Task {_short_repr(tid)} percent_complete must be a number in [0, 100] (got "
            f"{_short_repr(pct)})."
        )
    if t.story_points is not None and not _is_finite_real(t.story_points):
        _invalid(
            f"Task {_short_repr(tid)} story_points must be a finite number (got "
            f"{_short_repr(t.story_points)})."
        )
    # A plain "scrum" string serializes to the same JSON as DeliveryMode.SCRUM but is
    # not equal to it, so the object schedules as waterfall and its round-trip as
    # scrum — refuse rather than let the two forms of one project disagree.
    if t.delivery_mode is not None and not isinstance(t.delivery_mode, DeliveryMode):
        _invalid(
            f"Task {_short_repr(tid)} delivery_mode must be a DeliveryMode or None (got "
            f"{_short_repr(t.delivery_mode)})."
        )
    if t.calendar_id is not None and type(t.calendar_id) is not str:
        _check_str_field(t.calendar_id, f"Task {_short_repr(tid)} calendar_id", optional=True)


def _validate_dependency_fields(d: Dependency) -> None:
    """Refuse a dependency field ``Dependency.from_dict`` would refuse."""
    _check_str_field(d.predecessor_id, "Dependency predecessor_id")
    _check_str_field(d.successor_id, "Dependency successor_id")
    if not isinstance(d.dep_type, DependencyType):
        allowed = ", ".join(t.value for t in DependencyType)
        _invalid(f"Invalid dependency type {_short_repr(d.dep_type)}; must be one of: {allowed}.")
    # Exact-type fast path (see ``_timedelta_field_fast``): label only built on a miss.
    if type(d.lag) is timedelta and not d.lag.microseconds:
        return
    _check_timedelta_field(
        d.lag,
        f"Dependency {_short_repr(d.predecessor_id)} → {_short_repr(d.successor_id)} lag",
        optional=False,
    )


def _validate_project_scalar_fields(p: Project) -> None:
    """Refuse a top-level project field ``Project.from_dict`` would refuse.

    Containers are checked for shape only; their elements are validated by the
    caller (``Project.to_dict`` delegates to each element's ``to_dict``).
    """
    _check_str_field(p.id, "Project id")
    _check_str_field(p.name, "Project name")
    _check_plain_date_field(p.start_date, "Project start_date", optional=False)
    _check_plain_date_field(p.status_date, "Project status_date")
    if not isinstance(p.tasks, list) or any(not isinstance(t, Task) for t in p.tasks):
        _invalid(f"Project tasks must be a list of Task (got {type(p.tasks).__name__}).")
    if not isinstance(p.dependencies, list) or any(
        not isinstance(d, Dependency) for d in p.dependencies
    ):
        _invalid(
            f"Project dependencies must be a list of Dependency "
            f"(got {type(p.dependencies).__name__})."
        )
    if not isinstance(p.calendar, Calendar):
        _invalid(f"Project calendar must be a Calendar (got {type(p.calendar).__name__}).")
    # JSON object keys are strings: an int key serializes as "1" and loads back as a
    # key a ``calendar_id="1"`` task now matches, scheduling it on a different
    # calendar than the object did; a tuple key makes ``json.dumps`` raise.
    if p.calendars is not None and (
        not isinstance(p.calendars, dict)
        or any(
            not isinstance(k, str) or not isinstance(v, Calendar) for k, v in p.calendars.items()
        )
    ):
        _invalid(
            f"Project calendars must be a dict of str calendar id to Calendar "
            f"(got {_short_repr(p.calendars)})."
        )
    vs = p.velocity_samples
    if vs is not None:
        if not isinstance(vs, (list, tuple)):
            _invalid(f"velocity_samples must be a list of numbers (got {_short_repr(vs)}).")
        for s in vs:
            if s is not None and not _is_finite_real(s):
                _invalid(
                    f"velocity_samples must contain only finite numbers (got {_short_repr(s)})."
                )
    sld = p.sprint_length_days
    if sld is not None and (isinstance(sld, bool) or not isinstance(sld, int)):
        _invalid(f"sprint_length_days must be an integer (got {_short_repr(sld)}).")
    if isinstance(sld, int) and not isinstance(sld, bool) and sld <= 0:
        _invalid(f"sprint_length_days must be a positive integer (got {_short_repr(sld)}).")
    shape_error = _children_map_shape_error(p.children_map)
    if shape_error is not None:
        _invalid(shape_error)


def _children_map_shape_error(value: Any) -> str | None:
    """Describe why ``value`` is not a ``Project.children_map``, or ``None`` if it is.

    ``None`` or a dict of string summary id to a list of string child ids. Shape
    only: the same check on the object and JSON paths, so a map one accepts the
    other loads back (#4517). Semantics (empty lists, cycles, unknown ids) belong to
    ``schedule()``, which applies the map through ``expand_summary_dependencies``.
    """
    if value is None:
        return None
    if not isinstance(value, dict):
        return (
            f"children_map must be a dict of summary id -> child ids or None "
            f"(got {type(value).__name__})."
        )
    for sid, kids in value.items():
        if not isinstance(sid, str):
            return f"children_map contains a non-string summary id {_short_repr(sid)}."
        if not isinstance(kids, list):
            return (
                f"children_map[{_short_repr(sid)}] must be a list of child ids "
                f"(got {type(kids).__name__})."
            )
        for kid in kids:
            if not isinstance(kid, str):
                return (
                    f"children_map[{_short_repr(sid)}] contains a non-string child id "
                    f"{_short_repr(kid)}."
                )
    return None


def _validate_project_fields(p: Project) -> None:
    """Refuse any project whose ``to_dict`` output ``from_dict`` would not load back.

    Field types and parse-time ranges only, not scheduling semantics: an empty task
    list or a cycle serializes and loads fine, and is ``schedule()``'s to refuse.

    Raises:
        InvalidScheduleInput: On the first field that would not round-trip.
    """
    _validate_project_scalar_fields(p)
    _validate_calendar_fields(p.calendar, "Calendar")
    for cid, cal in (p.calendars or {}).items():
        _validate_calendar_fields(cal, f"Calendar {_short_repr(cid)}")
    for t in p.tasks:
        _validate_task_fields(t)
    for d in p.dependencies:
        _validate_dependency_fields(d)
