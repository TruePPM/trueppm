"""Board-level activity feed aggregator (ADR-0160, #325).

A read-only aggregator that joins existing change-history sources into one
time-ordered, board-scoped feed of card mutations. No new model, no migration —
every event already has a durable home:

* ``HistoricalTask`` (django-simple-history on ``Task``) — field changes diffed
  against the same task's immediately-prior row over a curated board-relevant
  allowlist (``task_created`` / ``task_updated`` / ``task_deleted``), plus the
  ``sprint`` delta surfaced as a first-class ``entered_sprint`` / ``exited_sprint``
  / ``moved_sprint`` event (the #325 AC's mid-sprint scope events).
* ``TaskComment`` creates — ``comment_added``.

The feed is built in Python (the ``TaskHistoryView`` precedent paginates a Python
list) but **bounded**: each source is queried for events older than the ``until``
cursor and the lists are merge-sorted by timestamp DESC. Comments are capped at
``OVERFETCH * limit`` rows. Many history rows yield no event (a restore or undo writes
one per task), so history is read in batches until the page is full, the history ends,
or ``_MAX_BATCHES`` is reached. Pagination is keyset-on-timestamp via ``until`` (the client passes
the returned ``next_until`` back) — no offset rebuild, no cursor-on-non-unique-leading
trap. A page that stops early still returns ``next_until``, even when it holds fewer
than ``limit`` events or none. ``HistoricalTask`` diffs pair rows within the fetched
batch and load the remaining prior rows in bulk (no per-row ``prev_record`` query).
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any

from django.contrib.auth import get_user_model
from django.db.models import OuterRef, Q, Subquery
from django.utils import timezone

from trueppm_api.apps.access.models import Role

# layering-ok: one shared vocabulary constant so every history surface withholds in the same word
from trueppm_api.apps.history.diff_policy import HIDDEN_RELATION_DISPLAY

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Project

# Board-relevant Task fields surfaced as field-change deltas. CPM outputs and sync
# internals are already excluded from HistoricalTask; this is a further curation to
# the fields a board reader cares about (not the full per-task drawer history).
# ``sprint`` is deliberately NOT here — a sprint move is its own first-class event.
_BOARD_DIFF_FIELDS: tuple[str, ...] = (
    "name",
    "status",
    "percent_complete",
    "story_points",
    "remaining_points",
    "assignee_id",
)

# Cost/budget delta fields hidden from below-MEMBER readers (ADR-0160 RBAC). There
# are no cost fields on Task yet (intentionally absent until the cost model #73);
# the set is empty today so the gate is a no-op, but it is the live seam the moment
# cost fields land — the AC ("Viewer doesn't see cost-field deltas") is satisfied
# structurally, not deferred.
_COST_FIELDS: frozenset[str] = frozenset()

_TASK_EVENT_TYPES: frozenset[str] = frozenset({"task_created", "task_updated", "task_deleted"})
_SPRINT_EVENT_TYPES: frozenset[str] = frozenset({"entered_sprint", "exited_sprint", "moved_sprint"})
_COMMENT_EVENT_TYPES: frozenset[str] = frozenset({"comment_added"})
EVENT_TYPES: frozenset[str] = _TASK_EVENT_TYPES | _SPRINT_EVENT_TYPES | _COMMENT_EVENT_TYPES

_OVERFETCH = 4  # first batch per source = OVERFETCH * limit
_DEEP_BATCH = 400  # later history batches, once the first one did not fill the page
_MAX_BATCHES = 5  # history batches per request; the cursor carries on from there
DEFAULT_LIMIT = 50
MAX_LIMIT = 100


def _scalar(value: Any) -> str | None:
    return str(value) if value is not None else None


def build_board_activity(
    project: Project,
    *,
    until: datetime | None = None,
    since: datetime | None = None,
    actor_id: Any = None,
    event_types: set[str] | None = None,
    limit: int = DEFAULT_LIMIT,
    role: int | None = None,
    sprint_id: str | None = None,
    to_status: str | None = None,
) -> dict[str, Any]:
    """Build one page of the board activity feed (ADR-0160).

    Args:
        project: the board's project.
        until: keyset cursor — return events strictly older than this (default now).
        since: optional lower time bound (inclusive).
        actor_id: optional filter to one actor (user id).
        event_types: optional set of ``EVENT_TYPES`` to include (default all).
        limit: page size (clamped to ``[1, MAX_LIMIT]``).
        role: the requester's project ``Role`` ordinal — drives cost-field gating
            and account-relation (assignee) withholding below Admin.
        sprint_id: optional sprint scope (ADR-0412, #1946) — narrow to events whose
            task is currently in this sprint OR that reference this sprint directly
            (an entered/exited/moved event whose old-or-new sprint is this one), so a
            removal stays visible in the sprint it left even after the task moves on.
        to_status: optional destination status (#1277) — return only ``task_updated``
            events that moved a card INTO this status. Unlike the other filters it
            is applied in SQL, so paging reaches matches beyond the overfetch
            window. ``until`` is a strict ``<`` cursor, so rows sharing a timestamp
            at a page boundary can still be skipped.

    Returns:
        ``{"results": [event, ...], "next_until": <iso str | None>}`` where each event
        is ``{id, event_type, actor, actor_id, timestamp, task_id, task_name,
        changes: [{field, old, new}], sprint_id, scope_change_status}``
        (``scope_change_status`` is the SprintScopeChange accept-gate status on
        ``entered_sprint`` events, else null). ``next_until`` is the cursor to pass
        back as ``until`` for the next page, or ``None`` when there is nothing older.
        A page may be short or empty and still carry a cursor.
    """
    limit = max(1, min(int(limit), MAX_LIMIT))
    if until is None:
        until = timezone.now()
    wanted = event_types if event_types else EVENT_TYPES
    cap = _OVERFETCH * limit

    def narrow(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # Sprint and actor are applied AFTER the fetch, not in the HistoricalTask
        # query: filtering the source rows would drop the immediately-prior row a diff
        # needs (a change by A diffs against B's save), and could not express the
        # "event references the sprint it *left*" case that keeps a removal visible
        # in the sprint it was pulled from (ADR-0412, #1946).
        if sprint_id is not None:
            found = _filter_by_sprint(found, str(sprint_id))
        if actor_id is not None:
            found = [e for e in found if e["actor_id"] == str(actor_id)]
        return found

    events: list[dict[str, Any]] = []
    # Where a source stopped reading with older rows left. Anything older than this
    # waits for the next page, or it would overtake the unread rows of that source.
    floors: list[datetime] = []
    if to_status is not None:
        if "task_updated" in wanted:
            events = _status_move_events(
                project, until, since, to_status, actor_id, sprint_id, limit, role
            )
    else:
        if wanted & (_TASK_EVENT_TYPES | _SPRINT_EVENT_TYPES):
            events, floor = _history_events(
                project, until, since, wanted, cap, role, narrow, limit + 1
            )
            if floor is not None:
                floors.append(floor)
        if wanted & _COMMENT_EVENT_TYPES:
            comments = _comment_events(project, until, since, cap)
            if len(comments) == cap:
                floors.append(comments[-1]["timestamp"])
            events.extend(narrow(comments))

    resume = max(floors, default=None)
    if resume is not None:
        events = [e for e in events if e["timestamp"] >= resume]

    # Merge-sort DESC by timestamp; the stable id breaks exact-timestamp ties so the
    # ordering is deterministic across requests.
    events.sort(key=lambda e: (e["timestamp"], e["id"]), reverse=True)

    page = events[:limit]
    if len(events) > limit:
        # More rows beyond this page existed in the fetched window — hand the client
        # the oldest returned timestamp to resume from (keyset).
        resume = page[-1]["timestamp"]

    return {
        "results": [_serialize_event(e) for e in page],
        "next_until": resume.isoformat() if resume is not None else None,
    }


def _filter_by_sprint(events: list[dict[str, Any]], sprint_id: str) -> list[dict[str, Any]]:
    """Narrow the feed to one sprint's scope (ADR-0412, #1946).

    An event is in scope when its task is CURRENTLY in ``sprint_id`` (``task.sprint_id``,
    read live in one bulk query — not from the historical row, so the feed tracks where
    a task *is now*) OR the event itself references ``sprint_id`` directly (an
    entered/exited/moved event whose old-or-new sprint is this one). The second clause is
    what keeps a *removal* visible in the sprint it left: an ``exited_sprint`` carries the
    left sprint as its old id even though the task's current sprint is now null/elsewhere.
    """
    task_ids = {e["task_id"] for e in events}
    current = _current_sprint_map(task_ids)
    out: list[dict[str, Any]] = []
    for e in events:
        if current.get(e["task_id"]) == sprint_id or sprint_id in (
            e.get("_old_sprint_id"),
            e.get("_new_sprint_id"),
        ):
            out.append(e)
    return out


def _current_sprint_map(task_ids: set[str]) -> dict[str, str | None]:
    """Map each task id (str) to its CURRENT ``sprint_id`` (str or None), in one query."""
    if not task_ids:
        return {}
    from trueppm_api.apps.projects.models import Task

    return {
        str(pk): (str(sid) if sid is not None else None)
        for pk, sid in Task.objects.filter(pk__in=task_ids).values_list("pk", "sprint_id")
    }


def _history_events(
    project: Project,
    until: datetime,
    since: datetime | None,
    wanted: set[str] | frozenset[str],
    cap: int,
    role: int | None,
    narrow: Callable[[list[dict[str, Any]]], list[dict[str, Any]]],
    need: int,
) -> tuple[list[dict[str, Any]], datetime | None]:
    """Field-change + sprint-transition events from HistoricalTask (bounded batches).

    Returns the events that pass ``narrow`` and, when older rows were left unread,
    the timestamp reading stopped at (else ``None``).
    """
    from trueppm_api.apps.projects.models import Task

    HistoricalTask = Task.history.model

    qs = HistoricalTask.objects.filter(project_id=project.pk, history_date__lt=until)
    if since is not None:
        qs = qs.filter(history_date__gte=since)
    qs = qs.order_by("-history_date", "-history_id")

    events: list[dict[str, Any]] = []
    stopped_at: datetime | None = None
    batch = cap
    page_qs = qs
    for _ in range(_MAX_BATCHES):
        rows = list(page_qs[:batch])
        events.extend(narrow(_events_from_pairs(_pair_with_prior(project, rows), wanted, role)))
        if len(rows) < batch:
            stopped_at = None
            break
        last = rows[-1]
        stopped_at = last.history_date
        if len(events) >= need:
            break
        page_qs = qs.filter(
            Q(history_date__lt=last.history_date)
            | Q(history_date=last.history_date, history_id__lt=last.history_id)
        )
        batch = max(cap, _DEEP_BATCH)
    _attach_scope_change_status(events)
    return events, stopped_at


def _prior_history_id(project: Project) -> Subquery:
    """The ``history_id`` of the row before the outer one, for the same task and project."""
    from trueppm_api.apps.projects.models import Task

    prior = Task.history.model.objects.filter(
        project_id=project.pk, id=OuterRef("id"), history_date__lt=OuterRef("history_date")
    ).order_by("-history_date", "-history_id")
    return Subquery(prior.values("history_id")[:1])


def _pair_with_prior(project: Project, rows: list[Any]) -> list[tuple[Any, Any]]:
    """Pair each row of a newest-first batch with its task's next-older row.

    Most priors are in the batch. Each task's oldest changed row in it needs one from
    further back, loaded for all tasks together so a batch boundary loses no delta.
    """
    from trueppm_api.apps.projects.models import Task

    HistoricalTask = Task.history.model

    by_task: dict[Any, list[Any]] = defaultdict(list)
    for row in rows:
        by_task[row.id].append(row)

    tails = [g[-1].history_id for g in by_task.values() if g[-1].history_type == "~"]
    prior_ids = dict(
        HistoricalTask.objects.filter(history_id__in=tails)
        .annotate(prior_history_id=_prior_history_id(project))
        .values_list("history_id", "prior_history_id")
    )
    older = {
        row.history_id: row
        for row in HistoricalTask.objects.filter(history_id__in=list(prior_ids.values()))
    }
    return [
        (
            rec,
            group[i + 1] if i + 1 < len(group) else older.get(prior_ids.get(rec.history_id)),
        )
        for group in by_task.values()
        for i, rec in enumerate(group)
    ]


def _status_move_events(
    project: Project,
    until: datetime,
    since: datetime | None,
    to_status: str,
    actor_id: Any,
    sprint_id: str | None,
    limit: int,
    role: int | None,
) -> list[dict[str, Any]]:
    """``task_updated`` events that moved a card into ``to_status`` (#1277).

    Every predicate runs in SQL: moves into one status are sparse, so filtering the
    bounded batch ``_history_events`` reads would return empty or short pages and
    end pagination while older matches still exist. The prior row is found per
    candidate by subquery (same project, as the batch diff does), then loaded in one
    query. Returns at most ``limit + 1`` events so the caller can tell there is more.
    """
    from trueppm_api.apps.projects.models import Task

    HistoricalTask = Task.history.model

    prior = _prior_history_id(project)
    prior_status = HistoricalTask.objects.filter(history_id=OuterRef("prior_history_id"))
    qs = (
        HistoricalTask.objects.filter(
            project_id=project.pk,
            history_type="~",
            status=to_status,
            history_date__lt=until,
        )
        .annotate(
            prior_history_id=prior,
            prior_status=Subquery(prior_status.values("status")[:1]),
        )
        .filter(prior_status__isnull=False)
        .exclude(prior_status=to_status)
    )
    if since is not None:
        qs = qs.filter(history_date__gte=since)
    if actor_id is not None:
        # User ids are integers; anything else matches nobody (never a 500).
        raw = str(actor_id)
        if not (raw.isdecimal() and len(raw) < 19):
            return []
        qs = qs.filter(history_user_id=int(raw))
    if sprint_id is not None:
        qs = qs.filter(id__in=Task.objects.filter(sprint_id=sprint_id).values("pk"))

    rows = list(qs.order_by("-history_date", "-history_id")[: limit + 1])
    older = {
        row.history_id: row
        for row in HistoricalTask.objects.filter(history_id__in=[r.prior_history_id for r in rows])
    }
    return _events_from_pairs(
        [(rec, older.get(rec.prior_history_id)) for rec in rows], {"task_updated"}, role
    )


def _events_from_pairs(
    pairs: list[tuple[Any, Any]],
    wanted: set[str] | frozenset[str],
    role: int | None,
) -> list[dict[str, Any]]:
    """Turn ``(row, prior row or None)`` history pairs into feed events."""
    # Resolve the user + sprint references that appear, in two bulk queries.
    # Account relation values (the assignee) follow the project-history policy (#5083):
    # resolved only for Admin+, and never loaded below it. The ACTOR of a change stays
    # visible to every member (ADR-0394), so ``history_user_id`` is always resolved.
    show_people = role is not None and role >= Role.ADMIN
    user_ids = {r.history_user_id for r, _ in pairs if r.history_user_id is not None}
    if show_people:
        user_ids |= {r.assignee_id for r, _ in pairs if r.assignee_id is not None}
    sprint_ids = {r.sprint_id for r, _ in pairs if r.sprint_id is not None}
    user_names = _user_name_map(user_ids)
    sprint_names = _sprint_name_map(sprint_ids)

    hide_cost = role is not None and role < Role.MEMBER
    events: list[dict[str, Any]] = []
    for rec, older in pairs:
        events.extend(
            _events_from_record(
                rec, older, wanted, user_names, sprint_names, hide_cost, show_people
            )
        )
    return events


def _attach_scope_change_status(events: list[dict[str, Any]]) -> None:
    """Enrich ``entered_sprint`` events with the ``SprintScopeChange`` accept-gate status.

    A *post-activation* mid-sprint injection records a ``SprintScopeChange`` (ADR-0102)
    whose ``status`` (``pending``/``accepted``/``rejected``) is the accept-gate outcome for
    the *same* "task entered sprint X" fact the ``HistoricalTask`` sprint delta already
    yields — which is why ADR-0160 sources the event from history (not also
    ``SprintScopeChange``) to avoid double-counting, and deferred surfacing the *status* to
    this enrichment (ADR-0160 Amendment B3, #1264).

    Stamps ``scope_change_status`` onto each ``entered_sprint`` event via **one batched**
    query keyed by ``(task_id, sprint_id)`` — index-covered by ``scope_change_task_sprint_idx``
    — leaving it ``None`` for a pre-activation entry (no scope-change row). The status is not
    cost-gated, so it is Viewer-readable like the rest of the feed. Mutates ``events`` in
    place; a no-op when the batch holds no ``entered_sprint`` event.
    """
    keys = {
        (e["task_id"], e["sprint_id"])
        for e in events
        if e["event_type"] == "entered_sprint" and e.get("sprint_id")
    }
    if not keys:
        return

    from trueppm_api.apps.projects.models import SprintScopeChange

    status_map: dict[tuple[str, str], str] = {}
    # Ordered ascending so the latest row wins on the rare re-injection of one task into the
    # same sprint (multiple rows per (task, sprint)); the cross-product filter overfetches
    # at most distinct-tasks × distinct-sprints rows, but only exact pairs are read back.
    rows = (
        SprintScopeChange.objects.filter(
            task_id__in={k[0] for k in keys},
            sprint_id__in={k[1] for k in keys},
            # A slip row (ADR-1485 D1) is a date decision, not a membership state.
            kind="injection",
        )
        .order_by("added_at")
        .values("task_id", "sprint_id", "status")
    )
    for row in rows:
        status_map[(str(row["task_id"]), str(row["sprint_id"]))] = row["status"]

    for e in events:
        if e["event_type"] == "entered_sprint":
            # entered_sprint always carries a non-null sprint_id (see _sprint_event).
            e["scope_change_status"] = status_map.get((e["task_id"], e["sprint_id"]))


def _events_from_record(
    rec: Any,
    older: Any,
    wanted: set[str] | frozenset[str],
    user_names: dict[Any, str],
    sprint_names: dict[Any, str],
    hide_cost: bool,
    show_people: bool,
) -> list[dict[str, Any]]:
    """Derive the 0..2 board events a single HistoricalTask row contributes."""
    out: list[dict[str, Any]] = []
    actor_id = rec.history_user_id
    base = {
        "actor": user_names.get(actor_id),
        "actor_id": str(actor_id) if actor_id is not None else None,
        "timestamp": rec.history_date,
        "task_id": str(rec.id),
        "task_name": rec.name,
    }

    # django-simple-history history_type: "+" created, "~" changed, "-" deleted.
    if rec.history_type == "+":
        if "task_created" in wanted:
            out.append(
                {
                    **base,
                    "id": f"hist:{rec.history_id}",
                    "event_type": "task_created",
                    "changes": [],
                }
            )
        return out
    if rec.history_type == "-":
        if "task_deleted" in wanted:
            out.append(
                {
                    **base,
                    "id": f"hist:{rec.history_id}",
                    "event_type": "task_deleted",
                    "changes": [],
                }
            )
        return out

    # A "~" (changed) row. With no prior row at all there is nothing to diff.
    if older is None:
        return out

    # Sprint transition is its own first-class event (held out of the field diff).
    if wanted & _SPRINT_EVENT_TYPES:
        sprint_event = _sprint_event(rec, older, base, sprint_names)
        if sprint_event is not None:
            out.append(sprint_event)

    if "task_updated" in wanted:
        changes = _field_changes(rec, older, user_names, hide_cost, show_people)
        if changes:
            out.append(
                {
                    **base,
                    "id": f"hist:{rec.history_id}",
                    "event_type": "task_updated",
                    "changes": changes,
                }
            )
    return out


def _field_changes(
    rec: Any, older: Any, user_names: dict[Any, str], hide_cost: bool, show_people: bool
) -> list[dict[str, Any]]:
    """Board-allowlist field deltas between two HistoricalTask rows.

    The assignee is an account relation, so below Admin it follows the project-history
    policy (#5083): a side that held a value is ``null`` with ``old_display`` /
    ``new_display`` set to :data:`HIDDEN_RELATION_DISPLAY`, an unset side is a bare
    ``null`` — "cleared" and "hidden" stay distinguishable, and the row is kept so the
    reader still learns the field changed.
    """
    changes: list[dict[str, Any]] = []
    for field in _BOARD_DIFF_FIELDS:
        if hide_cost and field in _COST_FIELDS:
            continue
        new_val = getattr(rec, field, None)
        old_val = getattr(older, field, None)
        if new_val == old_val:
            continue
        if field == "assignee_id":
            changes.append(_assignee_change(old_val, new_val, user_names, show_people))
        else:
            changes.append({"field": field, "old": _scalar(old_val), "new": _scalar(new_val)})
    return changes


def _assignee_change(
    old_val: Any, new_val: Any, user_names: dict[Any, str], show_people: bool
) -> dict[str, Any]:
    """The assignee delta, with names withheld when ``show_people`` is false."""
    if show_people:
        return {
            "field": "assignee",
            "old": user_names.get(old_val) if old_val is not None else None,
            "new": user_names.get(new_val) if new_val is not None else None,
        }
    hidden: dict[str, Any] = {"field": "assignee", "old": None, "new": None}
    if old_val is not None:
        hidden["old_display"] = HIDDEN_RELATION_DISPLAY
    if new_val is not None:
        hidden["new_display"] = HIDDEN_RELATION_DISPLAY
    return hidden


def _sprint_event(
    rec: Any, older: Any, base: dict[str, Any], sprint_names: dict[Any, str]
) -> dict[str, Any] | None:
    """An entered/exited/moved-sprint event from a sprint_id delta, or None."""
    new_sprint = rec.sprint_id
    old_sprint = older.sprint_id
    if new_sprint == old_sprint:
        return None
    if old_sprint is None:
        event_type = "entered_sprint"
    elif new_sprint is None:
        event_type = "exited_sprint"
    else:
        event_type = "moved_sprint"
    return {
        **base,
        "id": f"hist:{rec.history_id}:sprint",
        "event_type": event_type,
        "sprint_id": str(new_sprint) if new_sprint is not None else None,
        # Internal (stripped before serialization) — both endpoints of the sprint
        # transition so ``_filter_by_sprint`` can keep a removal visible in the
        # sprint it LEFT (its old id), not just the one it entered (ADR-0412, #1946).
        "_old_sprint_id": str(old_sprint) if old_sprint is not None else None,
        "_new_sprint_id": str(new_sprint) if new_sprint is not None else None,
        "changes": [
            {
                "field": "sprint",
                "old": sprint_names.get(old_sprint) if old_sprint is not None else None,
                "new": sprint_names.get(new_sprint) if new_sprint is not None else None,
            }
        ],
    }


def _comment_events(
    project: Project,
    until: datetime,
    since: datetime | None,
    cap: int,
) -> list[dict[str, Any]]:
    """``comment_added`` events from TaskComment creates (bounded batch)."""
    from trueppm_api.apps.projects.models import TaskComment

    qs = TaskComment.objects.filter(
        task__project_id=project.pk, is_deleted=False, created_at__lt=until
    )
    if since is not None:
        qs = qs.filter(created_at__gte=since)
    rows = list(qs.select_related("author", "task").order_by("-created_at")[:cap])
    return [
        {
            "id": f"comment:{comment.pk}",
            "event_type": "comment_added",
            "actor": comment.author.username if comment.author else None,
            "actor_id": str(comment.author_id) if comment.author_id else None,
            "timestamp": comment.created_at,
            "task_id": str(comment.task_id),
            "task_name": comment.task.name,
            "changes": [],
        }
        for comment in rows
    ]


def _user_name_map(user_ids: set[Any]) -> dict[Any, str]:
    if not user_ids:
        return {}
    user_model = get_user_model()
    return dict(user_model.objects.filter(pk__in=user_ids).values_list("pk", "username"))


def _sprint_name_map(sprint_ids: set[Any]) -> dict[Any, str]:
    if not sprint_ids:
        return {}
    from trueppm_api.apps.projects.models import Sprint

    return dict(Sprint.objects.filter(pk__in=sprint_ids).values_list("pk", "name"))


def _serialize_event(event: dict[str, Any]) -> dict[str, Any]:
    """Stamp the timestamp as an ISO string for the response (kept native for sort).

    Internal ``_``-prefixed keys (e.g. the sprint-transition endpoints used by the
    ``?sprint=`` scope filter) are dropped here — the payload is rendered directly to
    JSON (the response serializer is schema-only), so they must not leak.
    """
    out = {k: v for k, v in event.items() if not k.startswith("_")}
    ts = out["timestamp"]
    out["timestamp"] = ts.isoformat() if isinstance(ts, datetime) else ts
    out.setdefault("sprint_id", None)
    # Present on every row (null off ``entered_sprint``) so the response shape is uniform —
    # same contract as ``sprint_id`` (ADR-0160 Amendment B3, #1264).
    out.setdefault("scope_change_status", None)
    return out
