"""Recording and undo for the schedule outline's batch write operations (ADR-0810, #2756).

Three write paths — paste-many (#2724), subtree classification cascade (#2735), and
CSV/Excel import (#2732) — each get a server-recorded, one-shot ⌘Z undo, following
``template_services.py::undo_template_application()``'s pattern: the ledger row is
written inside the same transaction as the batch write, and undo skips any row a
person has since touched rather than blindly reverting it.

The touched-since check here is **not** ``edited_at IS NOT NULL``
(``template_services._has_been_touched``). That check is correct for template-apply
because ``materialize_structure`` writes via ``bulk_create``, which bypasses
``Task.save()`` and leaves ``edited_at`` at ``None`` until a person actually edits the
row. Paste-many creates through the normal ``TaskSerializer``/``Task.save()`` path,
which stamps ``edited_at`` on the very save that creates the row (a write is human
unless it opts out, ADR-0786 §4) — so "touched = edited_at is not None" would report
every freshly pasted row as already touched and undo nothing. Comparing a row's
*current* ``server_version`` (``VersionedModel``, ADR-0686) against the value it held
the moment this module snapshotted it is the check that actually answers "has anyone
changed this since the operation", independent of which write path produced the row.
"""

from __future__ import annotations

import dataclasses
import functools
import hashlib
import logging
import uuid
from collections.abc import Collection, Mapping
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import DatabaseError, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException, ValidationError

if TYPE_CHECKING:
    from rest_framework.request import Request

    from trueppm_api.apps.csvimport.models import CsvImportRequest
    from trueppm_api.apps.projects.models import (
        BulkEditOperation,
        CascadeClassificationOperation,
        PasteManyOperation,
        Project,
        Task,
    )

logger = logging.getLogger(__name__)

#: Shape shared by every ``created_task_versions``/``task_snapshots`` lookup: the
#: rows a caller believes an operation touched, mapped to the ``server_version``
#: recorded at operation time.
_VersionSnapshot = dict[str, int]


def _snapshot_versions(task_ids: list[uuid.UUID], project_id: Any) -> _VersionSnapshot:
    """Read back each row's current ``server_version`` right after a batch write.

    Must be called in the same transaction as the write, before it commits, so the
    versions recorded are exactly what the write just produced — the baseline undo
    compares against later. ``project_id`` is defense-in-depth, not a load-bearing
    guard today (every caller's ``task_ids`` already came from that same project's
    write) — it closes the boundary off in case a future caller ever feeds in ids
    that weren't pre-scoped.
    """
    from trueppm_api.apps.projects.models import Task

    if not task_ids:
        return {}
    rows = Task.objects.filter(pk__in=task_ids, project_id=project_id).values_list(
        "pk", "server_version"
    )
    return {str(pk): version for pk, version in rows}


def _partition_touched(
    snapshot: _VersionSnapshot, project_id: Any
) -> tuple[list[uuid.UUID], list[uuid.UUID]]:
    """Split a snapshot's rows into (untouched, touched) by comparing server_version.

    A row missing from the current read (hard-deleted by the tombstone reap, or —
    the defense-in-depth case — somehow not in ``project_id``) counts as touched:
    nothing to revert, reported as "kept" rather than crashing.
    """
    from trueppm_api.apps.projects.models import Task

    if not snapshot:
        return [], []
    ids = [uuid.UUID(k) for k in snapshot]
    current = dict(
        Task.objects.filter(pk__in=ids, project_id=project_id, is_deleted=False).values_list(
            "pk", "server_version"
        )
    )
    untouched: list[uuid.UUID] = []
    touched: list[uuid.UUID] = []
    for id_str, recorded_version in snapshot.items():
        task_id = uuid.UUID(id_str)
        current_version = current.get(task_id)
        if current_version is None or current_version != recorded_version:
            touched.append(task_id)
        else:
            untouched.append(task_id)
    return untouched, touched


def nothing_to_undo(detail: str) -> ValidationError:
    """The 400 for an undo that would reverse no task.

    Raised before the ledger row is marked, so the one undo a batch gets is not spent on
    a call that did nothing: a client acting on an old list can try again later.
    """
    return ValidationError({"detail": f"{detail} Nothing was changed."})


#: Shared by the three undos that delete rows; each keeps a row for the same two reasons.
NOTHING_LEFT_TO_DELETE = (
    "There is nothing left to undo: every task has changed or been deleted since, or has "
    "a task under it that would go too."
)
_NOTHING_LEFT_TO_REVERT = "There is nothing left to undo: every task has changed since."


def _rows_to_delete(snapshot: _VersionSnapshot, project_id: Any) -> tuple[list[uuid.UUID], int]:
    """Split a delete-style undo into the rows it removes and a count of those it keeps.

    Refuses when it would remove none.
    """
    from trueppm_api.apps.projects.models import rows_whose_delete_spares_all_others

    untouched, _ = _partition_touched(snapshot, project_id)
    # A row above a kept one is kept too: its delete cascades (#4941).
    safe = rows_whose_delete_spares_all_others(untouched)
    if not safe:
        raise nothing_to_undo(NOTHING_LEFT_TO_DELETE)
    return [pk for pk in untouched if pk in safe], len(snapshot) - len(safe)


