"""Project status updates: post, freeze the snapshot, diff it live, project it for share (#4803).

A status update is the PM's call (RAG plus narrative) beside a snapshot of the plan
the server takes at ``posted_at``. The snapshot is built here and nowhere else, and
every figure in it is read from the figure's existing owner (ADR-1314): the Monte
Carlo forecast through :func:`latest_forecast_result` (the saved record, not the cache, #5196), the
commitment through :func:`forecast_commitment_facts`, finish comparisons through ``finish_reading``.
Nothing in this module samples, schedules or measures time on its own.

Every scalar figure carries the #4760 provenance shape ``{value, as_of, definition}``;
a figure that cannot be computed is ``value: null`` with a ``reason``, never omitted.
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from django.db import transaction
from django.db.models import ExpressionWrapper, F, IntegerField, Max, Q
from django.utils import timezone

from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    ProgramDecision,
    ProgramDecisionStatus,
    Project,
    Risk,
    RiskStatus,
    ShareLink,
    StatusUpdate,
    Task,
    TaskStatus,
)
from trueppm_api.apps.scheduling.services import project_zone
from trueppm_api.apps.workspace.serializers import display_name_for

logger = logging.getLogger(__name__)

#: 2 adds ``phases`` and ``phases_truncated``; 3 adds ``slip_unit``. Stored rows are
#: never back-filled, so a reader tests for the key, not for this number.
SNAPSHOT_SCHEMA_VERSION = 3
#: The unit of the headline and milestone slip in a snapshot (#5626). A row with no
#: ``slip_unit`` was posted when those two figures were calendar days. Phase slip has
#: been working days since phases were first recorded, whatever this says.
SLIP_UNITS = ("working_days", "calendar_days")
#: Milestone rows frozen per update. Bounded so one post cannot write an unbounded
#: document; ``milestones_truncated`` says when the cap bit.
SNAPSHOT_MAX_MILESTONES = 50
#: Phase rows frozen per update; ``phases_truncated`` says when the cap bit.
SNAPSHOT_MAX_PHASES = 50
SNAPSHOT_TOP_RISKS = 3
SNAPSHOT_MAX_DECISIONS = 10

#: Forecast keys the live diff compares, in payload order.
_FORECAST_KEYS = ("p50", "p80", "cpm_finish", "baseline_finish_variance_days")
#: The only metric fields an anonymous share forwards (#5304), see `_public_forecast`.
_PUBLIC_METRIC_FIELDS = ("value", "as_of", "definition", "reason")
_PUBLIC_COUNT_KEYS = ("completed_since_previous", "slipped_since_previous")
#: The only phase fields an anonymous share forwards: no ids, no edge flags, and not the
#: baseline's name, which is free text written for the team.
_PUBLIC_PHASE_FIELDS = (
    "name",
    "cpm_start",
    "cpm_finish",
    "baseline_start",
    "baseline_finish",
    "variance_days",
    "variance_reason",
)
#: Why a phase has no ``variance_days``.
PHASE_VARIANCE_REASONS = ("no_baseline", "not_in_baseline", "no_cpm_finish")
#: Whether the shared update recorded its phases at all.
PHASE_STATES = ("captured", "not_captured")


def _metric(value: Any, as_of: str | None, key: str, reason: str | None = None) -> dict[str, Any]:
    """The #4760 provenance shape for one figure."""
    out: dict[str, Any] = {
        "value": value,
        "as_of": as_of,
        "definition": METRIC_DEFINITIONS[key],
    }
    if value is None:
        out["reason"] = reason
    return out


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def canonical_sha256(snapshot: dict[str, Any]) -> str:
    """SHA-256 of the snapshot's canonical JSON (sorted keys, no whitespace)."""
    body = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(body.encode()).hexdigest()


