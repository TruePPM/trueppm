"""Service-layer helpers for the resources app."""

from __future__ import annotations

import uuid
from collections.abc import Collection
from decimal import Decimal
from typing import TYPE_CHECKING, Any, NamedTuple

from django.db import connection

from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    TaskActivityEvent,
    TaskActivityEventType,
)
from trueppm_api.apps.resources.models import ProjectResource, Resource, ResourceKind, TaskResource

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Task

#: Allocation bounds shared with ``TaskResourceSerializer.validate_units``. 1% is the
#: smallest meaningful assignment; 200% catches a data-entry slip while still allowing
#: deliberate overtime.
MIN_ASSIGNMENT_UNITS = Decimal("0.01")
MAX_ASSIGNMENT_UNITS = Decimal("2.0")


ALWAYS_ON_CALENDAR_NAME = "Always on"
_EVERY_WEEKDAY = 127


def always_on_calendar() -> Calendar:
    """The shared calendar on which every day is a working day, created on first use.

    An ordinary library calendar, so an admin can edit it. One that no longer works every
    day is passed over and a new one is made, because the caller asked for no days off. The
    advisory lock keeps two first uses from making two: a calendar name is not unique, so
    no constraint would refuse the second.
    """
    from django.db import transaction

    with transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                ["always-on-calendar"],
            )
        found = (
            Calendar.objects.filter(
                name=ALWAYS_ON_CALENDAR_NAME,
                working_days=_EVERY_WEEKDAY,
                hours_per_day=8.0,
                is_deleted=False,
                exceptions__isnull=True,
            )
            .order_by("pk")
            .first()
        )
        return found or Calendar.objects.create(
            name=ALWAYS_ON_CALENDAR_NAME, working_days=_EVERY_WEEKDAY
        )


def ensure_project_resource(project: Project, resource: Resource) -> ProjectResource:
    """Idempotently add a resource to a project's roster.

    Centralises the auto-roster pattern: any code path that creates a
    task–resource assignment (TaskResource) must call this so the resource
    appears in Team → Roster, Allocation, and Heatmap views (#241).

    Returns the existing ``ProjectResource`` row when one is already present
    (whether live or soft-deleted), otherwise creates a new live row. Soft-
    deleted rows are intentionally left alone — the soft-delete is a deliberate
    PM action and reactivation belongs to the explicit roster UI, not to the
    side-effect of a task assignment.
    """
    obj, _ = ProjectResource.objects.get_or_create(
        project=project,
        resource=resource,
    )
    return obj


def ensure_project_resources(project_id: Any, resource_ids: list[Any]) -> None:
    """Batched :func:`ensure_project_resource` — two statements for any number of ids.

    Same contract as the single-row helper: a resource already on the roster is left
    exactly as it is (live *or* soft-deleted — reactivation belongs to the explicit
    roster UI, never to the side effect of a task assignment), and only a resource with
    no row at all gets one.

    Two details are load-bearing and easy to lose when converting a ``get_or_create``
    loop to ``bulk_create``:

    * ``ProjectResource`` is a ``VersionedModel``, and ``bulk_create`` does **not** call
      ``Model.save()`` — so the INSERT-path ``server_version = 1`` that
      :meth:`VersionedModel.save` would set has to be written here explicitly. A row
      left at the field default of 0 would publish a bogus optimistic-lock token.
      ``sync_seq`` is correctly left at 0: ``ProjectResource`` is outside the sync union
      (it has no ``OWNER_RESOLVERS`` entry), so ``save()`` would not have allocated one
      either.
    * ``ignore_conflicts=True`` makes the INSERT an ``ON CONFLICT DO NOTHING`` against
      ``uniq_project_resource_project_resource``, so a concurrent writer rostering the
      same resource cannot turn this into an ``IntegrityError``. That is the same
      last-writer-wins outcome the previous ``get_or_create`` produced, without the
      per-row savepoint.

    No signal receiver is wired to ``ProjectResource`` (``post_save`` senders in this
    codebase are ``Task``, ``Program``, ``ProjectMembership``, ``Historical*`` and the
    user model), so skipping ``save()`` skips nothing else.
    """
    if not resource_ids:
        return
    wanted = list(dict.fromkeys(resource_ids))
    existing = set(
        ProjectResource.objects.filter(project_id=project_id, resource_id__in=wanted).values_list(
            "resource_id", flat=True
        )
    )
    missing = [rid for rid in wanted if rid not in existing]
    if not missing:
        return
    ProjectResource.objects.bulk_create(
        [
            ProjectResource(project_id=project_id, resource_id=rid, server_version=1)
            for rid in missing
        ],
        ignore_conflicts=True,
    )