def _broadcast_and_recalc(project_id: Any, task_ids: list[uuid.UUID]) -> None:
    """Post-commit broadcast + recalculation for an undo that changed task rows.

    Mirrors the forward write paths' own hooks exactly (``_register_bulk_commit_hooks``
    for paste-many/import-fix, ``TaskClassificationView.patch`` for cascade) — an undo
    is itself a mutation collaborators are watching for, and CPM dates can move on a
    reverted classification the same way they do on the classification itself.
    """
    if not task_ids:
        return
    from trueppm_api.apps.scheduling.services import enqueue_recalculate
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    ids = [str(t) for t in task_ids]
    project_id_str = str(project_id)
    enqueue_recalculate(project_id_str)
    transaction.on_commit(
        lambda: broadcast_board_event(project_id_str, "tasks_bulk_mutated", {"task_ids": ids})
    )


def _delete_created_rows(project_id: Any, doomed: list[uuid.UUID], actor: Any) -> None:
    """Delete the rows a paste or an import created, as one act. Caller is in its transaction.

    Refused whole, before any write, when the recalculation could not survive the removal
    (#5046: a row can be the only child of a parent that was there before it), so the undo
    stays available.
    """
    from trueppm_api.apps.projects.models import (
        Task,
        cross_project_edge_rows,
        outermost_tasks,
    )
    from trueppm_api.apps.projects.services import (
        fan_out_cross_project_edges,
        record_scope_removals_for_delete,
    )
    from trueppm_api.apps.projects.summary_link_guard import refuse_unschedulable_set_delete
    from trueppm_api.apps.projects.task_delete import announce_deletes, watch_deletes
    from trueppm_api.apps.scheduling.services import collect_recalculates

    refuse_unschedulable_set_delete(project_id, doomed)
    cross_edges = cross_project_edge_rows(tasks=Task.objects.filter(pk__in=doomed))
    # ``doomed`` holds every row under each of its rows (`_rows_to_delete`), so deleting
    # the outermost ones takes the rest, each once.
    roots = outermost_tasks(Task.objects.filter(pk__in=doomed, is_deleted=False))
    snapshot = watch_deletes(project_id, roots)
    for row in roots:
        # #5282: a pasted/imported row in an ACTIVE sprint is a PENDING injection;
        # undoing it must close that injection REVERTED rather than leave it on the
        # accept list.
        record_scope_removals_for_delete(row, None)
        row.soft_delete()
    with collect_recalculates():
        _broadcast_and_recalc(project_id, doomed)
        fan_out_cross_project_edges(cross_edges, created=False, skip_project_ids={str(project_id)})
    announce_deletes(snapshot, actor)


# ── Paste-many (#2724) ──────────────────────────────────────────────────────────


def record_paste_many_operation(
    project: Project, applied_by: Any, created_ids: list[uuid.UUID]
) -> PasteManyOperation | None:
    """Write the undo ledger row for one paste-many batch create.

    Call inside the same ``transaction.atomic()`` block as the bulk create, after
    the rows exist but before the transaction commits — the version snapshot must
    read back what the paste just wrote. Returns ``None`` (records nothing) when
    the batch created no rows, matching every other operation's "nothing to undo,
    nothing to record" behavior.
    """
    from trueppm_api.apps.projects.models import PasteManyOperation

    if not created_ids:
        return None
    return PasteManyOperation.objects.create(
        project=project,
        applied_by=applied_by,
        created_task_versions=_snapshot_versions(created_ids, project.pk),
    )


def undo_paste_many_operation(
    operation: PasteManyOperation, *, undone_by: Any = None
) -> dict[str, int]:
    """Reverse one paste-many batch — soft-deletes the rows it created.

    Idempotent: a second call against an already-undone operation is a no-op that
    returns the original result rather than raising. ``select_for_update`` on the
    operation row, inside its own transaction, closes the race a bare ``undone_at``
    check would leave open — two concurrent ⌘Z's (double keypress, retried
    request) serialize instead of both passing the check and double-processing.

    Broadcasts ``tasks_bulk_mutated`` and enqueues a recalculation on commit — an
    undo is a mutation collaborators are watching for, same as the paste it reverses.
    """
    from trueppm_api.apps.access.permissions import assert_project_not_archived
    from trueppm_api.apps.projects import amend
    from trueppm_api.apps.projects.batch_ledgers import BatchOperationKind
    from trueppm_api.apps.projects.change_undone import announce_change_undone
    from trueppm_api.apps.projects.models import PasteManyOperation, SyncBatchOperationStatus
    from trueppm_api.apps.projects.views import collect_webhooks

    # Archived is *lifecycle state, not authority*, so it is a property of the plan
    # rather than of the caller and does not belong to the view layer alone (#3354).
    # The view's `IsProjectNotArchived` is the fast refusal; this is the floor that
    # holds for a caller DRF never sees — a Celery task, a management command, or an
    # endpoint that resolves its project from the request body. Placed before the
    # transaction so nothing is opened on a write that must not happen.
    assert_project_not_archived(operation.project_id)

    with transaction.atomic(), collect_webhooks():
        operation = PasteManyOperation.objects.select_for_update().get(pk=operation.pk)
        if operation.undone_at is not None:
            return dict(operation.result_summary.get("undo") or {"deleted": 0, "kept": 0})

        finish_before = amend.current_finish(operation.project_id)
        doomed, kept = _rows_to_delete(operation.created_task_versions or {}, operation.project_id)
        _delete_created_rows(operation.project_id, doomed, undone_by)
        # ADR-1477 §3: undoing a paste retracts the `add` it recorded.
        amend.retract(operation.project_id, list(doomed), kind="add")

        result = {"deleted": len(doomed), "kept": kept}
        operation.status = SyncBatchOperationStatus.UNDONE
        operation.undone_at = timezone.now()
        operation.result_summary = {**(operation.result_summary or {}), "undo": result}
        operation.save(update_fields=["status", "undone_at", "result_summary"])
        announce_change_undone(
            operation,
            kind=BatchOperationKind.PASTE.value,
            undone_by=undone_by,
            applied_by_id=operation.applied_by_id,
            summary=result,
            finish_before=finish_before,
        )
    return result


