"""Baseline capture and the two exits from a changeset (ADR-1477, #3150).

There is **one** capture. Commit (ADR-0845, ``commit_moment.py``), the manual
"save a baseline" create, and taking v(n+1) all snapshot the plan through
:func:`snapshot_tasks`, so the three can never disagree about what a baseline
holds (the SPAN start, the CPM finish and the edge of its day, the ADR-0845
calendar snapshot).

:func:`decide` is the only way a committed plan's active baseline moves.
``BaselineActivateView`` refuses on an ACTIVE project with
``use_baseline_decision`` — otherwise the old path would re-baseline with no
reasons and no trail row, which the threat model ranks as its top risk.
"""

from __future__ import annotations

import copy
import logging
import uuid
from dataclasses import dataclass, field
from typing import Any

from django.db import transaction
from django.db.models import DateField
from django.db.models.functions import Coalesce
from django.utils import timezone

from trueppm_api.apps.scheduling.finish_reading import (
    summaries_at_day_start,
    values_finish_at_day_start,
)

from .models import (
    Baseline,
    BaselineDecision,
    BaselineDecisionKind,
    BaselineTask,
    ChangesetEntry,
    ProgramDecision,
    Project,
    Task,
)

logger = logging.getLogger(__name__)


class DecisionRefused(Exception):
    """A decision the server will not take. ``status`` and ``body`` are the response."""

    def __init__(self, status: int, body: dict[str, Any]) -> None:
        super().__init__(body.get("code", "refused"))
        self.status = status
        self.body = body


def calendar_snapshot(project: Project) -> dict[str, object]:
    """The working-calendar fields that affect date arithmetic (ADR-0845).

    Snapshotted by value, never by reference. Calendars are editable, so storing
    an id would let a later edit reshape a baseline that is supposed to be the
    fixed side of every variance subtraction.
    """
    calendar = project.calendar
    if calendar is None:
        return {}
    return {
        "calendar_id_at_capture": calendar.id,
        "calendar_working_days": calendar.working_days,
        "calendar_hours_per_day": calendar.hours_per_day,
    }


def live_task_rows(project_id: Any) -> list[dict[str, Any]]:
    """The live tasks as a capture freezes them.

    Each row carries ``finish_at_day_start``: which edge of that day its finish sits
    on (#4197), so drift is compared in working time rather than by the shown day. A
    summary's is its leaves' (#5442), which its own columns do not say.
    """
    # The SPAN start (ADR-0752 scheduled_start), not early_start: since ADR-0132
    # early_start on an in-progress task is the remaining-work window, so a
    # mid-progress capture would snapshot an already-narrowed start (#2623).
    rows: list[dict[str, Any]] = [
        dict(r)
        for r in Task.objects.filter(project_id=project_id, is_deleted=False)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .values(
            "id",
            "name",
            "early_start",
            "early_finish",
            "duration",
            "actual_start",
            "actual_finish",
            "story_points",
            "_span_start",
            # FINISH_READING_FIELDS: what values_finish_at_day_start reads (#4197).
            "is_milestone",
            "milestone_at_day_end",
            "wbs_path",
        )
    ]
    for r in rows:
        r["finish_at_day_start"] = values_finish_at_day_start(r)
    summaries = summaries_at_day_start(
        (r["id"], r["early_finish"], r["finish_at_day_start"], r["wbs_path"]) for r in rows
    )
    for r in rows:
        if r["id"] in summaries:
            r["finish_at_day_start"] = True
    return rows


def has_cpm_dates_for(rows: list[dict[str, Any]]) -> bool:
    return bool(rows) and all(t["early_start"] is not None for t in rows)


def snapshot_tasks(
    baseline: Baseline, rows: list[dict[str, Any]], *, kind: str = "baseline"
) -> int:
    """Write the frozen ``BaselineTask`` rows for ``baseline``. Returns the count.

    Also the one place a forecast-calibration capture is taken (ADR-1511): every
    baseline path snapshots through here, so an opted-in project's forecast is
    recorded at every baseline and replan, and never twice. ``kind`` is
    ``"replan"`` for a taken decision's v(n+1), ``"baseline"`` otherwise.
    """
    from .forecast_calibration import record_capture

    BaselineTask.objects.bulk_create(
        [
            BaselineTask(
                baseline=baseline,
                task_id=t["id"],
                task_name=t["name"],
                start=t["_span_start"],
                finish=t["early_finish"],
                finish_at_day_start=t["finish_at_day_start"],
                duration=t["duration"],
                actual_start=t["actual_start"],
                actual_finish=t["actual_finish"],
                story_points=t["story_points"],
            )
            for t in rows
        ]
    )
    record_capture(baseline, rows, kind=kind)
    return len(rows)