def rostered_resource_ids(project: Project) -> set[str]:
    """The resource ids on ``project``'s live roster, as strings.

    The membership index every inline-authoring surface resolves an owner against
    (ADR-0774 §3). Scoped deliberately: ``Resource`` is a workspace-**global** library
    with no project FK, so resolving against it would let a value authored on one
    project bind to a person who is a member of none of the caller's — the
    reach-across-projects hole ``data-interchange.spec.md`` §5.3 exists to close.

    ``.active()`` (#3572) so a deactivated person cannot be bound as an owner by an
    ``@mention`` or an import column: they are off the roster, and an authoring
    surface that still resolved them would re-create the very membership the
    deactivation removed.
    """
    return {
        str(rid)
        for rid in ProjectResource.objects.active()
        .filter(project=project)
        .values_list("resource_id", flat=True)
    }


def task_is_summary(task: Task) -> bool:
    """True when ``task`` has at least one live structural descendant.

    A summary task rolls up from its children, so a direct resource assignment on it
    creates ambiguous scheduling semantics (ADR-0024). Shared by every assignment write
    path so the rule is enforced identically wherever an assignment is authored.

    Tests descendancy with the ltree ``<path>.*{1}`` lquery against the GiST index on
    ``projects_task.wbs_path`` rather than loading children — the question is only
    "does one exist", and this stays O(index seek) on a deep WBS.
    """
    from django.db import connection

    if not task.wbs_path:
        return False
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT EXISTS("
            "  SELECT 1 FROM projects_task c"
            "  WHERE c.project_id = %s"
            "    AND c.is_deleted = false"
            "    AND c.id != %s"
            "    AND c.wbs_path IS NOT NULL"
            "    AND c.wbs_path ~ (%s || '.*{1}')::lquery"
            ")",
            [task.project_id, task.pk, str(task.wbs_path)],
        )
        return bool(cursor.fetchone()[0])


def record_assignment_event(
    *,
    task_id: Any,
    event_type: str,
    resource: Resource,
    actor: Any,
    units_from: Decimal | None = None,
    units_to: Decimal | None = None,
    overage: dict[str, str] | None = None,
) -> None:
    """Write one task-activity audit row for a resource-assignment change (ADR-0394).

    ``TaskResource`` is a through-table with no ``HistoricalRecords`` (like ``RiskTask``),
    so assignment add/remove/re-allocation is recorded in ``TaskActivityEvent`` following
    the ADR-0207 precedent. Written synchronously inside the request transaction so the
    audit row commits or rolls back with the assignment mutation itself — it is a DB row,
    not an external side effect, so (unlike the board broadcast) it is not deferred to
    ``transaction.on_commit``. ``actor`` is the acting member; callers on a request path
    always have one, and a system path (an import) records its own provenance instead of
    calling this with a null actor.

    ``units`` carries the allocation: a single value for add/remove, or a
    ``{"from", "to"}`` delta for ``assignee_units_changed`` (mirroring the
    ``cpm_recalculated`` date-delta shape). Decimals are stringified so the JSON detail
    is exact and stable.

    ``overage`` is ``{"week", "reason"}`` when the actor saved over the person's ceiling
    and said why; the key is absent otherwise. The feed drops it for readers below
    Resource Manager, because it says something about the person's whole workload.
    """
    build_assignment_event(
        task_id=task_id,
        event_type=event_type,
        resource=resource,
        actor=actor,
        units_from=units_from,
        units_to=units_to,
        overage=overage,
    ).save()


def build_assignment_event(
    *,
    task_id: Any,
    event_type: str,
    resource: Resource,
    actor: Any,
    units_from: Decimal | None = None,
    units_to: Decimal | None = None,
    overage: dict[str, str] | None = None,
) -> TaskActivityEvent:
    """Build — but do not save — the audit row :func:`record_assignment_event` writes.

    The batched counterpart of that helper: :func:`apply_task_owners` accumulates the
    rows a whole inline-``owners`` payload earns and writes them with one
    ``bulk_create`` instead of one INSERT per owner. Both paths build the ``detail``
    payload here so the two spellings of the same audit row cannot drift.

    ``TaskActivityEvent`` is a plain ``models.Model`` with no signal receivers and no
    ``server_version``, so ``bulk_create`` loses nothing ``save()`` provided.
    ``created_at`` is ``auto_now_add``, which ``bulk_create`` still honors — the insert
    compiler calls ``Field.pre_save`` per object, in list order, exactly as the
    per-row loop did.
    """
    detail: dict[str, object] = {
        "resource_id": str(resource.pk),
        "resource_name": resource.name,
    }
    if event_type == TaskActivityEventType.ASSIGNEE_UNITS_CHANGED:
        detail["units"] = {
            "from": str(units_from) if units_from is not None else None,
            "to": str(units_to) if units_to is not None else None,
        }
    else:
        detail["units"] = str(units_to) if units_to is not None else None
    if overage is not None:
        detail["overage"] = overage
    return TaskActivityEvent(task_id=task_id, actor=actor, event_type=event_type, detail=detail)


