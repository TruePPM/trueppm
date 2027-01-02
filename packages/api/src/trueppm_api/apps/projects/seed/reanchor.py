"""Re-anchor a bundled sample's dates to today (ADR-1175, #3481).

ADR-0114 authors every seed date as an offset from an ``anchor`` resolved at
**import day**, so a freshly loaded demo is always current. It then ages, and
nothing moves it: seven weeks after loading, the Atlas sample renders an "Active"
sprint that completed six weeks ago, nine overdue tasks per project, and a
burndown ending six weeks before today — while the banner still promises "60 days
of history … render out of the box".

This module is the fix. :func:`shift_sample_dates` moves every dated row the
loader wrote forward by the drift, then asks the scheduler to recompute what it
deliberately did not move.

Three properties make it safe to expose as a one-click action:

**The shift quantum is a whole week.** Not ``today - anchor``, but that rounded to
the nearest multiple of seven. The seed resolver snaps plan dates forward onto
working days (``reldates.WorkingCalendar``), so a sprint that starts on a Monday
starts on a Monday because the fixture *means* it to. Offsetting by an arbitrary
47 days would restart that sprint on a Wednesday and drop task bars onto
Saturdays — a differently broken demo. A whole-week offset preserves every
weekday alignment the importer established, exactly.

**It is idempotent.** ``sample_anchor_date`` advances by the same whole-week
offset that was applied, so a second call computes a residual of at most three
days, rounds it to zero weeks, and writes nothing. The caller needs no guard.

**It cannot reach real work.** ``_replace_existing`` refuses any program holding a
non-sample project (#2476), so a sample program holds only sample projects —
and :func:`shift_sample_dates` re-checks that invariant itself rather than
trusting the view that called it.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from django.core.cache import cache
from django.db import transaction
from django.db.models import F, QuerySet
from django.db.models.functions import Least
from django.utils import timezone

from trueppm_api.apps.projects.models import Program, Project
from trueppm_api.apps.timetracking.models import (
    TimeEntry,
    TimesheetStatus,
    TimesheetSubmission,
)
from trueppm_api.apps.timetracking.review import week_digest

# The shift quantum. Plan dates are snapped onto working days by the seed
# resolver, so only a whole-week offset preserves the weekday each date was
# deliberately placed on.
_WEEK = 7


class NotASampleProgram(ValueError):
    """The program holds no sample projects, so its dates are real work."""


class NoAnchorRecorded(ValueError):
    """The program is a sample but predates #3481 and carries no anchor date."""


class ProgramNoLongerExists(Exception):
    """The program was deleted after the caller read it and before it was locked."""


@dataclass(frozen=True)
class DateShift:
    """One model's contribution to a sample date shift.

    ``scope`` narrows the model to rows belonging to one sample program. It is a
    callable rather than a dict of filter kwargs because several of these reach
    the program through a subquery rather than a join path.

    ``not_after_now`` names the members of ``fields`` that stop at the present. The
    whole-week rounding can carry a recent timestamp up to three days past today
    (``whole_week_delta``), and a table read newest-first by that column would keep
    answering with the shifted row, hiding every row written after the shift until the
    clock caught up. Non-null columns only: ``LEAST`` ignores NULL, so an unset value
    would come back as now.
    """

    label: str
    fields: tuple[str, ...]
    scope: Callable[[Program], QuerySet[Any]]
    not_after_now: tuple[str, ...] = ()

    def assignments(self, offset: dt.timedelta, now: dt.datetime) -> dict[str, Any]:
        """The ``update()`` values that move every field by ``offset``."""
        return {
            field: Least(F(field) + offset, now)
            if field in self.not_after_now
            else F(field) + offset
            for field in self.fields
        }


def _tasks(program: Program) -> QuerySet[Any]:
    from trueppm_api.apps.projects.models import Task

    return Task.objects.filter(project__program=program)


# ---------------------------------------------------------------------------
# Tier 1 — offset by the delta (ADR-1175)
# ---------------------------------------------------------------------------
#
# The authored plan and the synthesized history ADR-0114 backdated to support it.
# Ordering is cosmetic; every entry is applied in one transaction.