# ── Cascade classification (#2735) ──────────────────────────────────────────────

#: The classification fields a cascade can change — see task_classification.py's
#: ``_classify_row``. Kept as a tuple here rather than imported, since importing
#: from task_classification would create a circular import (that module has no
#: reason to know about the undo ledger).
_CLASSIFICATION_FIELDS = ("governance_class", "parent_governance_inherited", "delivery_mode")


def record_cascade_classification_operation(
    project: Project,
    applied_by: Any,
    subtree_id: uuid.UUID,
    before_after: dict[str, dict[str, Any]],
) -> CascadeClassificationOperation | None:
    """Write the undo ledger row for one classification cascade.

    ``before_after`` maps ``str(task_id) -> {"before": {...}, "after": {...}}`` for
    every row the cascade actually changed (built by the caller from the snapshot
    taken before ``_classify_row`` mutates each row in memory). The current
    ``server_version`` of each row is folded in here, in the same transaction as
    the write, for the same reason as paste-many's snapshot.
    """
    from trueppm_api.apps.projects.models import CascadeClassificationOperation

    if not before_after:
        return None
    versions = _snapshot_versions([uuid.UUID(k) for k in before_after], project.pk)
    task_snapshots = {
        task_id: {**pair, "version": versions.get(task_id)}
        for task_id, pair in before_after.items()
    }
    return CascadeClassificationOperation.objects.create(
        project=project,
        applied_by=applied_by,
        subtree_id=subtree_id,
        task_snapshots=task_snapshots,
    )


def _revert_classification_rows(
    untouched: list[uuid.UUID], snapshots: dict[str, Any]
) -> list[uuid.UUID]:
    """Write each untouched row's snapshot "before" classification back; return the ids reverted."""
    from trueppm_api.apps.projects.models import Task

    reverted_ids: list[uuid.UUID] = []
    rows = {row.pk: row for row in Task.objects.filter(pk__in=untouched, is_deleted=False)}
    for task_id in untouched:
        row = rows.get(task_id)
        if row is None:
            continue
        before = snapshots[str(task_id)]["before"]
        for field in _CLASSIFICATION_FIELDS:
            if field in before:
                setattr(row, field, before[field])
        # known_exists=True: freshly SELECTed above under the operation row's lock —
        # same guaranteed-True probe the forward cascade skips for the same reason
        # (task_classification.py).
        row.save(
            update_fields=[f for f in _CLASSIFICATION_FIELDS if f in before],
            known_exists=True,
        )
        reverted_ids.append(task_id)
    return reverted_ids


def undo_cascade_classification_operation(
    operation: CascadeClassificationOperation, *, undone_by: Any = None
) -> dict[str, int]:
    """Reverse one cascade — restores each untouched row's prior classification.

    Unlike paste-many/import-fix, cascade rows always pre-exist: undo writes the
    "before" field values back rather than deleting anything. Locks the operation
    row for the same reason as :func:`undo_paste_many_operation`.

    Broadcasts ``tasks_bulk_mutated`` and enqueues a recalculation on commit,
    mirroring the forward cascade's own hooks in ``TaskClassificationView.patch`` —
    a reverted ``delivery_mode`` can move CPM dates the same way applying it did.
    """
    from trueppm_api.apps.access.permissions import assert_project_not_archived
    from trueppm_api.apps.projects.amend import current_finish
    from trueppm_api.apps.projects.batch_ledgers import BatchOperationKind
    from trueppm_api.apps.projects.change_undone import announce_change_undone
    from trueppm_api.apps.projects.models import (
        CascadeClassificationOperation,
        SyncBatchOperationStatus,
    )

    # Same lifecycle floor as `undo_paste_many_operation` — see its comment (#3354).
    assert_project_not_archived(operation.project_id)

    with transaction.atomic():
        operation = CascadeClassificationOperation.objects.select_for_update().get(pk=operation.pk)
        if operation.undone_at is not None:
            return dict(operation.result_summary.get("undo") or {"reverted": 0, "kept": 0})

        snapshots = operation.task_snapshots or {}
        version_snapshot = {task_id: entry.get("version") for task_id, entry in snapshots.items()}
        untouched, touched = _partition_touched(version_snapshot, operation.project_id)

        if not untouched:
            raise nothing_to_undo(_NOTHING_LEFT_TO_REVERT)
        finish_before = current_finish(operation.project_id)
        reverted_ids = _revert_classification_rows(untouched, snapshots)
        _broadcast_and_recalc(operation.project_id, reverted_ids)

        result = {"reverted": len(reverted_ids), "kept": len(touched)}
        operation.status = SyncBatchOperationStatus.UNDONE
        operation.undone_at = timezone.now()
        operation.result_summary = {**(operation.result_summary or {}), "undo": result}
        operation.save(update_fields=["status", "undone_at", "result_summary"])
        announce_change_undone(
            operation,
            kind=BatchOperationKind.CLASSIFICATION.value,
            undone_by=undone_by,
            applied_by_id=operation.applied_by_id,
            summary=result,
            finish_before=finish_before,
        )
    return result