def resolve_task_assignee(
    task: Task, *, removed_user_id: Any = None, added_user_id: Any = None
) -> Any:
    """The user id ``task.assignee`` should hold after an assignment change (#5366).

    Returns the current id unless the change made it stale or filled an empty one.
    The replacement is the added person when eligible, else the first remaining
    assignment by ``(resource name, resource pk)``; ``None`` when nobody qualifies.
    Eligible means an active account with a live membership on the project, the
    same rule a ``PATCH`` of the field applies (#5003), on an active resource.
    On a summary task a stale assignee is only cleared, never filled or moved: a
    ``PATCH`` refuses to assign a phase (``assignee_on_phase``), so this must too.
    """
    current = task.assignee_id
    rows = TaskResource.objects.filter(task=task)
    stale = (
        current is not None
        and current == removed_user_id
        and not rows.filter(resource__user_id=current).exists()
    )
    if not stale and not (current is None and added_user_id is not None):
        return current
    if task_is_summary(task):
        return None if stale else current
    members = ProjectMembership.objects.filter(
        project_id=task.project_id,
        project__is_deleted=False,
        is_deleted=False,
        user__is_active=True,
    ).values("user_id")
    candidates = list(
        TaskResource.objects.active()
        .filter(task=task, resource__user_id__in=members)
        .order_by("resource__name", "resource_id")
        .values_list("resource__user_id", flat=True)
    )
    if added_user_id in candidates:
        return added_user_id
    return candidates[0] if candidates else None


class _OwnerWritePlan(NamedTuple):
    """Everything one inline-``owners`` payload resolves to, before anything is written.

    ``written`` is the return value of :func:`apply_task_owners` (rows in input order);
    ``upserts`` is the de-duplicated set of rows the INSERT actually has to carry;
    ``audit`` and ``events`` are the audit rows and board events the payload earns.
    """

    written: list[TaskResource]
    upserts: list[TaskResource]
    audit: list[TaskActivityEvent]
    events: list[tuple[str, str]]


def _plan_owner_writes(task: Task, owners: list[dict[str, object]], actor: Any) -> _OwnerWritePlan:
    """Resolve ``owners`` against a single read of the task's existing assignment rows.

    Replaces the per-owner ``filter(...).first()`` probe *and* the SELECT inside
    ``update_or_create`` with one ``resource_id__in`` read, then replays the payload
    entry by entry against an in-memory view of that row set. The replay is not
    decoration: a payload naming the same resource twice has to keep producing the
    audit trail the per-row loop produced (an add, then a units delta), not collapse
    into one add at the final allocation.

    A row is queued only when the write actually changes something. Re-committing an
    owner at the same units is not an ownership change and must not read as one, so it
    earns no audit row and no broadcast.
    """
    resources: list[Resource] = []
    for owner in owners:
        resource = owner["resource"]
        assert isinstance(resource, Resource)
        resources.append(resource)

    state: dict[Any, TaskResource] = {
        row.resource_id: row
        for row in TaskResource.objects.filter(task=task, resource_id__in={r.pk for r in resources})
    }
    written: list[TaskResource] = []
    upserts: dict[Any, TaskResource] = {}
    audit: list[TaskActivityEvent] = []
    events: list[tuple[str, str]] = []

    for owner, resource in zip(owners, resources, strict=True):
        units = owner.get("units")
        # Quantize to the column's 2dp before writing. Without this the audit row
        # stringifies the caller's literal ("1.0") while the drawer path records the
        # DB-normalized value ("1.00") — two spellings of the same allocation in one
        # activity feed, and a spurious units-changed delta on the next write.
        new_units = (units if isinstance(units, Decimal) else Decimal("1.0")).quantize(
            Decimal("0.01")
        )
        prior = state.get(resource.pk)

        if prior is None:
            # The pk comes from the field's ``uuid4`` default at construction, not from
            # the database, so the board event below can name the row before it exists.
            row = TaskResource(task=task, resource=resource, units=new_units)
            state[resource.pk] = row
            upserts[resource.pk] = row
            written.append(row)
            events.append(("assignment_created", str(row.pk)))
            if actor is not None:
                audit.append(
                    build_assignment_event(
                        task_id=task.pk,
                        event_type=TaskActivityEventType.ASSIGNEE_ADDED,
                        resource=resource,
                        actor=actor,
                        units_to=new_units,
                    )
                )
            continue

        written.append(prior)
        if prior.units == new_units:
            continue
        units_from = prior.units
        prior.units = new_units
        upserts[resource.pk] = prior
        events.append(("assignment_updated", str(prior.pk)))
        if actor is not None:
            audit.append(
                build_assignment_event(
                    task_id=task.pk,
                    event_type=TaskActivityEventType.ASSIGNEE_UNITS_CHANGED,
                    resource=resource,
                    actor=actor,
                    units_from=units_from,
                    units_to=new_units,
                )
            )

    return _OwnerWritePlan(
        written=written, upserts=list(upserts.values()), audit=audit, events=events
    )