def _shift_specs() -> tuple[DateShift, ...]:
    """Build the spec table.

    Deferred into a function so importing this module does not import a dozen
    model modules at Django-setup time.
    """
    from trueppm_api.apps.projects.models import (
        AcceptanceCriterion,
        BacklogItem,
        Baseline,
        BaselineTask,
        CommentAcknowledgement,
        CommentReaction,
        Dependency,
        Label,
        Risk,
        RiskComment,
        Sprint,
        SprintRetro,
        SprintScopeChange,
        Task,
        TaskAttachment,
        TaskComment,
        TaskLabel,
        TaskNote,
        TaskRecurrenceRule,
        TaskRelation,
    )
    from trueppm_api.apps.scheduling.models import MonteCarloRun, ProjectForecastSnapshot

    return (
        DateShift(
            "projects.Project",
            # NOT archived_at (a lifecycle fact, not plan), NOT deleted_at (it
            # participates in partial unique indexes), NOT recalculated_at (nulled
            # separately — the recalc is redone, not moved).
            (
                "start_date",
                "status_date",
                "commitment_date",
                "status_date_floor_armed_at",
                "draft_started_at",
            ),
            lambda p: Project.objects.filter(program=p),
        ),
        DateShift(
            "projects.Task",
            # CPM output (early_*, late_*, scheduled_start) is deliberately absent —
            # see _CPM_OUTPUT_RECOMPUTED below.
            (
                "planned_start",
                "actual_start",
                "actual_finish",
                "deadline",
                "blocked_since",
                "status_changed_at",
                "recurrence_occurrence_date",
                "seeded_at",
                "edited_at",
                # CPM writes this one but also reads it back: on a closed
                # milestone it is the engine's ``live_link_on`` input (#5089), so
                # it must move with the recorded day it was derived from, or the
                # recalc clamps a stale midnight instead of the milestone's own.
                "milestone_link_on",
            ),
            _tasks,
        ),
        DateShift(
            "projects.Sprint",
            (
                "start_date",
                "finish_date",
                "milestone_bound_at",
                "activated_at",
                "closed_at",
                "created_at",
                "updated_at",
            ),
            lambda p: Sprint.objects.filter(project__program=p),
        ),
        DateShift(
            "projects.Baseline",
            ("created_at",),
            lambda p: Baseline.objects.filter(project__program=p),
        ),
        DateShift(
            # A baseline is a frozen PLAN, and baseline-vs-actual variance is a
            # RELATIVE quantity. Moving both sides by one delta preserves every
            # variance exactly. Leaving baselines pinned while the plan moves would
            # manufacture a fabricated multi-week slip on every task — the very
            # "demo shows an overdue program" defect this exists to remove.
            "projects.BaselineTask",
            ("start", "finish", "actual_start", "actual_finish"),
            lambda p: BaselineTask.objects.filter(baseline__project__program=p),
        ),
        DateShift(
            "projects.AcceptanceCriterion",
            ("met_at",),
            lambda p: AcceptanceCriterion.objects.filter(task__project__program=p),
        ),
        DateShift(
            # Program-scoped, not project-scoped (there is no per-project backlog).
            "projects.BacklogItem",
            ("pulled_at", "created_at", "updated_at"),
            lambda p: BacklogItem.objects.filter(program=p),
        ),
        DateShift(
            "projects.Risk",
            ("mitigation_due_date", "created_at", "updated_at"),
            lambda p: Risk.objects.filter(project__program=p),
        ),
        DateShift(
            "projects.RiskComment",
            ("created_at",),
            lambda p: RiskComment.objects.filter(risk__project__program=p),
        ),
        DateShift(
            # Reached from the predecessor side; a cross-project edge inside one
            # sample program is covered either way, and an edge reaching OUT of the
            # program cannot exist (a sample program holds only sample projects).
            # deleted_at excluded — a tombstone is not plan.
            "projects.Dependency",
            ("accepted_at",),
            lambda p: Dependency.objects.filter(predecessor__project__program=p),
        ),
        DateShift(
            "projects.TaskComment",
            ("created_at", "edited_at"),
            lambda p: TaskComment.objects.filter(task__project__program=p),
        ),
        DateShift(
            "projects.TaskNote",
            ("created_at", "edited_at"),
            lambda p: TaskNote.objects.filter(task__project__program=p),
        ),
        DateShift(
            "projects.TaskLabel",
            ("created_at",),
            lambda p: TaskLabel.objects.filter(task__project__program=p),
        ),
        DateShift(
            "projects.TaskAttachment",
            ("created_at",),
            lambda p: TaskAttachment.objects.filter(task__project__program=p),
        ),
        DateShift(
            "projects.TaskRelation",
            ("created_at",),
            lambda p: TaskRelation.objects.filter(source__project__program=p),
        ),
        DateShift(
            "projects.CommentReaction",
            ("created_at",),
            lambda p: CommentReaction.objects.filter(comment__task__project__program=p),
        ),
        DateShift(
            "projects.CommentAcknowledgement",
            ("created_at",),
            lambda p: CommentAcknowledgement.objects.filter(comment__task__project__program=p),
        ),
        DateShift(
            "projects.SprintRetro",
            ("created_at", "updated_at"),
            lambda p: SprintRetro.objects.filter(sprint__project__program=p),
        ),
        DateShift(
            "projects.SprintScopeChange",
            # base_start is the planned_start a pending slip was proposed against: it
            # must move with Task.planned_start or accepting would read it as stale.
            ("added_at", "decided_at", "proposed_start", "proposed_finish", "base_start"),
            lambda p: SprintScopeChange.objects.filter(sprint__project__program=p),
        ),
        DateShift(
            "projects.Label",
            ("created_at", "updated_at"),
            lambda p: Label.objects.filter(project__program=p),
        ),
        DateShift(
            # No FK of its own — reached through the tasks that use it.
            "projects.TaskRecurrenceRule",
            ("end_date", "generated_through"),
            lambda p: TaskRecurrenceRule.objects.filter(
                pk__in=Task.objects.filter(project__program=p)
                .exclude(recurrence_rule=None)
                .values("recurrence_rule")
            ),
        ),
        DateShift(
            # Writes no TimeEntryChange: the demo's calendar moves, nobody's time does.
            "timetracking.TimeEntry",
            ("entry_date", "created_at"),
            lambda p: TimeEntry.objects.filter(task__project__program=p),
        ),
        DateShift(
            # Synthesized by seed/forecast_backfill.py, apart from the newest, which is
            # a real run over the loaded plan. Offsetting the capture timestamp and the
            # percentile dates by one delta preserves the trend's SHAPE exactly, which is
            # what the forecast chart renders and what the banner promises. A stored
            # distribution has dates inside its JSON and is dropped instead
            # (`_drop_stored_distributions`).
            "scheduling.MonteCarloRun",
            ("taken_at", "status_date", "cpm_finish", "p50", "p80", "p95"),
            lambda p: MonteCarloRun.objects.filter(project__program=p),
            not_after_now=("taken_at",),
        ),
        DateShift(
            "scheduling.ProjectForecastSnapshot",
            ("captured_at", "cpm_finish", "mc_p50_finish", "mc_p80_finish", "mc_p95_finish"),
            lambda p: ProjectForecastSnapshot.objects.filter(project__program=p),
            not_after_now=("captured_at",),
        ),
        DateShift(
            "projects.Program",
            ("target_date",),
            lambda p: Program.objects.filter(pk=p.pk),
        ),
    )