def capture(
    project: Project,
    user: Any,
    name: str,
    *,
    active: bool = True,
    source: str = "decision",
    webhook_extra: dict[str, Any] | None = None,
    **fields: Any,
) -> tuple[Baseline, int]:
    """Capture a baseline of the plan as it stands. Caller holds the transaction.

    The one capture (ADR-1477 Implementation Notes §4): a taken decision and the
    REST create both go through it, so both freeze the same rows and the same
    calendar, and both announce the capture the same way.

    ``active=True`` stands down any incumbent active baseline first: ``Baseline``
    has a partial unique constraint on (project) WHERE is_active. ``webhook_extra``
    adds fields to the ``baseline.captured`` payload (Take v2 passes its reason).
    Deactivated,
    never deleted — baseline history is kept forever. A non-active capture is a
    named comparison snapshot, never a re-baseline.
    """
    rows = live_task_rows(project.pk)
    if active:
        Baseline.objects.filter(project_id=project.pk, is_active=True).update(is_active=False)
    baseline = Baseline.objects.create(
        project=project,
        name=name,
        created_by=user if user is not None and getattr(user, "is_authenticated", False) else None,
        is_active=active,
        has_cpm_dates=has_cpm_dates_for(rows),
        **calendar_snapshot(project),
        **fields,
    )
    count = snapshot_tasks(baseline, rows, kind="replan" if source == "decision" else "baseline")
    _announce_capture(baseline, count, source, webhook_extra)
    return baseline, count