def announce_assignment(
    event_type: str, *, assignment_id: str, project_id: str, task_id: str, resource_id: str
) -> None:
    """``resource.assigned`` / ``resource.unassigned`` webhook (ADR-1687). Ids only.

    Call from ``transaction.on_commit``.
    """
    from trueppm_api.apps.projects.views import _dispatch_webhooks

    _dispatch_webhooks(
        project_id,
        event_type,
        {"id": assignment_id, "project": project_id, "task": task_id, "resource": resource_id},
    )


def assignment_units(task_ids: Collection[Any], *, lock: bool = False) -> dict[str, dict[str, str]]:
    """Current assignments of ``task_ids`` as ``{task id: {resource id: units}}``.

    Units are strings at the column's own scale, so two reads compare exactly and the
    result can be stored as JSON. ``lock`` holds the rows until the transaction ends, for
    a caller about to write units back; take the task rows' locks first (see
    :func:`lock_assignment_tasks`).
    """
    if not task_ids:
        return {}
    held: dict[str, dict[str, str]] = {}
    rows = TaskResource.objects.filter(task_id__in=list(task_ids)).order_by("pk")
    if lock:
        rows = rows.select_for_update(of=("self",))
    for task_id, resource_id, units in rows.values_list("task_id", "resource_id", "units"):
        held.setdefault(str(task_id), {})[str(resource_id)] = str(units)
    return held


def lock_assignment_tasks(task_ids: Collection[Any]) -> None:
    """Lock tasks, in id order, before writing their assignments. Call in a transaction.

    Every batch write locks its tasks first and then writes ``TaskResource`` rows. The
    endpoints that write only assignments go on to lock the task as well, to keep
    ``Task.assignee`` in step, so taking the assignment rows first would let the two
    wait on each other.
    """
    from trueppm_api.apps.projects.models import Task

    list(
        Task.objects.select_for_update(of=("self",))
        .filter(pk__in=list(task_ids))
        .order_by("pk")
        .values_list("pk", flat=True)
    )