def _history_specs() -> tuple[DateShift, ...]:
    """``history_date`` on the simple-history rows the replayer backdated.

    ADR-0114's whole contribution was **backdated** synthesized history. Leaving
    ``history_date`` pinned while the plan moves would place a task's "went
    IN_PROGRESS" event weeks before its own planned start — the activity timeline
    would contradict the schedule it describes.

    These rows are synthesized demo content, labeled as such per ADR-0114 §5.
    Offsetting them falsifies no record of a real act.
    """
    from trueppm_api.apps.projects.models import Program as _Program
    from trueppm_api.apps.projects.models import Project as _Project
    from trueppm_api.apps.projects.models import Sprint, Task

    return (
        DateShift(
            "projects.HistoricalTask",
            ("history_date",),
            lambda p: Task.history.filter(project__program=p),
        ),
        DateShift(
            "projects.HistoricalProject",
            ("history_date",),
            lambda p: _Project.history.filter(program=p),
        ),
        DateShift(
            "projects.HistoricalSprint",
            ("history_date",),
            lambda p: Sprint.history.filter(project__program=p),
        ),
        DateShift(
            "projects.HistoricalProgram",
            ("history_date",),
            lambda p: _Program.history.filter(id=p.pk),
        ),
    )


def _drop_stored_distributions(project_ids: list[str]) -> None:
    """Forget the simulated curve behind every shifted run, and the cached latest run.

    The curve, histogram and per-target dates live inside ``distribution``, where an
    offset cannot reach them, so a kept one would draw the old dates under the new
    percentiles. With none stored, the recalculation that follows queues a fresh run
    (``scheduling.owed_forecast``) against the moved plan.
    """
    from trueppm_api.apps.scheduling.models import MonteCarloRun
    from trueppm_api.apps.scheduling.views import mc_latest_cache_key

    MonteCarloRun.objects.filter(project_id__in=project_ids, distribution__isnull=False).update(
        distribution=None
    )
    keys = [mc_latest_cache_key(pk) for pk in project_ids]
    # on-commit-ok: drops cache entries, dispatches nothing
    transaction.on_commit(lambda: cache.delete_many(keys))