def record_sha256(
    *,
    project_id: Any,
    seq: int,
    rag: str,
    narrative: str,
    author_id: Any,
    posted_at: datetime,
    computed_health: str,
    snapshot: dict[str, Any],
) -> str:
    """SHA-256 over every field a reader or a share link is served, canonically encoded.

    Stored in ``StatusUpdate.snapshot_sha256``. Covering the snapshot alone would let
    a row rewritten outside the ORM (``UPDATE ... SET narrative = ...``) keep a valid
    digest while the share served the rewritten narrative, so the PM's call, the
    number, the time, the stored health band and the author are inside the digest too.
    ``posted_at`` is normalized to UTC so a session time zone cannot change it.

    ``author_id`` is covered because it is served: the in-app read returns it and a
    share link with assignees on names the author, so swapping it would credit the
    PM's signed call to someone else. ``author`` is ``SET_NULL`` when the account is
    deleted, which is a legitimate change; ``reseal_for_deleted_author`` re-digests
    those rows with ``author_id=None`` as the account goes, so an orphaned row still
    verifies, while a raw ``UPDATE ... SET author_id = NULL`` that skips the re-seal
    is reported like any other rewrite.
    """
    return canonical_sha256(
        {
            "project": str(project_id),
            "seq": seq,
            "rag": rag,
            "narrative": narrative,
            "author": str(author_id) if author_id is not None else None,
            "posted_at": posted_at.astimezone(UTC).isoformat(),
            "computed_health": computed_health,
            "snapshot": snapshot,
        }
    )


def _digest_of(update: StatusUpdate, *, author_id: Any) -> str:
    return record_sha256(
        project_id=update.project_id,
        seq=update.seq,
        rag=update.rag,
        narrative=update.narrative,
        author_id=author_id,
        posted_at=update.posted_at,
        computed_health=update.computed_health,
        snapshot=update.snapshot,
    )


def snapshot_verified(update: StatusUpdate) -> bool:
    """Whether the stored row still hashes to the digest recorded at post time."""
    return _digest_of(update, author_id=update.author_id) == update.snapshot_sha256


def reseal_for_deleted_author(user_id: Any) -> int:
    """Re-digest the author's updates with no author, just before the account is deleted.

    Runs from ``pre_delete`` on the user model, inside the deletion's transaction, so
    the ``SET_NULL`` Django applies next leaves rows that still verify. Only a row
    that verifies now is re-sealed: re-digesting a row already altered outside the
    ORM would launder the alteration into a valid digest. Returns the rows re-sealed.

    The write goes through ``_base_manager`` (a plain manager) because
    ``StatusUpdateQuerySet`` refuses ``update()`` on purpose; this is the single
    sanctioned rewrite, and it changes only the digest, never a served field.
    """
    resealed = 0
    for update in StatusUpdate.objects.filter(author_id=user_id):
        if not snapshot_verified(update):
            continue
        StatusUpdate._base_manager.filter(pk=update.pk).update(
            snapshot_sha256=_digest_of(update, author_id=None)
        )
        resealed += 1
    return resealed


def derived_health(project: Project) -> str:
    """The engine's health band now, the ``Project.health`` override ignored.

    ``engine_band`` from the one reader every band surface uses (ADR-1464), over saved
    forecast runs only (#5196), because a posted update freezes it for good.
    """
    from trueppm_api.apps.projects.health_band import health_facts_by_project

    engine_band: str = health_facts_by_project([project], persisted_only=True)[str(project.pk)][
        "engine_band"
    ]
    return engine_band


def snapshot_slip_unit(snapshot: dict[str, Any]) -> str:
    """The unit of a stored snapshot's headline and milestone slip."""
    return str(snapshot.get("slip_unit") or "calendar_days")


def _calendar_for(project: Project) -> Callable[[], Any]:
    """A memoized project-calendar composer for ``lazy_finish_shift_days``."""
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar

    holder: dict[str, Any] = {}

    def compose() -> Any:
        if "cal" not in holder:
            holder["cal"] = compose_project_calendar(project, skip_malformed=True)
        return holder["cal"]

    return compose