# ── Bulk edit (#2792) ───────────────────────────────────────────────────────────
#
# The one sibling whose undo writes VALUES back across arbitrary fields. Capture is a
# column diff around each row's save rather than a copy of the request body: the
# serializer derives columns the caller never named (status, actuals, estimate state),
# and an undo that restored only what was sent would strand them.

#: Columns an undo never restores. Three kinds: identity and versioning; the row's place
#: in the outline, which a field edit cannot change; and values another writer owns (the
#: CPM pass, container roll-up, sprint acceptance, provenance). Everything else is
#: authored and is restored by default, so a new authored column is undoable without
#: touching this list. ``structure_role`` is authored: the serializer refuses to declare
#: work on a row that has gained children since, so restoring it cannot break the tree.
_NOT_RESTORED = frozenset(
    {
        *("id", "project", "short_id", "server_version", "sync_seq", "edited_at"),
        *("is_deleted", "deleted_version", "deleted_at", "status_changed_at"),
        *("wbs_path", "own_status", "own_estimate", "auto_container"),
        *("is_subtask", "is_recurring", "recurrence_rule", "recurrence_occurrence_date"),
        *("early_finish", "late_start", "late_finish", "scheduled_start"),
        *("total_float", "free_float", "is_critical", "milestone_at_day_end"),
        *("milestone_link_on", "milestone_link_at_day_end", "sprint_pending"),
        *("source_kind", "source_id", "source_version", "seeded_at"),
    }
)


#: Task columns a recalculation writes in bulk, without a person's save: the CPM outputs,
#: and the two values rolled up onto a phase from its children. The phase roll-up also
#: moves ``server_version`` (``rollup_phase_statuses_detailed``), which is why a moved
#: version alone does not mean somebody changed the row.
_ROLLED_UP = ("status", "duration")
_RECALCULATED = frozenset(
    {
        *_ROLLED_UP,
        *("server_version", "sync_seq"),
        *("early_start", "early_finish", "late_start", "late_finish", "scheduled_start"),
        *("total_float", "free_float", "is_critical", "milestone_at_day_end"),
        *("milestone_link_on", "milestone_link_at_day_end"),
    }
)


@dataclasses.dataclass(frozen=True)
class RowState:
    """What one row holds now, in the two parts that tell a roll-up from an edit."""

    fingerprint: str
    rolled_up: dict[str, Any]


def row_states(task_ids: Collection[Any], project_id: Any) -> dict[str, RowState]:
    """Read each live row's :class:`RowState`, in one query.

    The fingerprint covers every column a recalculation does not write, ``edited_at``
    included. ``Task.save()`` stamps that on every write by a person, so equal
    fingerprints mean nobody has saved the row in between. A column added later changes
    the digest, which errs toward keeping the row.
    """
    from trueppm_api.apps.projects.models import Task

    if not task_ids:
        return {}
    settled = sorted(
        f.attname for f in Task._meta.concrete_fields if f.attname not in _RECALCULATED
    )
    states: dict[str, RowState] = {}
    for row in Task.objects.filter(
        pk__in=list(task_ids), project_id=project_id, is_deleted=False
    ).values(*settled, *_ROLLED_UP):
        text = "\x1f".join(f"{name}={row[name]!r}" for name in settled)
        states[str(row["id"])] = RowState(
            fingerprint=hashlib.sha256(text.encode()).hexdigest(),
            rolled_up={name: row[name] for name in _ROLLED_UP},
        )
    return states


def _only_recalculated(entry: dict[str, Any], state: RowState | None) -> bool:
    """Did only a recalculation move this row's version since the edit?

    A status or duration the edit itself wrote must still hold: once a roll-up has
    replaced it, the undo has nothing of its own left there to take back.
    """
    if state is None or entry.get("fingerprint") != state.fingerprint:
        return False
    after = entry.get("after") or {}
    return all(after[n] == value for n, value in state.rolled_up.items() if n in after)