# ---------------------------------------------------------------------------
# Tier 2 — recomputed, never offset
# ---------------------------------------------------------------------------

#: CPM engine output on ``Task``. Derived, not authored — which is why
#: ``_HISTORY_EXCLUDED_TASK`` already excludes every one of them, and why
#: ADR-1152 clears rather than migrates them. ``early_start``/``early_finish``
#: are the REMAINING-work window (ADR-0752), not the planned span, and
#: utilization reads them: offsetting these would silently change computed load
#: and forecast. The shift moves the INPUTS and re-runs the engine.
_CPM_OUTPUT_RECOMPUTED: frozenset[str] = frozenset(
    {
        "early_start",
        "early_finish",
        "late_start",
        "late_finish",
        "scheduled_start",
    }
)


# ---------------------------------------------------------------------------
# Tier 3 — deliberately untouched
# ---------------------------------------------------------------------------

_CPM_OUTPUT_REASON = "CPM output — recomputed (Tier 2)."
_TOMBSTONE_REASON = "Soft-delete tombstone."

#: Dated columns the loader writes that this shift does **not** move, each with
#: the reason. Every entry here is a decision, not an oversight — the test suite
#: asserts that every dated field on every loader-written model appears in
#: exactly one of the three tiers, so a new column cannot be added silently.
_DELIBERATELY_UNSHIFTED: dict[str, str] = {
    "projects.Project.archived_at": "Lifecycle fact, not plan.",
    "projects.Project.deleted_at": (
        "Soft-delete tombstone. Participates in the partial unique index "
        "unique_task_wbs_path_per_project_live (migration 0148) and its siblings; "
        "rewriting it risks a constraint violation for no demo benefit."
    ),
    "projects.Project.recalculated_at": (
        "Nulled rather than moved — the CPM pass is re-run, not relocated."
    ),
    "projects.Project.schedule_failed_at": (
        "Failure bookkeeping, not a plan date: the re-anchor's own recalculation clears "
        "it on success, and a failure it hides would read the stale dates as current."
    ),
    "projects.Task.deleted_at": "Soft-delete tombstone; see Project.deleted_at.",
    "projects.Task.early_start": _CPM_OUTPUT_REASON,
    "projects.Task.early_finish": _CPM_OUTPUT_REASON,
    "projects.Task.late_start": _CPM_OUTPUT_REASON,
    "projects.Task.late_finish": _CPM_OUTPUT_REASON,
    "projects.Task.scheduled_start": _CPM_OUTPUT_REASON,
    "projects.Dependency.deleted_at": _TOMBSTONE_REASON,
    "projects.TaskComment.deleted_at": _TOMBSTONE_REASON,
    "projects.TaskNote.deleted_at": _TOMBSTONE_REASON,
    "projects.TaskAttachment.deleted_at": _TOMBSTONE_REASON,
    "projects.TaskRelation.deleted_at": _TOMBSTONE_REASON,
    "projects.TaskRecurrenceRule.deleted_at": _TOMBSTONE_REASON,
    "projects.RetroActionItem.deleted_at": _TOMBSTONE_REASON,
    "timetracking.TimeEntry.deleted_at": _TOMBSTONE_REASON,
    "timetracking.TimeEntry.edited_at": (
        "When a person edited the entry on this server. It matches the entry's history "
        "(TimeEntryChange), which is never rewritten."
    ),
    "projects.Program.closed_at": "Lifecycle fact, not plan.",
    "projects.Program.deleted_at": _TOMBSTONE_REASON,
    "projects.Project.created_at": (
        "auto_now_add bookkeeping: when the row was made here, not a date in the plan."
    ),
    "projects.Project.methodology_set_at": (
        "When a person set the setting on this server (ADR-1721), not a date in the plan."
    ),
    "projects.Project.health_reported_at": (
        "When a person filed or confirmed the health report on this server (ADR-1464), "
        "not a date in the plan. The loader leaves it null."
    ),
    "projects.Program.methodology_set_at": (
        "When a person set the setting on this server (ADR-1721), not a date in the plan."
    ),
    "projects.Program.created_at": (
        "When the program row was minted. Moving it would claim the demo was "
        "loaded on a day it was not, and nothing renders it."
    ),
    "projects.Program.updated_at": "auto_now bookkeeping, not plan.",
    "projects.Program.sample_anchor_date": (
        "Advanced by the shift itself, not offset with the rest — it IS the "
        "bookkeeping that makes the shift idempotent."
    ),
    "projects.CalendarException.exc_start": (
        "A Calendar is shared: Project.calendar is nullable and unset projects "
        "inherit the workspace calendar, so the exceptions reachable from a sample "
        "project are frequently the WORKSPACE's holidays. Shifting them would move "
        "real projects' non-working days. A demo's holidays drifting is cosmetic; "
        "corrupting the shared calendar is not."
    ),
    "projects.CalendarException.exc_end": "See exc_start.",
    "timetracking.TimesheetSubmission.week_start": (
        "TimesheetSubmission has no project or program FK — only `user`. It cannot "
        "be scoped to one sample program, and shifting by user would reach a real "
        "person's real submissions if a persona account is ever taken over. Only "
        "entries_digest is re-stamped (_restampable_submissions)."
    ),
    "timetracking.TimesheetSubmission.submitted_at": "See week_start.",
    "timetracking.TimesheetSubmission.first_submitted_at": "See week_start.",
    "timetracking.TimesheetSubmission.external_as_of": (
        "Set only for a person who has time read from Jira, which no sample has."
    ),
    "timetracking.TimesheetSubmission.external_change_notified_at": "See external_as_of.",
    "timetracking.TimesheetSubmission.reviewed_at": (
        "Set only by a real reviewer's approve or return; see week_start."
    ),
    "projects.CeremonyTemplate.created_at": "auto_now_add bookkeeping; not rendered as plan.",
    "projects.CeremonyTemplate.updated_at": "auto_now bookkeeping.",
    "agents.AgentAction.occurred_at": (
        "HASH-CHAINED audit evidence (ADR-0112 RC1/RC2). Every row carries "
        "prev_hash/record_hash and the chain is INSTANCE-wide, not program-scoped, so "
        "a sample's rows are interleaved with real agent actions. Rewriting "
        "occurred_at would either invalidate every downstream record_hash or require "
        "re-chaining rows this program does not own. A demo's agent-action timestamps "
        "drifting is cosmetic; corrupting the audit chain is not. The seeded rows are "
        "already marked as sample data in their hashed fields "
        "(actor_token_prefix='sample', '[Sample data]' summary prefix, ADR-0114 §5), "
        "so they cannot be mistaken for production evidence either way."
    ),
    "agents.AgentActionChainHead.updated_at": (
        "Singleton chain head for the whole instance — not program-scoped and not the "
        "loader's to move. See AgentAction.occurred_at."
    ),
    "projects.RetroActionItem.created_at": (
        "Reached only through SprintRetro, whose own timestamps move; the action "
        "item's creation stamp is not rendered on any dated surface."
    ),
}