def _forecast(
    project: Project,
    calendar_for: Callable[[], Any],
    *,
    with_calendar_days: bool = False,
) -> dict[str, Any]:
    """P50, P80, CPM finish and the CPM finish's variance against the active baseline.

    The variance is working days, the baseline variance read's own counter.
    ``with_calendar_days`` adds ``variance_calendar_days`` for the live diff of an
    update frozen before #5626; it is never stored.
    """
    from trueppm_api.apps.projects.baseline_variance import finish_delta, memoized_count
    from trueppm_api.apps.projects.metric_provenance import (
        _active_baseline_commitment,
        latest_forecast_result,
    )
    from trueppm_api.apps.scheduling.finish_reading import (
        latest_finish,
        lazy_finish_shift_days,
        task_finish_at_day_start,
    )

    # Saved record only (#5196): the snapshot is frozen forever and the live diff
    # compares against it. Member/Viewer runs never reach the cache (#5181); this guards
    # the case where a cache entry has no persisted row behind it.
    cached, run = latest_forecast_result(project.pk, persisted_only=True)
    if cached is not None:
        p50, p80, run_at = cached.get("p50"), cached.get("p80"), cached.get("last_run_at")
    elif run is not None:
        p50, p80, run_at = _iso(run.p50), _iso(run.p80), _iso(run.taken_at)
    else:
        p50 = p80 = run_at = None
    no_run = "no_forecast" if run_at is None else "no_percentile"

    tasks = Task.committed.filter(project=project).only(
        "early_finish", "is_milestone", "milestone_at_day_end", "wbs_path"
    )
    cpm = latest_finish((t.early_finish, task_finish_at_day_start(t), t.wbs_path) for t in tasks)
    recalculated = _iso(project.recalculated_at)

    commitment = _active_baseline_commitment(project.pk)
    variance: int | None = None
    calendar_days: int | None = None
    variance_reason: str | None = None
    if commitment is None:
        variance_reason = "no_baseline"
    elif cpm is None:
        variance_reason = "no_cpm_finish"
    else:
        calendar = calendar_for()
        variance = finish_delta(
            commitment, (cpm[0], bool(cpm[1])), calendar, memoized_count(calendar)
        )
        if with_calendar_days:
            calendar_days = lazy_finish_shift_days(commitment, cpm, calendar_for)

    out: dict[str, Any] = {
        "p50": _metric(p50, run_at, "p50", no_run),
        "p80": _metric(p80, run_at, "p80", no_run),
        "cpm_finish": _metric(
            _iso(cpm[0]) if cpm else None, recalculated, "status_update.cpm_finish", "no_cpm_finish"
        ),
        "cpm_finish_at_day_start": cpm[1] if cpm else None,
        "baseline_finish": _iso(commitment[0]) if commitment else None,
        "baseline_finish_variance_days": _metric(
            variance, recalculated, "status_update.baseline_finish_variance_days", variance_reason
        ),
    }
    if with_calendar_days:
        out["variance_calendar_days"] = calendar_days
    return out


def _active_baseline_id(project: Project) -> Any:
    """The active baseline whose rows carry CPM dates, or None."""
    return (
        Baseline.objects.filter(
            project=project, is_active=True, is_deleted=False, has_cpm_dates=True
        )
        .values_list("id", flat=True)
        .first()
    )