@dataclasses.dataclass(frozen=True)
class RowBaseline:
    """One row's authored columns, and its sprint-acceptance state, before an edit."""

    columns: dict[str, Any]
    sprint_pending: bool


def _authored_columns(task: Task) -> dict[str, Any]:
    return {
        f.name: f.value_from_object(task)
        for f in task._meta.concrete_fields
        if f.name not in _NOT_RESTORED
    }


def begin_row_edit(task: Task) -> RowBaseline:
    """Snapshot a locked row immediately before its serializer save mutates it."""
    return RowBaseline(columns=_authored_columns(task), sprint_pending=bool(task.sprint_pending))


def capture_row_edit(
    task: Task,
    baseline: RowBaseline,
    *,
    left_active_sprint: bool,
    owner_units: dict[str, str] | None,
) -> dict[str, Any] | None:
    """Describe what one row edit replaced, or ``None`` when it changed nothing.

    Args:
        task: The row after its save, before anything else touches it.
        baseline: What :func:`begin_row_edit` returned for it.
        left_active_sprint: What ``maybe_record_scope_removal`` returned.
        owner_units: The row's assignments before the edit, ``{}`` when it had none.
            ``None`` when the edit named no owners or they could not be read, and then
            the undo leaves the row's owners alone.
    """
    after = _authored_columns(task)
    changed = [name for name, value in after.items() if baseline.columns[name] != value]
    if not changed and owner_units is None:
        return None
    scope_removal: str | None = None
    if left_active_sprint and not baseline.sprint_pending:
        scope_removal = _newest_scope_removal(task, baseline.columns["sprint"])
    return {
        "task": task.pk,
        "before": {name: baseline.columns[name] for name in changed},
        "after": {name: after[name] for name in changed},
        "owner_units": owner_units,
        "scope_removal": scope_removal,
    }


def _newest_scope_removal(task: Task, sprint_id: Any) -> str | None:
    """The REMOVAL row this edit just wrote, so its undo can withdraw exactly that one."""
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    pk = (
        SprintScopeChange.objects.filter(
            task=task,
            sprint_id=sprint_id,
            kind=ScopeChangeKind.REMOVAL,
            status=ScopeChangeStatus.RECORDED,
        )
        .order_by("-added_at")
        .values_list("pk", flat=True)
        .first()
    )
    return str(pk) if pk else None


def record_bulk_edit_operation(
    project: Project, applied_by: Any, row_edits: list[dict[str, Any]]
) -> BulkEditOperation | None:
    """Write the undo ledger row for one batch's field edits.

    Call inside the batch's transaction, after its last task write, so the version
    recorded for each row is the one the batch leaves behind. Returns ``None`` when no
    row changed: a ledger row that reverses nothing would only offer a dead Undo.
    """
    from trueppm_api.apps.projects.models import BulkEditOperation
    from trueppm_api.apps.resources.services import assignment_units

    if not row_edits:
        return None
    units_now = assignment_units([e["task"] for e in row_edits if e["owner_units"] is not None])
    ids = [e["task"] for e in row_edits]
    versions = _snapshot_versions(ids, project.pk)
    states = row_states(ids, project.pk)
    snapshots: dict[str, Any] = {}
    for edit in row_edits:
        task_id = str(edit["task"])
        owners: list[dict[str, Any]] = []
        if edit["owner_units"] is not None:
            owners = [
                {"resource": rid, "before": edit["owner_units"].get(rid), "after": units}
                for rid, units in units_now.get(task_id, {}).items()
                if edit["owner_units"].get(rid) != units
            ]
        if not edit["before"] and not owners:
            continue
        state = states.get(task_id)
        snapshots[task_id] = {
            "version": versions.get(task_id),
            "fingerprint": state.fingerprint if state else None,
            "before": edit["before"],
            "after": edit["after"],
            "owners": owners,
            "scope_removal": edit["scope_removal"],
        }
    if not snapshots:
        return None
    return BulkEditOperation.objects.create(
        project=project, applied_by=applied_by, task_snapshots=snapshots
    )


def bulk_edit_fields(snapshots: dict[str, Any]) -> list[str]:
    """The fields an edit changed on any row, for display. ``early_start`` is the engine's
    column, recorded only so the bar does not jump before the recalculation lands."""
    names = {name for entry in snapshots.values() for name in entry.get("before") or {}}
    if any(entry.get("owners") for entry in snapshots.values()):
        names.add("owners")
    return sorted(names - {"early_start"})


def bulk_edit_touched_ids(
    snapshots: dict[str, Any],
    versions: Mapping[str, int],
    units: Mapping[str, dict[str, str]],
    states: Mapping[str, RowState],
) -> set[str]:
    """Rows changed since the edit, which the undo keeps as they are.

    A row counts as changed when it is gone, when its ``server_version`` moved for any
    reason but a recalculation, or when an assignment the edit wrote no longer holds the
    units the edit left. The last test is separate because a ``TaskResource`` write does
    not move the task's version, so the version alone would let an undo overwrite a
    colleague's re-allocation. ``states`` need only cover the rows whose version moved.
    """
    touched: set[str] = set()
    for task_id, entry in snapshots.items():
        held = units.get(task_id, {})
        version = versions.get(task_id)
        moved = version is None or version != entry.get("version")
        if (moved and not _only_recalculated(entry, states.get(task_id))) or any(
            held.get(o["resource"]) != o["after"] for o in entry.get("owners") or []
        ):
            touched.add(task_id)
    return touched