@dataclass(frozen=True)
class ShiftReport:
    """What one call to :func:`shift_sample_dates` actually did.

    ``rows_shifted`` counts **rows** touched, not date columns: every column of a
    model moves in one statement, and a row with an unset date is still a row the
    sweep rewrote. Reporting columns would mean either a second pass to count
    non-NULLs or a number inflated by every NULL — and the figure exists to tell
    an evaluator the scope of what just happened, which rows answer honestly.

    ``actor_id`` is the user who pressed the button (``None`` for a non-request
    caller such as a management command). It is also stamped onto the
    ``HistoricalProgram`` row the anchor advance writes, so who re-anchored a
    program-wide date rewrite is queryable after the fact, not only visible in
    the return value.
    """

    shifted: bool
    days: int
    anchor_date: dt.date
    rows_shifted: int
    projects: int
    actor_id: int | None = None


def whole_week_delta(anchor: dt.date, today: dt.date) -> int:
    """Drift between ``anchor`` and ``today``, rounded to whole weeks.

    Rounds to the NEAREST multiple of seven, so the residual is at most three
    days and a sample is never shifted past today by more than that. Negative
    drift (an anchor in the future — only reachable from a hand-edited fixture)
    returns 0: shifting a demo backwards is never what anyone asked for.
    """
    raw = (today - anchor).days
    if raw <= 0:
        return 0
    return round(raw / _WEEK) * _WEEK