def _milestones(
    project: Project,
    calendar_for: Callable[[], Any],
    baseline_id: Any,
    *,
    with_calendar_days: bool = False,
) -> tuple[list[Any], bool]:
    """Milestone rows: CPM finish, active-baseline finish and the working-day variance.

    ``with_calendar_days`` is as in :func:`_forecast`.
    """
    from trueppm_api.apps.projects.baseline_variance import finish_delta, memoized_count
    from trueppm_api.apps.scheduling.finish_reading import (
        lazy_finish_shift_days,
        task_finish_at_day_start,
    )

    qs = (
        Task.committed.filter(project=project, is_milestone=True)
        .only("id", "name", "short_id", "early_finish", "is_milestone", "milestone_at_day_end")
        .order_by("early_finish", "name", "id")
    )
    rows = list(qs[: SNAPSHOT_MAX_MILESTONES + 1])
    truncated = len(rows) > SNAPSHOT_MAX_MILESTONES
    rows = rows[:SNAPSHOT_MAX_MILESTONES]

    base: dict[str, tuple[Any, bool | None]] = {}
    if baseline_id is not None and rows:
        for task_id, finish, at_start in BaselineTask.objects.filter(
            baseline_id=baseline_id, task_id__in=[r.id for r in rows], finish__isnull=False
        ).values_list("task_id", "finish", "finish_at_day_start"):
            base[str(task_id)] = (finish, at_start)

    calendar = calendar_for() if base else None
    count = memoized_count(calendar)
    out = []
    for task in rows:
        cur_start = task_finish_at_day_start(task)
        baseline = base.get(str(task.id))
        variance: int | None = None
        calendar_days: int | None = None
        if baseline is not None and task.early_finish is not None:
            current = (task.early_finish, cur_start)
            variance = finish_delta(baseline, current, calendar, count)
            if with_calendar_days:
                calendar_days = lazy_finish_shift_days(baseline, current, calendar_for)
        out.append(
            {
                "task_id": str(task.id),
                "short_id": task.short_id,
                "name": task.name,
                "cpm_finish": _iso(task.early_finish),
                "cpm_finish_at_day_start": cur_start,
                "baseline_finish": _iso(baseline[0]) if baseline else None,
                "baseline_finish_at_day_start": baseline[1] if baseline else None,
                "variance_days": variance,
            }
        )
        if with_calendar_days:
            out[-1]["variance_calendar_days"] = calendar_days
    return out, truncated


def _phases(
    project: Project, calendar_for: Callable[[], Any], baseline_id: Any
) -> tuple[list[Any], bool]:
    """Phase rows in outline order: plan span, active-baseline span and working-day slip.

    A phase here is a root row with committed work under it. A root row without any is a
    work item, and a row whose only children are backlog, epic, recurring or subtask rows
    is still a leaf to the CPM: publishing either would put a task's name on an anonymous
    page. Rows left out are not counted anywhere in the snapshot.

    The slip is the variance read's own ``finish_delta_working_days``, over the summary
    edge readings (#5442), so a phase closed by a start-of-day milestone does not report
    a slip the milestone does not have.
    """
    from trueppm_api.apps.projects.baseline_variance import finish_delta, memoized_count
    from trueppm_api.apps.projects.program_rollup import task_has_committed_child_expr
    from trueppm_api.apps.projects.wbs_paths import wbs_order
    from trueppm_api.apps.scheduling.finish_reading import (
        baseline_summaries_at_day_start,
        live_summaries_at_day_start,
        task_finish_at_day_start,
    )

    rows = list(
        Task.committed.filter(project=project, is_subtask=False, wbs_path__regex=r"^[^.]+$")
        .annotate(_has_committed_child=task_has_committed_child_expr())
        .filter(_has_committed_child=True)
        .only(
            "id",
            "name",
            "short_id",
            "scheduled_start",
            "early_start",
            "early_finish",
            "is_milestone",
            "milestone_at_day_end",
        )
        .order_by(wbs_order(), "id")[: SNAPSHOT_MAX_PHASES + 1]
    )
    truncated = len(rows) > SNAPSHOT_MAX_PHASES
    rows = rows[:SNAPSHOT_MAX_PHASES]
    if not rows:
        return [], False

    live_at_start = live_summaries_at_day_start(project.pk)
    base: dict[Any, tuple[Any, Any, bool | None]] = {}
    if baseline_id is not None:
        base_at_start = baseline_summaries_at_day_start(baseline_id)
        for task_id, start, finish, at_start in BaselineTask.objects.filter(
            baseline_id=baseline_id, task_id__in=[r.pk for r in rows], finish__isnull=False
        ).values_list("task_id", "start", "finish", "finish_at_day_start"):
            base[task_id] = (start, finish, True if task_id in base_at_start else at_start)
    calendar = calendar_for() if base else None
    count = memoized_count(calendar)

    out = []
    for task in rows:
        finish_at_start = (
            task_finish_at_day_start(task) or task.pk in live_at_start
            if task.early_finish is not None
            else None
        )
        frozen = base.get(task.pk)
        variance: int | None = None
        reason: str | None = None
        if baseline_id is None:
            reason = "no_baseline"
        elif frozen is None:
            reason = "not_in_baseline"
        elif task.early_finish is None:
            reason = "no_cpm_finish"
        else:
            variance = finish_delta(
                (frozen[1], frozen[2]), (task.early_finish, bool(finish_at_start)), calendar, count
            )
        out.append(
            {
                "task_id": str(task.pk),
                "short_id": task.short_id,
                "name": task.name,
                # The SPAN start, matching what a baseline capture froze (ADR-0752).
                "cpm_start": _iso(task.scheduled_start or task.early_start),
                "cpm_finish": _iso(task.early_finish),
                "cpm_finish_at_day_start": finish_at_start,
                "baseline_start": _iso(frozen[0]) if frozen else None,
                "baseline_finish": _iso(frozen[1]) if frozen else None,
                "baseline_finish_at_day_start": frozen[2] if frozen else None,
                "variance_days": variance,
                "variance_reason": reason,
            }
        )
    return out, truncated