class _RowRestoreRefused(Exception):
    """One row's earlier values can no longer be written back."""


def undo_bulk_edit_operation(operation: BulkEditOperation, request: Request) -> dict[str, int]:
    """Reverse one bulk edit — put each unchanged row's earlier values and owners back.

    Values go back through ``TaskSerializer``, not a raw column write, so every rule a
    hand edit meets still holds: the commitment-slip guard, a closed sprint's freeze,
    the recalculation-feed check. A row a rule refuses is left alone and counted under
    ``refused``; it does not stop the others. When nothing at all could be restored the
    whole undo is refused and stays available.

    Returns ``{"reverted", "kept", "refused"}``. Idempotent and row-locked for the same
    reason as :func:`undo_paste_many_operation`.
    """
    from trueppm_api.apps.access.permissions import _membership_role, assert_project_not_archived
    from trueppm_api.apps.projects.amend import current_finish
    from trueppm_api.apps.projects.batch_ledgers import BatchOperationKind
    from trueppm_api.apps.projects.change_undone import announce_change_undone
    from trueppm_api.apps.projects.models import (
        BulkEditOperation,
        SyncBatchOperationStatus,
        Task,
    )
    from trueppm_api.apps.projects.services import CommitmentSlipDeferred
    from trueppm_api.apps.projects.views import collect_webhooks, webhook_savepoint
    from trueppm_api.apps.resources.services import assignment_units
    from trueppm_api.apps.scheduling.services import collect_recalculates
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    # Same lifecycle floor as `undo_paste_many_operation` — see its comment (#3354).
    assert_project_not_archived(operation.project_id)

    with transaction.atomic(), collect_webhooks(), collect_recalculates():
        operation = BulkEditOperation.objects.select_for_update().get(pk=operation.pk)
        if operation.undone_at is not None:
            return dict(
                operation.result_summary.get("undo") or {"reverted": 0, "kept": 0, "refused": 0}
            )
        snapshots: dict[str, Any] = operation.task_snapshots or {}
        rows = {
            str(t.pk): t
            for t in Task.objects.select_for_update(of=("self",))
            .select_related("sprint", "project")
            .filter(pk__in=list(snapshots), project_id=operation.project_id, is_deleted=False)
            .order_by("pk")
        }
        versions = {pk: t.server_version for pk, t in rows.items()}
        touched = bulk_edit_touched_ids(
            snapshots,
            versions,
            # Locked, so a re-allocation cannot land between this check and the write
            # that puts the old units back. After the task rows, as every writer does.
            assignment_units([pk for pk, e in snapshots.items() if e.get("owners")], lock=True),
            row_states(
                [pk for pk, v in versions.items() if v != snapshots[pk].get("version")],
                operation.project_id,
            ),
        )
        context = {
            "request": request,
            "caller_role": _membership_role(request, operation.project_id),
            # One `tasks_bulk_mutated` below covers every row (#3643).
            "suppress_owner_broadcast": True,
        }
        finish_before = current_finish(operation.project_id)
        reverted: list[uuid.UUID] = []
        refusals: list[str] = []
        start_shifted = False
        for task_id, entry in snapshots.items():
            if task_id in touched:
                continue
            task = rows[task_id]
            try:
                with webhook_savepoint(), transaction.atomic():
                    _restore_bulk_edit_row(task, entry, request.user, context)
            except (
                APIException,
                CommitmentSlipDeferred,
                DatabaseError,
                DjangoValidationError,
                _RowRestoreRefused,
            ) as exc:
                logger.info("bulk edit undo %s kept task %s: %s", operation.pk, task_id, exc)
                refusals.append(task_id)
                continue
            reverted.append(task.pk)
            start_shifted |= getattr(task, "_project_start_shifted_from", None) is not None

        if not reverted:
            raise nothing_to_undo(
                "None of these tasks can go back to their earlier values: the plan has "
                "changed around them, for example a sprint has closed."
                if refusals
                else _NOTHING_LEFT_TO_REVERT
            )
        _broadcast_and_recalc(operation.project_id, reverted)
        if start_shifted:
            # #867: a restored start pulled the project start earlier, which
            # `tasks_bulk_mutated` does not carry.
            project_id = str(operation.project_id)
            transaction.on_commit(
                lambda: broadcast_board_event(project_id, "project_updated", {"id": project_id})
            )

        result = {"reverted": len(reverted), "kept": len(touched), "refused": len(refusals)}
        operation.status = SyncBatchOperationStatus.UNDONE
        operation.undone_at = timezone.now()
        operation.result_summary = {**(operation.result_summary or {}), "undo": result}
        operation.save(update_fields=["status", "undone_at", "result_summary"])
        announce_change_undone(
            operation,
            kind=BatchOperationKind.BULK_EDIT.value,
            undone_by=request.user,
            applied_by_id=operation.applied_by_id,
            summary=result,
            finish_before=finish_before,
        )
    return result