def hold_resources(resource_ids: Collection[Any]) -> None:
    """Pin resources until commit, before writing an assignment to them.

    A kind change locks the resource, then refuses if it still has work. The foreign key
    alone would not make it wait for an assignment being written now: Django defers that
    check to COMMIT, so the change would count too early and miss the row. ``KEY SHARE`` is
    the lock the check takes anyway, only sooner. It waits for a kind change and never for
    another assignment, which ``select_for_update`` would.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT 1 FROM resources_resource WHERE id = ANY(%s) ORDER BY id FOR KEY SHARE",
            [sorted({uuid.UUID(str(rid)) for rid in resource_ids})],
        )


def remove_task_owners(task: Task, resource_ids: Collection[Any], *, actor: Any) -> int:
    """Remove assignments from one task — the reverse of :func:`apply_task_owners`.

    Writes the same audit row and webhook ``DELETE /task-resources/{id}/`` does. It sends
    no board event: the caller must already emit a coarser one covering the task. Roster
    rows are left alone, because the person may be on the team for other reasons.
    """
    from django.db import transaction

    rows = list(
        TaskResource.objects.select_related("resource").filter(
            task=task, resource_id__in=list(resource_ids)
        )
    )
    removed = [(str(row.pk), str(row.resource_id)) for row in rows]
    for row in rows:
        record_assignment_event(
            task_id=task.pk,
            event_type=TaskActivityEventType.ASSIGNEE_REMOVED,
            resource=row.resource,
            actor=actor,
            units_to=row.units,
        )
    TaskResource.objects.filter(pk__in=[row.pk for row in rows]).delete()

    def _webhooks(pid: str = str(task.project_id), tid: str = str(task.pk)) -> None:
        for assignment_id, resource_id in removed:
            announce_assignment(
                "resource.unassigned",
                assignment_id=assignment_id,
                project_id=pid,
                task_id=tid,
                resource_id=resource_id,
            )

    if removed:
        transaction.on_commit(_webhooks)
    return len(removed)


def apply_task_owners(
    task: Task, owners: list[dict[str, object]], *, actor: Any = None, broadcast: bool = True
) -> list[TaskResource]:
    """Write inline ``owners`` authored on a task write into ``TaskResource`` rows.

    The single primitive behind every Project Designer authoring surface that says
    "this person owns this row" — the ``@ana`` token, the import Owner column, the
    seeded-landing owner action (ADR-0774, #2718). It exists because the obvious
    implementation, ``Task.assignee``, carries no units: capacity reads count a
    bare-assignee task only as a full-time estimate (ADR-1552), sprint capacity not at
    all, and an assignee with no linked resource adds no load anywhere.

    **Upsert, never replace-set.** Applied through the ``(task, resource)`` unique
    constraint: a resource already assigned has its ``units`` updated, a new one is
    added, and anyone *not* named is left alone. ``@ana`` means "Ana owns this", not
    "Ana is now the only person here" — a replace-set would let one token edit silently
    delete a co-assignee written by somebody else. Removal stays on
    ``DELETE /task-resources/{id}/``.

    Each assigned resource is auto-rostered (#241) so an owner can never be assigned
    work yet be invisible in Team → Roster, Allocation, and Heatmap.

    **Parity with ``TaskResourceViewSet`` is the point of doing all of this here.** An
    assignment authored inline must be indistinguishable, downstream, from one made in
    the task drawer — so this also writes the ADR-0394 audit row and fires the
    ``assignment_*`` board event. Both matter for concrete reasons:

    - Without the audit row, an owner set by token is missing from the task activity
      feed while the same assignment made in the drawer appears — a plan whose ownership
      history depends on which affordance was used.
    - Without the broadcast, `task_updated` alone would reach other clients. That
      invalidates task queries but **not** the allocation timeline or the heat map,
      which `useProjectWebSocket` refreshes on `assignment_*` only — so a colleague
      watching capacity would keep seeing a stale zero, which is this issue's original
      complaint reappearing over the wire.

    The broadcast is deferred with ``transaction.on_commit`` (it is an external side
    effect that must not fire for a rolled-back write); the audit row is not (it is a DB
    row that must commit or roll back with the assignment).

    **In-transaction cost is constant in the number of owners, not linear (#3575).** At
    most six statements for any payload size: one read of the task's existing
    assignment rows, one hold on the resources being assigned, one upsert of the rows
    that changed, one read of the roster, one insert of the missing roster rows, one
    insert of the audit rows. The previous
    per-owner loop cost roughly six statements *each* (a redundant ``.first()`` probe
    whose only job was to read ``prior.units``, ``update_or_create``'s savepoint +
    ``SELECT … FOR UPDATE`` + write, a ``get_or_create`` roster probe, and an audit
    INSERT), so a 50-row bulk paste with two owners apiece opened ~750 statements inside
    one atomic block.

    Read that claim narrowly: it is about the statements *inside the transaction*, which
    is where the cost mattered. Two things downstream stay linear in the payload and are
    unchanged by this — the audit rows (N rows, but in one INSERT) and the post-commit
    fanout, which is still one ``broadcast_board_event`` per changed row. Batching that
    fanout would need a new frozen event type and a client handler, so it is separate
    work, not a claim this function makes.

    **Why an upsert rather than the row lock it replaces.** ``update_or_create`` took a
    ``SELECT … FOR UPDATE`` on the assignment row; ``bulk_create(update_conflicts=True)``
    takes none, and instead issues ``INSERT … ON CONFLICT (task_id, resource_id) DO
    UPDATE SET units``, resolved against ``uniq_task_resource_task_resource``. That is
    the same last-writer-wins outcome the lock produced — two concurrent requests
    naming the same owner serialize on the unique index inside the database and both
    commit, rather than one raising ``IntegrityError`` — but it survives being batched,
    which a per-row lock does not.

    Two behavioral differences follow, both confined to the losing side of a genuine
    concurrent add of the *same* owner to the *same* task, and both accepted:

    * The loser's in-memory row keeps the pk it generated rather than the winner's, so
      its ``assignment_created`` event names an id the database discarded. Inert — every
      ``assignment_*`` handler on the client acts on the payload's ``task_id`` (it
      reads that task's row back) and never on the assignment id, and all three
      callers discard this function's return value.
    * The loser records a second ``assignee_added`` audit row. Under the old lock its
      ``get_or_create`` caught the ``IntegrityError``, re-read the row and returned
      ``created=False``, and because ``prior`` was still ``None`` from the probe *before*
      it, the loser recorded nothing at all. Both writers now read ``prior is None`` and
      both write an add, so the activity feed can show one person added twice. Reading
      that back off the database to suppress it would cost the query the batching exists
      to remove, for a duplicate line in an append-only feed; a lost audit row would have
      been the worse trade.

    Args:
        task: The task being authored. Must already be saved.
        owners: Validated ``[{"resource": Resource, "units": Decimal}, ...]``. The
            caller (``TaskSerializer._resolve_owners``) is responsible for having
            scoped every resource to ``task.project``'s roster.
        actor: The acting user, for the audit row. ``None`` skips it — correct for a
            system path such as an import, which records its own provenance.
        broadcast: Emit the ``assignment_*`` board events. Pass ``False`` only when the
            caller already emits a coarser event covering the same rows — the recurring
            occurrence sweep (#2902) writes many tasks per project per run and
            deliberately emits one bulk ``tasks_bulk_mutated`` per project instead of one
            event per row. The client answers the bulk event by refetching the whole
            task list, which covers every row the per-assignment events would have
            read back, so they would be pure duplicate load. ``TaskSerializer`` (#3643)
            applies the same reasoning to both batch write paths, via
            ``TaskSerializer._owners_broadcast_enabled()``: ``POST /tasks/bulk/``
            (``task_bulk._register_bulk_commit_hooks``) and the mobile sync upload
            (``sync.views.ProjectSyncView._apply_and_record``, coalesced for #809) each
            fire one ``tasks_bulk_mutated`` per request unconditionally covering every
            id the batch touched, so both pass ``False`` here. Do **not** generalize
            this to the plain single-row REST create/PATCH (``TaskViewSet``) — that
            path has no coarser event of its own, so ``assignment_*`` is the only
            WebSocket signal a connected client gets from it.

    Returns:
        The ``TaskResource`` rows written, in input order.
    """
    from django.db import transaction

    if not owners:
        return []

    plan = _plan_owner_writes(task, owners, actor)

    if plan.upserts:
        hold_resources([row.resource_id for row in plan.upserts])
        # One statement for new rows and re-allocations alike. ``TaskResource`` is a
        # plain ``models.Model`` — no ``server_version``, no ``HistoricalRecords``, and
        # no signal receiver anywhere in the codebase — so bypassing ``save()`` here
        # bypasses nothing that ``save()`` was doing.
        TaskResource.objects.bulk_create(
            plan.upserts,
            update_conflicts=True,
            update_fields=["units"],
            unique_fields=["task", "resource"],
        )

    # Rostered from ``written``, not ``upserts``: a re-write at unchanged units still
    # has to guarantee the roster row, exactly as the per-owner ``get_or_create`` did.
    # ``task.project_id`` rather than ``task.project`` so the count stays constant even
    # when the caller's Task has no Project in its FK cache.
    ensure_project_resources(task.project_id, [row.resource_id for row in plan.written])

    if plan.audit:
        TaskActivityEvent.objects.bulk_create(plan.audit)

    written = plan.written
    events = plan.events

    # Independent of ``broadcast``: that flag only dedupes WebSocket traffic.
    resource_by_id = {str(row.pk): str(row.resource_id) for row in plan.upserts}
    added = [(aid, resource_by_id[aid]) for kind, aid in events if kind == "assignment_created"]
    if added:

        def _webhooks(pid: str = str(task.project_id), tid: str = str(task.pk)) -> None:
            for assignment_id, resource_id in added:
                announce_assignment(
                    "resource.assigned",
                    assignment_id=assignment_id,
                    project_id=pid,
                    task_id=tid,
                    resource_id=resource_id,
                )

        transaction.on_commit(_webhooks)

    if events and broadcast:
        project_id = str(task.project_id)
        task_id = str(task.pk)

        def _broadcast() -> None:
            from trueppm_api.apps.sync.broadcast import broadcast_board_event

            for event_type, assignment_id in events:
                broadcast_board_event(
                    project_id, event_type, {"id": assignment_id, "task_id": task_id}
                )

        transaction.on_commit(_broadcast)

    return written


def _rate_scope_project_ids(resource: Resource) -> list[Any]:
    """Projects whose cost a change to ``resource``'s rate can move (ADR-1324 §5).

    Every project where the resource's person logged time, plus every project where
    the resource is assigned to a live task (its rate decides ``cost_computable``
    there even before anyone logs an hour). Deleted projects are excluded.
    """
    from trueppm_api.apps.projects.cost import unambiguous_emails
    from trueppm_api.apps.timetracking.models import TimeEntry

    ids: set[Any] = set(
        TaskResource.objects.active()
        .filter(resource=resource, task__is_deleted=False)
        .values_list("task__project_id", flat=True)
        .distinct()
    )
    if resource.user_id is not None:
        loggers = TimeEntry.objects.filter(user_id=resource.user_id, is_deleted=False)
    elif resource.email and unambiguous_emails([resource.email]):
        # The email fallback ``project_cost_facts`` applies to a resource with no
        # user link (ADR-1324 §2): its rate prices that person's hours, so their
        # projects are in scope too. Same rule as the fallback: exactly one account
        # holds the email, and that account has no linked resource of its own.
        loggers = TimeEntry.objects.filter(
            user__email__iexact=resource.email,
            user__resources__isnull=True,
            is_deleted=False,
        )
    else:
        loggers = TimeEntry.objects.none()
    # Non-project time has no task and prices no project, so it scopes nothing. The filter
    # is a guard: it keeps a None id out of ``ids`` (the Project lookup would drop it anyway).
    loggers = loggers.filter(task__isnull=False)
    ids |= set(loggers.values_list("task__project_id", flat=True).distinct())
    return list(
        Project.objects.filter(id__in=ids, is_deleted=False)
        .order_by("name", "id")
        .values_list("id", flat=True)
    )


def set_resource_rate(
    resource: Resource,
    rate: Decimal | None,
    *,
    actor: Any,
    dry_run: bool,
    include_projects: bool,
) -> dict[str, Any]:
    """Preview or apply a resource's hourly rate; return the re-cost (ADR-1324 §5).

    The ONE write path for ``Resource.cost_rate`` and the one source of the preview,
    so #4810's "the preview equals the server's re-cost result" is a property of the
    code rather than a promise: ``dry_run=True`` computes "after" by passing the
    proposed rate as an override to :func:`project_cost_facts`; ``dry_run=False``
    saves, writes the audit row, and recomputes "after" from the database. Both
    return the same shape. Changing a rate re-costs every past entry — there is one
    current rate and no history (enterprise#45 owns rate cards).

    ``include_projects`` has no default on purpose: the per-project rows name each
    project and its whole labor cost, so only a workspace admin may get them. A Rate
    editor gets this resource's totals and no ``projects`` key (ADR-1462 §5).

    No broadcast: the rate is not board state, and every cost read recomputes on GET.
    An unchanged rate saves nothing and writes no audit row.

    Only people are costed, so a non-human resource is refused, preview included: a
    preview of a save that cannot happen would be a figure with no meaning.
    """
    from django.db import transaction
    from django.utils import timezone

    from trueppm_api.apps.projects.cost import money, project_cost_facts
    from trueppm_api.apps.workspace.models import AuditEventType, Workspace
    from trueppm_api.apps.workspace.services import record_audit_event

    with transaction.atomic():
        if not dry_run:
            resource = Resource.objects.select_for_update().get(pk=resource.pk)
        if resource.resource_kind != ResourceKind.PERSON:
            raise ResourceNotAPerson(
                "Only people are costed. This resource is not a person.",
                code="resource_not_costed",
                status=409,
            )
        before_rate = resource.cost_rate
        project_ids = _rate_scope_project_ids(resource)
        before = project_cost_facts(project_ids)
        if dry_run:
            after = project_cost_facts(project_ids, rate_overrides={resource.pk: rate})
        else:
            if before_rate != rate:
                resource.cost_rate = rate
                resource.save()
                record_audit_event(
                    event_type=AuditEventType.RESOURCE_RATE_CHANGED,
                    actor=actor,
                    target_type="resource",
                    target_id=resource.pk,
                    target_label=resource.name,
                    metadata={
                        "cost_rate_before": None if before_rate is None else str(before_rate),
                        "cost_rate_after": None if rate is None else str(rate),
                        "projects_recosted": len(project_ids),
                    },
                )
            after = project_cost_facts(project_ids)

    names = dict(Project.objects.filter(id__in=project_ids).values_list("id", "name"))
    projects: list[dict[str, Any]] = []
    total_minutes = 0
    total_delta = Decimal("0.00")
    for pid in project_ids:
        b, a = before[pid], after[pid]
        minutes = sum(ln.minutes for ln in a.lines if ln.resource_id == resource.pk)
        total_minutes += minutes
        delta = a.actual - b.actual
        total_delta += delta
        projects.append(
            {
                "project_id": str(pid),
                "name": names.get(pid, ""),
                "hours": money(Decimal(minutes) / 60),
                "actual_before": b.actual,
                "actual_after": a.actual,
                "delta": delta,
                "cost_computable_before": b.cost_computable,
                "cost_computable_after": a.cost_computable,
            }
        )
    # Counted as if the change were saved, so the preview and the save agree.
    still_unrated = Resource.objects.filter(
        is_deleted=False, cost_rate__isnull=True, resource_kind=ResourceKind.PERSON
    ).exclude(pk=resource.pk)
    missing_after = still_unrated.count() + int(rate is None and not resource.is_deleted)
    result: dict[str, Any] = {
        "resource_id": str(resource.pk),
        "currency": Workspace.load().currency,
        "cost_rate_before": before_rate,
        "cost_rate_after": rate,
        "dry_run": dry_run,
        "as_of": timezone.now(),
        "total_hours": money(Decimal(total_minutes) / 60),
        "total_delta": total_delta,
        "missing_rate_count_after": missing_after,
    }
    if include_projects:
        result["projects"] = projects
    return result


class ResourceLinkRefused(Exception):
    """A link-user request the rules refuse (#5237); carries the HTTP answer."""

    def __init__(self, detail: str, *, code: str, status: int) -> None:
        super().__init__(detail)
        self.detail = detail
        self.code = code
        self.status = status


class ResourceNotAPerson(ResourceLinkRefused):
    """A write that only a person's resource can take; same HTTP answer shape."""


def _user_label(user: Any) -> str:
    full = (user.get_full_name() or "").strip()
    return full or user.email or user.username


def set_resource_user(resource: Resource, user_id: int | None, *, actor: Any) -> Resource:
    """Link ``resource`` to the account ``user_id``, or unlink it when ``None`` (#5237).

    The one write path for ``Resource.user``, which is the sole identity test behind
    ``is_me``, the Board "My tasks" filter and ``?mine=true`` (#3665). Rules:

    * The target must be an active account that is not a deactivated workspace member:
      linking work to an account that cannot sign in makes it nobody's.
    * One resource per account. A second linked resource would make "My tasks" the
      union of two catalog rows and split one person's load across two capacity rows,
      so a user who already has a linked resource — live or deactivated, since restore
      brings a deactivated one back with its link — is refused with ``409`` naming it.
      There is no unique constraint behind this (pre-#3665 data may already hold
      duplicates, and a constraint on a populated table needs a repair first), so the
      check runs under a row lock on the target ``auth_user`` row: two concurrent
      links of the same account serialize on that lock and the second sees the first.
    * The resource must be a person. The link makes the account the assignee of the
      resource's tasks and lets it log time, neither of which a machine does.
    * An unchanged link saves nothing and writes no audit row. A change writes one
      ``resource_user_linked`` / ``resource_user_unlinked`` row carrying the previous
      account, so a re-point is traceable.

    No broadcast: the link changes ``is_me`` for at most two accounts and no shared
    board state; every read recomputes it on GET (the same reasoning as the rate).
    """
    from django.contrib.auth import get_user_model
    from django.db import transaction

    from trueppm_api.apps.workspace.models import (
        AuditEventType,
        MemberStatus,
        WorkspaceMembership,
    )
    from trueppm_api.apps.workspace.services import record_audit_event

    user_model = get_user_model()
    with transaction.atomic():
        target = None
        if user_id is not None:
            target = user_model.objects.select_for_update().filter(pk=user_id).first()
            if target is None or not target.is_active:
                raise ResourceLinkRefused(
                    "No active user with that id.", code="user_not_found", status=400
                )
            if WorkspaceMembership.objects.filter(
                user_id=target.pk, status=MemberStatus.DEACTIVATED
            ).exists():
                raise ResourceLinkRefused(
                    "That user is deactivated in this workspace.",
                    code="user_deactivated",
                    status=400,
                )
        resource = Resource.objects.select_for_update().get(pk=resource.pk)
        if target is not None and resource.resource_kind != ResourceKind.PERSON:
            raise ResourceNotAPerson(
                "Only a person can be linked to a user account. This resource is not a person.",
                code="resource_not_a_person",
                status=409,
            )
        previous_id = resource.user_id
        if previous_id == user_id:
            return resource
        if target is not None:
            other = (
                Resource.objects.filter(user_id=target.pk)
                .exclude(pk=resource.pk)
                .order_by("name")
                .first()
            )
            if other is not None:
                raise ResourceLinkRefused(
                    f"{_user_label(target)} is already linked to the resource "
                    f'"{other.name}". Unlink that resource first.',
                    code="user_already_linked",
                    status=409,
                )
        previous = user_model.objects.filter(pk=previous_id).first() if previous_id else None
        resource.user = target
        resource.save()
        metadata: dict[str, Any] = {
            "previous_user_id": previous_id,
            "previous_user_label": _user_label(previous) if previous is not None else "",
        }
        if target is not None:
            metadata["user_id"] = target.pk
            metadata["user_label"] = _user_label(target)
        record_audit_event(
            event_type=(
                AuditEventType.RESOURCE_USER_LINKED
                if target is not None
                else AuditEventType.RESOURCE_USER_UNLINKED
            ),
            actor=actor,
            target_type="resource",
            target_id=resource.pk,
            target_label=resource.name,
            metadata=metadata,
        )
    return resource