def _counts(
    project: Project,
    previous: StatusUpdate | None,
    milestones: list[dict[str, Any]],
    calendar_for: Callable[[], Any],
    as_of: str,
) -> dict[str, Any]:
    """Completed and slipped since the previous update; null with a reason on the first."""
    from trueppm_api.apps.projects.program_rollup import task_is_phase_expr
    from trueppm_api.apps.scheduling.finish_reading import lazy_finish_shift_days

    if previous is None:
        return {
            "completed_since_previous": _metric(
                None, as_of, "status_update.completed_since_previous", "no_previous_update"
            ),
            "slipped_since_previous": _metric(
                None, as_of, "status_update.slipped_since_previous", "no_previous_update"
            ),
        }
    # Compared with actual_finish, which is a date on the project's clock.
    since = timezone.localdate(previous.posted_at, timezone=project_zone(project))
    completed = (
        Task.committed.filter(project=project, status=TaskStatus.COMPLETE, actual_finish__gte=since)
        .annotate(_is_phase=task_is_phase_expr())
        .filter(_is_phase=False)
        .count()
    )
    before = {
        m["task_id"]: m
        for m in (previous.snapshot.get("milestones") or [])
        if m.get("cpm_finish") is not None
    }
    slipped = 0
    for row in milestones:
        prior = before.get(row["task_id"])
        if prior is None or row["cpm_finish"] is None:
            continue
        shift = lazy_finish_shift_days(
            (
                datetime.fromisoformat(prior["cpm_finish"]).date(),
                prior.get("cpm_finish_at_day_start"),
            ),
            (datetime.fromisoformat(row["cpm_finish"]).date(), row["cpm_finish_at_day_start"]),
            calendar_for,
        )
        if shift > 0:
            slipped += 1
    return {
        "completed_since_previous": _metric(
            completed, as_of, "status_update.completed_since_previous"
        ),
        "slipped_since_previous": _metric(slipped, as_of, "status_update.slipped_since_previous"),
    }


def _risks(project: Project) -> list[dict[str, Any]]:
    """Top open or mitigating risks by probability x impact (ties: newest first)."""
    qs = (
        Risk.objects.filter(
            project=project,
            is_deleted=False,
            status__in=[RiskStatus.OPEN, RiskStatus.MITIGATING],
        )
        .annotate(
            severity=ExpressionWrapper(F("probability") * F("impact"), output_field=IntegerField())
        )
        .select_related("owner")
        .order_by("-severity", "-created_at", "id")[:SNAPSHOT_TOP_RISKS]
    )
    return [
        {
            "risk_id": str(r.id),
            "short_id": r.short_id,
            "title": r.title,
            "probability": r.probability,
            "impact": r.impact,
            "severity": r.severity,
            "status": r.status,
            "owner": (
                display_name_for(r.owner.first_name, r.owner.last_name, r.owner.username)
                if r.owner is not None
                else None
            ),
        }
        for r in qs
    ]