def _announce_capture(
    baseline: Baseline,
    task_count: int,
    source: str,
    webhook_extra: dict[str, Any] | None = None,
) -> None:
    """``baseline_created`` to the board and the ``baseline.captured`` webhook, after commit.

    Other clients refetch their baselines on the board event; integrators hear
    a v(n+1) the same way they hear any other capture (ADR-0206). The payload is
    built now, inside the transaction, and captured by value.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    from .views import _baseline_webhook_payload, _dispatch_webhooks

    project_id = str(baseline.project_id)
    baseline_id = str(baseline.pk)
    payload = _baseline_webhook_payload(baseline, task_count=task_count, source=source)
    # Take v2 only (#5121): the reason is the changeset's, so a v1 capture and a
    # manual capture keep the unchanged payload.
    payload.update(webhook_extra or {})
    transaction.on_commit(
        lambda: broadcast_board_event(project_id, "baseline_created", {"id": baseline_id})
    )
    transaction.on_commit(lambda: _dispatch_webhooks(project_id, "baseline.captured", payload))


def baseline_version(project_id: Any) -> int:
    """The active baseline's number: v1 is the commit's, each taken decision is the next."""
    return (
        BaselineDecision.objects.filter(
            project_id=project_id, kind=BaselineDecisionKind.TAKEN
        ).count()
        + 1
    )


def _variance_working_days(project_id: Any, baseline_id: Any) -> int | None:
    """Project finish variance against a baseline in working days, or None.

    The server's own variance read (never recomputed here). Called from the
    ``baseline.kept`` on-commit callback, after the decision has committed, so a
    failure here (a database error included) cannot undo the decision: it only
    sends the event with ``variance_wd`` null.
    """
    if baseline_id is None:
        return None
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    from .baseline_variance import baseline_variance

    try:
        baseline = Baseline.objects.filter(pk=baseline_id).first()
        if baseline is None:
            return None
        calendar = project_sched_calendars([project_id])[str(project_id)]
        summary = baseline_variance(baseline, calendar, min_days=1).summary
        delta: int | None = summary["project_finish"]["delta_working_days"]
        return delta
    except Exception:
        logger.warning("baseline.kept: variance read failed for %s", project_id, exc_info=True)
        return None


def _announce_kept(row: BaselineDecision, project: Project, open_count: int) -> None:
    """``baseline.kept`` after commit: the Keep v1 exit (#5121).

    Ids, counts and the user's own note. ``decision_id`` is the
    ``BaselineDecision`` row, the same id Take v2's ``baseline.captured`` carries
    as ``decision_id``; ``baseline_id`` and ``from_baseline_id`` both name the
    baseline that stays active. ``variance_wd`` is the project finish shift the
    decision lets stand, in working days (null before CPM has run, or when the
    read fails). It is read in the callback, after commit, never in ``decide``'s
    transaction.
    """
    from_baseline_id = str(row.from_baseline_id) if row.from_baseline_id else None
    payload = {
        "project": str(project.pk),
        "decision_id": str(row.pk),
        "baseline_id": from_baseline_id,
        "from_baseline_id": from_baseline_id,
        "baseline_version": baseline_version(project.pk),
        "note": row.note or None,
        "open_entries": open_count,
        "actor": str(row.actor_id) if row.actor_id else None,
    }
    pid = str(project.pk)
    transaction.on_commit(lambda: _send_kept(pid, payload, from_baseline_id))


def _send_kept(project_id: str, payload: dict[str, Any], from_baseline_id: str | None) -> None:
    """The ``baseline.kept`` callback: add ``variance_wd``, then enqueue the deliveries."""
    from .views import _dispatch_webhooks

    sent = {**payload, "variance_wd": _variance_working_days(project_id, from_baseline_id)}
    _dispatch_webhooks(project_id, "baseline.kept", sent)


# ── The changeset read ───────────────────────────────────────────────────────


def open_entries(project_id: Any) -> Any:
    """Open entries, unreasoned first (D11), then oldest first."""
    from django.db.models import BooleanField, Case, Value, When

    return (
        ChangesetEntry.objects.filter(project_id=project_id, resolved_by__isnull=True)
        .select_related("author", "reason_by")
        .annotate(
            _reasoned=Case(
                When(reason__isnull=True, then=Value(False)),
                default=Value(True),
                output_field=BooleanField(),
            )
        )
        .order_by("_reasoned", "opened_at", "id")
    )


def baseline_finish(baseline: Baseline | None) -> Any:
    if baseline is None:
        return None
    from django.db.models import Max

    return BaselineTask.objects.filter(baseline=baseline).aggregate(f=Max("finish"))["f"]


@dataclass
class Preview:
    finish_from: Any
    finish_to: Any
    delta_days: int | None
    milestones_moved: list[dict[str, Any]] = field(default_factory=list)
    tasks_with_new_dates: dict[str, int] = field(default_factory=dict)
    commitment_moves: bool = False
    commitment_date_from: Any = None
    commitment_date_to: Any = None
    measured_against: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "finish_from": self.finish_from.isoformat() if self.finish_from else None,
            "finish_to": self.finish_to.isoformat() if self.finish_to else None,
            "delta_days": self.delta_days,
            "milestones_moved": self.milestones_moved,
            "tasks_with_new_dates": self.tasks_with_new_dates,
            "commitment_moves": self.commitment_moves,
            "commitment_date_from": (
                self.commitment_date_from.isoformat() if self.commitment_date_from else None
            ),
            "commitment_date_to": (
                self.commitment_date_to.isoformat() if self.commitment_date_to else None
            ),
            "measured_against": self.measured_against,
        }


def _measured_against(
    project: Project, *, commitment_date: Any, rows: list[dict[str, Any]]
) -> dict[str, Any]:
    """The commitment health reads now, and the one it would read after a ``taken``.

    Separate from the stated ``Project.commitment_date`` the tick writes, because
    the active baseline's finish comes first in the commitment order (ADR-1464 §1):
    taking v(n+1) changes what health is measured against whether or not the tick is
    on, and a preview that only said "commitment unchanged" would hide that. Both
    sides are ``forecast_commitment_facts``'s own answer; only its inputs differ.
    """
    from .metric_provenance import forecast_commitment_facts

    def answer(of: Project, **kwargs: Any) -> tuple[Any, Any]:
        facts = forecast_commitment_facts(
            of, p80=None, p80_at_day_start=None, calendar_for=None, **kwargs
        )
        return facts["commitment_date"], facts["commitment_source"]

    before = answer(project)
    finishes = [r["early_finish"] for r in rows if r["early_finish"] is not None]
    # An undated baseline supplies no commitment (#4242), so the next source applies.
    after_baseline = (max(finishes), None) if has_cpm_dates_for(rows) and finishes else None
    # A copy, so the hypothetical date never sits on the instance a caller may save.
    moved = copy.copy(project)
    moved.commitment_date = commitment_date
    after = answer(moved, baseline_commitment=after_baseline)
    return {
        "date_from": before[0],
        "source_from": before[1],
        "date_to": after[0],
        "source_to": after[1],
    }


def preview(project: Project, active: Baseline | None, *, commitment_moved: bool) -> Preview:
    """What taking v(n+1) would do, read against the active baseline.

    Reads persisted CPM output only — it never recomputes dates (ADR-0599; the
    API never reimplements engine math). ``delta_days`` is the plain shown-day
    difference of the two finishes, in calendar days.
    """
    from trueppm_api.apps.scheduling.services import ENGINE_TASK_ORDER

    from . import amend

    finish_from = baseline_finish(active)
    finish_to = amend.current_finish(project.pk)
    delta = (finish_to - finish_from).days if finish_from and finish_to else None
    snap = (
        {
            str(r["task_id"]): (r["start"], r["finish"])
            for r in BaselineTask.objects.filter(baseline=active).values(
                "task_id", "start", "finish"
            )
        }
        if active is not None
        else {}
    )
    # Total order: ``milestones_moved`` is a stamped list (#5329).
    live = list(
        Task.objects.filter(project_id=project.pk, is_deleted=False)
        .order_by(*ENGINE_TASK_ORDER)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .values("id", "name", "is_milestone", "_span_start", "early_start", "early_finish")
    )
    changed = 0
    milestones: list[dict[str, Any]] = []
    for t in live:
        before = snap.get(str(t["id"]))
        now = (t["_span_start"], t["early_finish"])
        if before is None or before != now:
            changed += 1
            if t["is_milestone"] and before is not None and before[1] != now[1]:
                milestones.append(
                    {
                        "id": str(t["id"]),
                        "name": t["name"],
                        "from": before[1].isoformat() if before[1] else None,
                        "to": now[1].isoformat() if now[1] else None,
                    }
                )
    return Preview(
        finish_from=finish_from,
        finish_to=finish_to,
        delta_days=delta,
        milestones_moved=milestones,
        tasks_with_new_dates={"count": changed, "of": len(live)},
        commitment_moves=commitment_moved,
        commitment_date_from=project.commitment_date,
        # What the tick would write, whether or not it is on, so the label can name it.
        commitment_date_to=finish_to,
        measured_against=_measured_against(
            project,
            commitment_date=finish_to if commitment_moved else project.commitment_date,
            rows=[dict(r) for r in live],
        ),
    )


def _linkable_decision(decision_id: Any, *, project: Project, user: Any) -> ProgramDecision:
    """The program decision this baseline decision names, or a refusal.

    One code for every miss (another program, deleted, or the caller is not in the
    program): project membership does not confer program membership, so a distinct
    answer would confirm that an id the caller cannot read exists.
    """
    from trueppm_api.apps.access.models import ProgramMembership

    row = ProgramDecision.objects.filter(pk=decision_id, is_deleted=False).first()
    if (
        row is None
        or row.program_id != project.program_id
        or not ProgramMembership.live().filter(program_id=row.program_id, user=user).exists()
    ):
        raise DecisionRefused(400, {"code": "decision_not_in_program"})
    return row


def _move_commitment(project: Project, new_date: Any, *, user: Any) -> None:
    """Write ``Project.commitment_date`` as the project PATCH does.

    ``save()``, not ``update()``, so the change lands in project history (who and when) and
    advances ``server_version``, and the same ``project_updated`` board event so an
    open health badge refetches. The caller holds the row lock. The floor is the
    decision endpoint's own (Admin and above, a person, not archived), which is the
    PATCH's floor for this field.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    project.commitment_date = new_date
    project._history_user = user  # type: ignore[attr-defined]
    project._change_reason = "commitment moved with a new baseline"  # type: ignore[attr-defined]
    project.save(update_fields=["commitment_date"])
    project_id = str(project.pk)
    transaction.on_commit(
        lambda: broadcast_board_event(project_id, "project_updated", {"id": project_id})
    )


# ── The two exits ────────────────────────────────────────────────────────────


@dataclass
class DecisionInput:
    kind: str
    expected_open_count: int | None = None
    reason_code: str | None = None
    reason: str = ""
    note: str = ""
    commitment_moved: bool = False
    decision_id: Any = None


def decide(
    project: Project, *, user: Any, data: DecisionInput, dry_run: bool = False
) -> BaselineDecision | Preview:
    """Take v(n+1) or keep v(n), in one transaction (ADR-1477 §5).

    Refusals, in order: the open set changed since the sheet loaded
    (``changeset_changed``); for ``taken`` only, any unreasoned open entry
    (``changeset_unreasoned``, naming the entries — the server owns the gate, not
    just the disabled button); a commitment move when the plan has no computed finish to
    move it to (``commitment_not_available``); a linked decision the caller cannot
    link (``decision_not_in_program``).

    ``commitment_moved`` writes ``Project.commitment_date`` to the finish the new
    baseline freezes, in this transaction. It is off unless asked for: re-baselining
    re-agrees the plan, and moving the promised date is a separate decision.

    ``kept`` is never refused for unreasoned entries: living with variance is not
    a claim about why. Its entries stay open; it closes their groups so a later
    act opens a new entry and re-promotes Review (Q3.1).
    """
    with transaction.atomic():
        locked = Project.objects.select_for_update().get(pk=project.pk)
        entries = list(open_entries(locked.pk).select_for_update(of=("self",)))
        active = Baseline.objects.filter(
            project_id=locked.pk, is_active=True, is_deleted=False
        ).first()
        if dry_run:
            # The sheet shows the net effect even while Take v2 is blocked, so the
            # preview is never refused for unreasoned entries.
            return preview(locked, active, commitment_moved=data.commitment_moved)

        if data.expected_open_count is not None and data.expected_open_count != len(entries):
            raise DecisionRefused(409, {"code": "changeset_changed", "open_count": len(entries)})
        from . import amend

        finish_now = amend.current_finish(locked.pk)
        # Only a taken baseline has a finish to commit to; the request serializer
        # refuses the flag on ``kept`` with a field error first.
        if data.commitment_moved and (
            data.kind != BaselineDecisionKind.TAKEN or finish_now is None
        ):
            raise DecisionRefused(400, {"code": "commitment_not_available"})

        program_decision = None
        if data.decision_id is not None:
            program_decision = _linkable_decision(data.decision_id, project=locked, user=user)

        if data.kind == BaselineDecisionKind.TAKEN:
            unreasoned = [str(e.pk) for e in entries if e.reason is None]
            if unreasoned:
                raise DecisionRefused(409, {"code": "changeset_unreasoned", "entries": unreasoned})

        now = timezone.now()
        entry_ids = [str(e.pk) for e in entries]
        to_baseline = None
        # Allocated up front so the capture's webhook can name the decision (the
        # changeset's resolution) it belongs to.
        decision_pk = uuid.uuid4()
        if data.kind == BaselineDecisionKind.TAKEN:
            taken_before = BaselineDecision.objects.filter(
                project_id=locked.pk, kind=BaselineDecisionKind.TAKEN
            ).count()
            # v1 is the commit's; each taken decision is the next number.
            to_baseline, _count = capture(
                locked,
                user,
                f"Baseline v{taken_before + 2}",
                source="decision",
                webhook_extra={
                    "reason_code": data.reason_code or "",
                    "reason": data.reason,
                    "commitment_moved": data.commitment_moved,
                    # changeset_id and decision_id are the same BaselineDecision
                    # pk: the decision is the changeset's resolution, and
                    # baseline.kept names it decision_id. from_baseline_id is the
                    # baseline this capture replaces (``id`` is the new one).
                    "changeset_id": str(decision_pk),
                    "decision_id": str(decision_pk),
                    "from_baseline_id": str(active.pk) if active is not None else None,
                },
            )

        row = BaselineDecision.objects.create(
            id=decision_pk,
            project=locked,
            kind=data.kind,
            from_baseline=active,
            to_baseline=to_baseline,
            reason_code=(data.reason_code or "") if data.kind == BaselineDecisionKind.TAKEN else "",
            reason=data.reason if data.kind == BaselineDecisionKind.TAKEN else "",
            note=data.note if data.kind == BaselineDecisionKind.KEPT else "",
            commitment_moved=data.commitment_moved,
            decision=program_decision,
            entry_ids=entry_ids,
            finish_at_decision=finish_now,
            actor=user if getattr(user, "is_authenticated", False) else None,
        )
        if data.commitment_moved:
            _move_commitment(locked, finish_now, user=user)
        if data.kind == BaselineDecisionKind.TAKEN:
            ChangesetEntry.objects.filter(pk__in=entry_ids).update(resolved_by=row)
        ChangesetEntry.objects.filter(pk__in=entry_ids, closed_at__isnull=True).update(
            closed_at=now
        )
        if data.kind == BaselineDecisionKind.KEPT:
            _announce_kept(row, locked, len(entries))
        amend.broadcast_changeset(locked.pk)
        return row