def _restore_bulk_edit_row(
    task: Task, entry: dict[str, Any], actor: Any, context: dict[str, Any]
) -> None:
    """Write one row's earlier columns, sprint and owners back. Raises to refuse the row."""
    before: dict[str, Any] = entry.get("before") or {}
    fields = {f.name: f for f in task._meta.concrete_fields}
    # What every authored column must read afterwards: as now, except what is restored.
    target = {
        **_authored_columns(task),
        **{name: fields[name].to_python(v) for name, v in before.items() if name in fields},
    }
    version = task.server_version
    old_sprint_id = task.sprint_id
    if "sprint" in before:
        _check_sprint_restorable(task, before["sprint"])
        if task.sprint_pending:
            # The edit proposed this row to an ACTIVE sprint and nobody has decided yet.
            # The serializer lets only accept/reject change that link; undoing the write
            # that made the proposal withdraws it, as undoing a paste does (#5282).
            _move_to_sprint(task, target["sprint"], entry, old_sprint_id, actor)
            old_sprint_id = task.sprint_id

    _save_restored_columns(task, before, target, context)
    if task.sprint_id != old_sprint_id:
        _settle_sprint_scope(task, entry, old_sprint_id, actor)
    _restore_owners(task, entry.get("owners") or [], actor)
    if task.server_version == version:
        # Owners alone changed. The forward edit moved the task's version, so the undo
        # does too, or a client holding the edited row would never learn it changed.
        task.save(update_fields=["edited_at"], known_exists=True)


@functools.cache
def _task_writable_fields() -> frozenset[str]:
    """``TaskSerializer``'s writable names. Cached: building the fields per row is slow."""
    from trueppm_api.apps.projects.serializers import TaskSerializer

    return frozenset(n for n, f in TaskSerializer().fields.items() if not f.read_only)


def _save_restored_columns(
    task: Task, before: dict[str, Any], target: dict[str, Any], context: dict[str, Any]
) -> None:
    """Restore columns through the serializer, then settle what it derived."""
    from trueppm_api.apps.projects.models import TaskStatus
    from trueppm_api.apps.projects.serializers import TaskSerializer

    writable = _task_writable_fields()
    data = {n: v for n, v in before.items() if n in writable and n != "sprint"}
    if "sprint" in before and task.sprint_id != target["sprint"]:
        data["sprint"] = before["sprint"]
    if data and "status" not in data and task.status == TaskStatus.NOT_STARTED:
        # Otherwise a restored past start or non-zero progress would start the task.
        data["status"] = task.status
    if data:
        ser = TaskSerializer(task, data=data, partial=True, context=context)
        ser.is_valid(raise_exception=True)
        ser.save()
    # Read-only columns, and any the serializer derived afresh from this write.
    drifted = [n for n, v in _authored_columns(task).items() if v != target[n]]
    if drifted:
        columns = {f.name: f.attname for f in task._meta.concrete_fields}
        for name in drifted:
            setattr(task, columns[name], target[name])
        task.save(update_fields=drifted, known_exists=True)


def _check_sprint_restorable(task: Task, sprint_id: Any) -> None:
    """Refuse to rewrite a finished sprint's membership, in either direction."""
    from trueppm_api.apps.projects.models import Sprint, SprintState

    ids = [i for i in (task.sprint_id, sprint_id) if i]
    live = Sprint.objects.filter(
        pk__in=ids, is_deleted=False, state__in=(SprintState.PLANNED, SprintState.ACTIVE)
    ).count()
    if live != len(ids):
        raise _RowRestoreRefused("sprint is closed or gone")


def _move_to_sprint(
    task: Task, sprint_id: Any, entry: dict[str, Any], old_sprint_id: Any, actor: Any
) -> None:
    from trueppm_api.apps.projects.models import Sprint

    task.sprint = Sprint.objects.get(pk=sprint_id) if sprint_id else None
    task.save(update_fields=["sprint"], known_exists=True)
    _settle_sprint_scope(task, entry, old_sprint_id, actor)


def _settle_sprint_scope(task: Task, entry: dict[str, Any], old_sprint_id: Any, actor: Any) -> None:
    """Make the sprint-scope log agree with a restored sprint link.

    A row the edit took out of an ACTIVE sprint goes back as committed by withdrawing
    the recorded removal, with no second acceptance: it never really left. If that
    removal can no longer be withdrawn, the return is new scope and goes to the gate.
    """
    from trueppm_api.apps.projects.services import (
        maybe_record_scope_injection,
        maybe_record_scope_removal,
        undo_sprint_scope_removals,
    )

    maybe_record_scope_removal(task, old_sprint_id, actor)
    removal = entry.get("scope_removal")
    if removal and undo_sprint_scope_removals([removal]):
        return
    maybe_record_scope_injection(task, old_sprint_id, actor)