def decision_visibility(user: Any, snapshots: list[dict[str, Any]]) -> list[bool]:
    """Whether ``user`` may read each snapshot's frozen program decisions (#5311).

    ADR-1310 gates the program decision log on program membership, and project
    membership alone does not admit to the program (ADR-0120 D5). A status update
    freezes the awaiting decisions linked to the project's tasks and risks, so the
    project's audience is wider than the decisions' own. A reader therefore sees a
    snapshot's decisions only as a live member of every program they came from.

    The program is resolved from each row's ``decision_id`` rather than from the
    project, so a snapshot keeps its program's gate after the project moves to
    another program. A row whose decision cannot be resolved withholds the list:
    fail closed. A snapshot with no decision rows is visible to anyone, since there
    is nothing to withhold. Two queries for the whole batch.
    """
    from trueppm_api.apps.access.models import ProgramMembership

    rows_per_snap = [list(s.get("decisions") or []) for s in snapshots]
    if not any(rows_per_snap):
        return [True] * len(snapshots)
    if user is None or not getattr(user, "is_authenticated", False):
        return [not rows for rows in rows_per_snap]
    ids = {str(r.get("decision_id") or "") for rows in rows_per_snap for r in rows}
    ids.discard("")
    # ``_base_manager``: a decision soft-deleted since the post still names its program.
    program_of = {
        str(pk): program_id
        for pk, program_id in ProgramDecision._base_manager.filter(pk__in=ids).values_list(
            "id", "program_id"
        )
    }
    member_of = set(
        ProgramMembership.live()
        .filter(
            user=user,
            program_id__in=set(program_of.values()),
            program__is_deleted=False,
        )
        .values_list("program_id", flat=True)
    )
    result = []
    for rows in rows_per_snap:
        programs = [program_of.get(str(r.get("decision_id") or "")) for r in rows]
        result.append(all(p is not None and p in member_of for p in programs))
    return result


def _decisions(project: Project) -> list[dict[str, Any]]:
    """Awaiting program decisions linked to a task or risk of this project (ADR-1310)."""
    if project.program_id is None:
        return []
    qs = (
        ProgramDecision.objects.filter(
            program_id=project.program_id,
            is_deleted=False,
            status=ProgramDecisionStatus.AWAITING,
        )
        .filter(Q(linked_task__project=project) | Q(linked_risk__project=project))
        .select_related("owner")
        .order_by(F("due_date").asc(nulls_last=True), "-created_at", "id")
        .distinct()[:SNAPSHOT_MAX_DECISIONS]
    )
    return [
        {
            "decision_id": str(d.id),
            "title": d.title,
            "due_date": _iso(d.due_date),
            "owner": (
                display_name_for(d.owner.first_name, d.owner.last_name, d.owner.username)
                if d.owner is not None
                else None
            ),
        }
        for d in qs
    ]


def build_snapshot(
    project: Project, *, posted_at: datetime, previous: StatusUpdate | None
) -> dict[str, Any]:
    """The frozen snapshot document for an update posted at ``posted_at``."""
    calendar_for = _calendar_for(project)
    as_of = posted_at.isoformat()
    baseline_id = _active_baseline_id(project)
    milestones, truncated = _milestones(project, calendar_for, baseline_id)
    phases, phases_truncated = _phases(project, calendar_for, baseline_id)
    return {
        "schema_version": SNAPSHOT_SCHEMA_VERSION,
        "as_of": as_of,
        "slip_unit": "working_days",
        "previous_seq": previous.seq if previous is not None else None,
        "forecast": _forecast(project, calendar_for),
        "milestones": milestones,
        "milestones_truncated": truncated,
        # Every post records its phases, whatever any link will show: the snapshot is
        # taken once and links are made later.
        "phases": phases,
        "phases_truncated": phases_truncated,
        "counts": _counts(project, previous, milestones, calendar_for, as_of),
        "risks": _risks(project),
        "decisions": _decisions(project),
    }