def _restampable_submissions(program: Program) -> list[TimesheetSubmission]:
    """Submitted weeks whose digest the shift invalidates and may redo (ADR-1495).

    The shift moves ``entry_date`` but not ``week_start``, so each submitted week
    ends up holding other entries and approve would answer 409 for good. A row
    qualifies only when its person logged time on this program, its week holds no
    entry from outside the program, and its digest matches the entries right now.
    The last two keep a re-stamp from covering for an edit made after submit, or
    from touching a week of real work. Rows are locked, as approve locks them.
    """
    mine = TimeEntry.objects.filter(task__project__program=program)
    candidates = TimesheetSubmission.objects.select_for_update().filter(
        user_id__in=mine.values("user_id"), status=TimesheetStatus.SUBMITTED
    )
    keep = []
    for submission in candidates:
        monday = submission.week_start
        foreign = TimeEntry.objects.filter(
            user_id=submission.user_id,
            is_deleted=False,
            # engine-boundary-ok: calendar bookkeeping, not schedule math
            entry_date__range=(monday, monday + dt.timedelta(days=6)),
        ).exclude(task__project__program=program)
        if not foreign.exists() and submission.entries_digest == week_digest(
            submission.user_id, monday
        ):
            keep.append(submission)
    return keep


def shift_sample_dates(program: Program, *, actor: Any = None) -> ShiftReport:
    """Move every dated row of a sample program forward to today (ADR-1175).

    ``actor`` is the user performing the re-anchor. A program-wide, owner-only date
    rewrite needs an audit trail, so it is recorded two ways: as ``history_user`` on
    the ``HistoricalProgram`` row written when the anchor advances (the existing
    audit surface for program writes), and as ``ShiftReport.actor_id``.

    Raises:
        NotASampleProgram: the program holds no ``is_sample`` project. Checked
            HERE and not only at the view — a view can gate what its service does
            not, and any non-view caller would reopen the hole.
        NoAnchorRecorded: the program is a sample loaded before #3481 and carries
            no anchor, so no drift is computable. The caller reloads instead.
        ProgramNoLongerExists: a concurrent delete (teardown, sample reload or
            program delete) committed after the caller's read.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import enqueue_recalculate

    if not Project.objects.filter(program=program, is_sample=True, is_deleted=False).exists():
        # A delete committing after the caller's read leaves no sample project to
        # find either; that is a gone program, not a real one (#5260).
        if not Program.objects.filter(pk=program.pk, is_deleted=False).exists():
            raise ProgramNoLongerExists("This program no longer exists.")
        raise NotASampleProgram("This program is not sample data.")
    if program.sample_anchor_date is None:
        raise NoAnchorRecorded(
            "This demo was loaded before date shifting was available, so its "
            "original dates are not recorded. Remove and reload it to get "
            "current dates."
        )

    actor_id: int | None = getattr(actor, "pk", None)
    project_ids: list[str] = []
    rows = 0
    days = 0

    with transaction.atomic():
        # Re-read the anchor under a row lock: two owners pressing the button at
        # once must not both compute the same delta and apply it twice. The caller's
        # instance was read without a lock, so the row may be gone (or trashed) by
        # the time this one is granted (#5260).
        locked = Program.objects.select_for_update().filter(pk=program.pk, is_deleted=False).first()
        if locked is None:
            raise ProgramNoLongerExists("This program no longer exists.")
        anchor = locked.sample_anchor_date
        if anchor is None:  # pragma: no cover — re-checked under the lock
            raise NoAnchorRecorded("No anchor recorded.")
        days = whole_week_delta(anchor, timezone.localdate())
        project_ids = [
            str(pk)
            for pk in Project.objects.filter(program=locked, is_deleted=False).values_list(
                "id", flat=True
            )
        ]
        if days == 0:
            # Already current (or within the sub-week residual). Nothing to write,
            # and deliberately NOT an error — a second press is a no-op, which is
            # what makes the action safe to offer without a guard.
            return ShiftReport(
                shifted=False,
                days=0,
                anchor_date=anchor,
                rows_shifted=0,
                projects=len(project_ids),
                actor_id=actor_id,
            )

        offset = dt.timedelta(days=days)
        now = timezone.now()
        # Entries before submissions, the order TimeEntry.save() locks them in, so an
        # edit made at the same moment waits instead of deadlocking.
        list(
            TimeEntry.objects.select_for_update(of=("self",))
            .filter(task__project__program=locked)
            .order_by("pk")
            .values_list("pk", flat=True)
        )
        # Read before the entries move: only a digest that is still true may be redone.
        submissions = _restampable_submissions(locked)
        for spec in (*_shift_specs(), *_history_specs()):
            # ALL of a model's columns move in ONE statement. Updating them one at
            # a time walks the row through states its own CHECK constraints forbid:
            # shifting Sprint.start_date before Sprint.finish_date puts start after
            # finish and trips `sprint_finish_after_start` mid-sweep. A single
            # UPDATE is checked once, against the final row.
            #
            # A NULL column stays NULL (NULL + interval is NULL), so unset dates
            # need no filtering — which is also why the report counts ROWS rather
            # than columns.
            rows += spec.scope(locked).update(**spec.assignments(offset, now))
        _drop_stored_distributions(project_ids)

        for submission in submissions:
            submission.entries_digest = week_digest(submission.user_id, submission.week_start)
            submission.save(update_fields=["entries_digest"])

        # Tier 2: the engine output was left alone on purpose. Null the completion
        # marker so the Schedule view shows its existing "recalculating" badge
        # (#1053) instead of rendering stale CPM columns as though they were fresh.
        Project.objects.filter(program=locked).update(recalculated_at=None)

        locked.sample_anchor_date = anchor + offset
        # simple_history reads `_history_user` off the instance before falling back to
        # the request middleware; set it so the audit row names the actor even when a
        # non-request caller (a management command, a test) drives this service.
        if actor is not None:
            locked._history_user = actor  # type: ignore[attr-defined]
        locked.save(update_fields=["sample_anchor_date"])
        program.sample_anchor_date = locked.sample_anchor_date

        new_anchor = locked.sample_anchor_date

    # Outside the atomic block: enqueue_recalculate opens its own transaction and
    # attempts an immediate dispatch, falling back to the 30 s drain if the broker
    # is down (ADR-1175 Durable Execution §1/§2).
    for project_id in project_ids:
        # SAMPLE_REANCHOR, not MANUAL: this run moves every task by ``days`` and must
        # not tell every assignee their work slipped (#1668).
        enqueue_recalculate(project_id, reason=ScheduleRequestReason.SAMPLE_REANCHOR)

    return ShiftReport(
        shifted=True,
        days=days,
        anchor_date=new_anchor,
        rows_shifted=rows,
        projects=len(project_ids),
        actor_id=actor_id,
    )