def _restore_owners(task: Task, owners: list[dict[str, Any]], actor: Any) -> None:
    """Take back the owners the edit added and the units it changed."""
    from trueppm_api.apps.resources.models import Resource
    from trueppm_api.apps.resources.services import apply_task_owners, remove_task_owners

    added = [o["resource"] for o in owners if o["before"] is None]
    if added:
        remove_task_owners(task, added, actor=actor)
    changed = {o["resource"]: o["before"] for o in owners if o["before"] is not None}
    if changed:
        resources = Resource.objects.filter(pk__in=list(changed))
        apply_task_owners(
            task,
            [{"resource": r, "units": Decimal(changed[str(r.pk)])} for r in resources],
            actor=actor,
            broadcast=False,
        )


# ── Import-fix (#2732) ──────────────────────────────────────────────────────────
#
# Async, unlike its two siblings above (ADR-0810 amendment) — CsvImportView.post
# only enqueues the import_csv Celery task. There is no separate ImportFixOperation
# model: apps/csvimport/models.py's CsvImportRequest already is the outbox row for
# this operation (project, status, initiated_by, result_summary, celery_task_id), so
# recording the undo set is two new fields on that row, not a parallel table.


def finalize_import_fix_operation(
    csv_import_request_id: str, project_id: Any, created_task_ids: list[uuid.UUID]
) -> None:
    """Stamp the version snapshot onto a CsvImportRequest as its import completes.

    Call inside the same ``transaction.atomic()`` block that claims the row
    (``_claim_import``, DISPATCHED -> DONE) and runs ``import_project`` — the
    same same-transaction guarantee as the other two operations' ledger row.
    Takes an id and does a filtered update, matching ``_claim_import``'s own
    idiom in this call path, rather than a fetch-mutate-save round trip.
    ``project_id`` comes from the caller's own scope (already resolved there)
    rather than a second fetch of the request row.
    """
    from trueppm_api.apps.csvimport.models import CsvImportRequest

    if not created_task_ids:
        return
    CsvImportRequest.objects.filter(pk=csv_import_request_id).update(
        created_task_versions=_snapshot_versions(created_task_ids, project_id)
    )


def undo_import_fix_operation(
    csv_import_request: CsvImportRequest, *, undone_by: Any = None
) -> dict[str, int]:
    """Reverse one CSV import — soft-deletes the rows it created.

    Mirrors :func:`undo_paste_many_operation`, including the row lock and the
    post-commit broadcast + recalculation — the CSV importer's own forward path
    fires ``tasks_restructured`` on completion (``csvimport/tasks.py``), so an
    undo that removes those same rows is exactly the kind of mutation a
    collaborator watching the schedule needs to learn about too. The caller
    (view) is expected to have already checked ``status == CsvImportStatus.DONE``
    for a clear 400 on a not-yet-terminal or failed import; the re-check under
    lock here is the concurrency backstop, same reasoning as the other two undo
    functions.
    """
    from trueppm_api.apps.access.permissions import assert_project_not_archived
    from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
    from trueppm_api.apps.projects import amend
    from trueppm_api.apps.projects.batch_ledgers import BatchOperationKind
    from trueppm_api.apps.projects.change_undone import announce_change_undone
    from trueppm_api.apps.projects.views import collect_webhooks

    # Same lifecycle floor as the two undos above (#3354). `CsvImportUndoView` has
    # always carried `IsProjectNotArchived`, so this closes no open hole — it is here
    # because the floor is only worth anything if it is uniform: an undo service that
    # is the one exception is the one a non-view caller will reach for.
    assert_project_not_archived(csv_import_request.project_id)

    with transaction.atomic(), collect_webhooks():
        csv_import_request = CsvImportRequest.objects.select_for_update().get(
            pk=csv_import_request.pk
        )
        if csv_import_request.status != CsvImportStatus.DONE:
            return dict(csv_import_request.result_summary.get("undo") or {"deleted": 0, "kept": 0})

        finish_before = amend.current_finish(csv_import_request.project_id)
        doomed, kept = _rows_to_delete(
            csv_import_request.created_task_versions or {}, csv_import_request.project_id
        )
        _delete_created_rows(csv_import_request.project_id, doomed, undone_by)
        # ADR-1477 §3: undoing an import retracts the `add` entry
        # `csvimport.tasks` recorded for it, or the undone rows would keep
        # blocking Take v2 with nothing left on the plan to explain.
        amend.retract(csv_import_request.project_id, list(doomed), kind="add")

        result = {"deleted": len(doomed), "kept": kept}
        csv_import_request.status = CsvImportStatus.UNDONE
        csv_import_request.undone_at = timezone.now()
        csv_import_request.result_summary = {
            **(csv_import_request.result_summary or {}),
            "undo": result,
        }
        csv_import_request.save(update_fields=["status", "undone_at", "result_summary"])
        announce_change_undone(
            csv_import_request,
            kind=BatchOperationKind.CSV_IMPORT.value,
            undone_by=undone_by,
            applied_by_id=csv_import_request.initiated_by_id,
            summary=result,
            finish_before=finish_before,
        )
    return result


# Purge lives in apps/projects/tasks.py (purge_expired_batch_operations),
# alongside purge_expired_project_exports — see that module for why, and
# ADR-0810's amendment for the correction (TemplateApplication has no purge
# job to sit "alongside"; this mirrors the export-job purge shape instead).