def post_status_update(project: Project, user: Any, *, rag: str, narrative: str) -> StatusUpdate:
    """Allocate the next ``seq``, freeze the snapshot and insert the row, atomically.

    The project row is locked (``SELECT ... FOR UPDATE``) for the whole post, so two
    concurrent posts serialize and take consecutive numbers; the
    ``(project, seq)`` unique constraint is the backstop. Snapshot and row are built
    inside one transaction, so a snapshot that raises leaves nothing behind.
    """
    with transaction.atomic():
        Project.objects.select_for_update().filter(pk=project.pk).values_list("pk").first()
        previous = StatusUpdate.objects.filter(project=project).order_by("-seq").first()
        next_seq = (
            StatusUpdate.objects.filter(project=project).aggregate(m=Max("seq"))["m"] or 0
        ) + 1
        posted_at = timezone.now()
        snapshot = build_snapshot(project, posted_at=posted_at, previous=previous)
        computed_health = derived_health(project)
        author = user if getattr(user, "is_authenticated", False) else None
        update = StatusUpdate.objects.create(
            project=project,
            seq=next_seq,
            rag=rag,
            narrative=narrative,
            author=author,
            posted_at=posted_at,
            computed_health=computed_health,
            snapshot=snapshot,
            snapshot_sha256=record_sha256(
                project_id=project.pk,
                seq=next_seq,
                rag=rag,
                narrative=narrative,
                author_id=author.pk if author is not None else None,
                posted_at=posted_at,
                computed_health=computed_health,
                snapshot=snapshot,
            ),
        )
    logger.info(
        "status_update.posted id=%s project=%s seq=%s rag=%s by=%s sha256=%s",
        update.id,
        project.id,
        update.seq,
        update.rag,
        getattr(user, "id", None),
        update.snapshot_sha256,
    )
    return update


def current_values(project: Project) -> dict[str, Any]:
    """The values the live diff compares against, built once per request."""
    calendar_for = _calendar_for(project)
    milestones, _truncated = _milestones(
        project, calendar_for, _active_baseline_id(project), with_calendar_days=True
    )
    return {
        "forecast": _forecast(project, calendar_for, with_calendar_days=True),
        "milestones": {m["task_id"]: m for m in milestones},
        "computed_health": derived_health(project),
    }


def live_diff(update: StatusUpdate, current: dict[str, Any]) -> dict[str, Any]:
    """Per snapshot key, the current value only where it differs from the frozen one.

    Keys are dotted paths into the snapshot (``forecast.p80``,
    ``milestones.<task_id>.cpm_finish``, ``computed_health``). A milestone that is gone
    from the plan reports ``{"value": null, "reason": "removed"}``. Never on a share.

    A slip figure is compared, and reported, in the unit the update froze it in, so a
    calendar-day value is never set against a working-day one (#5626).
    """
    in_calendar_days = snapshot_slip_unit(update.snapshot) == "calendar_days"
    diff: dict[str, Any] = {}
    frozen_forecast = update.snapshot.get("forecast") or {}
    now_forecast = current["forecast"]
    for key in _FORECAST_KEYS:
        then = (frozen_forecast.get(key) or {}).get("value")
        now = now_forecast[key]
        if key == "baseline_finish_variance_days" and in_calendar_days:
            now = {**now, "value": now_forecast["variance_calendar_days"]}
        if now["value"] != then:
            diff[f"forecast.{key}"] = {"value": now["value"], "as_of": now["as_of"]}
    for row in update.snapshot.get("milestones") or []:
        now_row = current["milestones"].get(row["task_id"])
        if now_row is None:
            diff[f"milestones.{row['task_id']}"] = {"value": None, "reason": "removed"}
            continue
        for field in ("cpm_finish", "variance_days"):
            source = (
                "variance_calendar_days" if field == "variance_days" and in_calendar_days else field
            )
            if now_row[source] != row.get(field):
                diff[f"milestones.{row['task_id']}.{field}"] = {"value": now_row[source]}
    if current["computed_health"] != update.computed_health:
        diff["computed_health"] = {"value": current["computed_health"]}
    return diff


def _public_forecast(frozen: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the share's ``forecast`` block from an explicit key list (#5304).

    An allowlist, so a key a later release adds to ``_forecast`` (or to a metric) is
    private until someone names it here and in the view's response serializer. A key
    an older snapshot lacks stays absent.
    """
    out: dict[str, Any] = {
        key: {f: frozen[key][f] for f in _PUBLIC_METRIC_FIELDS if f in frozen[key]}
        for key in _FORECAST_KEYS
        if key in frozen
    }
    if "baseline_finish" in frozen:
        out["baseline_finish"] = frozen["baseline_finish"]
    return out


def _public_counts(frozen: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the share's ``counts`` block from an explicit key list (#5304).

    Same rule as :func:`_public_forecast`.
    """
    return {
        key: {f: frozen[key][f] for f in _PUBLIC_METRIC_FIELDS if f in frozen[key]}
        for key in _PUBLIC_COUNT_KEYS
        if key in frozen
    }


def _public_phases(snap: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the share's ``phases`` section from an explicit key list.

    Same rule as :func:`_public_forecast`. An update posted before phases were recorded
    has no ``phases`` key, which is told apart from a plan that had none.
    """
    if "phases" not in snap:
        return {"state": "not_captured", "truncated": False, "items": []}
    return {
        "state": "captured",
        "truncated": bool(snap.get("phases_truncated")),
        "items": [{f: row.get(f) for f in _PUBLIC_PHASE_FIELDS} for row in snap["phases"] or []],
    }


def serialize_public_status_update(link: ShareLink) -> dict[str, Any]:
    """The share projection of ONE update's frozen snapshot (#4803).

    Reads only the stored snapshot, never the live plan, so a link for update N can
    never carry data newer than N. Whitelisted and enforced here, not in the UI: no
    ids of any kind (no workspace links), no live diff, risks, decisions and phases only
    when the link opts in, people's names only with ``show_assignees``, milestone rows only
    with ``show_milestone_dates``. The snapshot holds no cost figures: ``cost`` comes from
    the totals frozen on the link itself, through ``share_services.published_cost``.
    """
    from trueppm_api.apps.projects.share_services import published_cost

    update = link.status_update
    if update is None:
        # The serve path 404s a status-update link with no bound update before here.
        raise ValueError("status-update share link is not bound to an update")
    snap = update.snapshot
    people = link.show_assignees
    # The publisher's program membership is checked again on every serve (#5311):
    # create refuses the reveal to a non-member, and a publisher who leaves the
    # program, or a link minted before that check, stops publishing the decisions.
    show_decisions = link.show_decisions and decision_visibility(link.created_by, [snap])[0]
    payload: dict[str, Any] = {
        "content_kind": link.content_kind,
        "project": {"name": link.project.name, "short_id": link.project.code or ""},
        "seq": update.seq,
        "rag": update.rag,
        "narrative": update.narrative,
        "posted_at": update.posted_at.isoformat(),
        "author": None,
        "computed_health": update.computed_health,
        "as_of": snap.get("as_of"),
        "slip_unit": snapshot_slip_unit(snap),
        "forecast": _public_forecast(snap.get("forecast") or {}),
        "counts": _public_counts(snap.get("counts") or {}),
        "milestones": None,
        "phases": _public_phases(snap) if link.show_phases else None,
        "risks": None,
        "decisions": None,
        "cost": published_cost(link),
        "show_assignees": people,
        "show_milestone_dates": link.show_milestone_dates,
        "show_risks": link.show_risks,
        "show_decisions": show_decisions,
        "show_phases": link.show_phases,
    }
    if people and update.author is not None:
        a = update.author
        payload["author"] = display_name_for(a.first_name, a.last_name, a.username)
    if link.show_milestone_dates:
        payload["milestones"] = [
            {
                "name": m["name"],
                "cpm_finish": m["cpm_finish"],
                "baseline_finish": m["baseline_finish"],
                "variance_days": m["variance_days"],
            }
            for m in snap.get("milestones") or []
        ]
    if link.show_risks:
        payload["risks"] = [
            {
                "title": r["title"],
                "probability": r["probability"],
                "impact": r["impact"],
                "severity": r["severity"],
                "owner": r["owner"] if people else None,
            }
            for r in snap.get("risks") or []
        ]
    if show_decisions:
        payload["decisions"] = [
            {
                "title": d["title"],
                "due_date": d["due_date"],
                "owner": d["owner"] if people else None,
            }
            for d in snap.get("decisions") or []
        ]
    return payload
