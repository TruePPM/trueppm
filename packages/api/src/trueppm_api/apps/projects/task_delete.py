"""The delete receipt, its undo token, and the restore both of them lead to (ADR-1719).

Every task delete a person makes (``DELETE /tasks/{id}/``, the delete ops of
``POST /projects/{pk}/tasks/bulk/``) answers with a receipt built here, so no client
has to work out what a delete took with it. The receipt's ``undo_token`` is a signed
statement of what that delete did, not a database row: it expires after a minute, it
is worth nothing without the same permission the delete needed, and the Trash is the
durable way back.
"""

from __future__ import annotations

import dataclasses
import datetime
from collections.abc import Iterable
from typing import Any

from django.conf import settings
from django.core import signing
from django.db.models import Q
from django.utils import timezone

from trueppm_api.apps.projects.models import (
    DeletedRows,
    Dependency,
    Task,
    TaskType,
    live_task_synced_children,
    task_subtrees,
)

#: How long an ``undo_token`` still means "undo". The toast shows for 10 s but stays
#: while hovered, and Ctrl/Cmd+Z works after it leaves, so the server's window is wider.
UNDO_WINDOW = datetime.timedelta(seconds=60)

_TOKEN_SALT = "trueppm.projects.task-delete-undo"

INVALID_UNDO_TOKEN = "invalid_undo_token"
RESTORE_UNAVAILABLE = "restore_unavailable"


def tombstone_retention_days() -> int | None:
    """How long Trash keeps a deleted task, or ``None`` when nothing is purged.

    Read straight from the setting the nightly reaper enforces (ADR-0689), so the
    number shown is the one that decides when the row disappears.
    """
    days = getattr(settings, "TRUEPPM_TOMBSTONE_RETENTION_DAYS", 90)
    return days if isinstance(days, int) and days > 0 else None


class InvalidUndoToken(Exception):
    """The token was not issued by this server, was altered, or belongs to someone else."""


@dataclasses.dataclass(frozen=True)
class UndoToken:
    """What one delete did, as its signed token states it."""

    project_id: str
    user_id: str
    #: ``(task id, deleted_version)`` per restore root. The version ties the token to
    #: one delete: a row restored and deleted again since is no longer that delete's.
    roots: list[tuple[str, int]]
    scope_change_ids: list[str]
    expires_at: datetime.datetime
    #: Every other row the delete took, with the same version rule as ``roots``. The
    #: Trash cannot tell these from what was deleted earlier under the same root.
    cascaded: list[tuple[str, int]] = dataclasses.field(default_factory=list)
    links: list[tuple[str, int]] = dataclasses.field(default_factory=list)
    #: Links, relations, recurrence rules and suggested assignees, by model label.
    synced_children: dict[str, list[str]] = dataclasses.field(default_factory=dict)

    @property
    def expired(self) -> bool:
        return timezone.now() >= self.expires_at

    def dumps(self) -> str:
        return signing.dumps(
            {
                "p": self.project_id,
                "u": self.user_id,
                "r": self.roots,
                "s": self.scope_change_ids,
                "c": self.cascaded,
                "l": self.links,
                "k": self.synced_children,
                "x": self.expires_at.timestamp(),
            },
            salt=_TOKEN_SALT,
            compress=True,
        )

    @classmethod
    def loads(cls, raw: Any, *, user: Any) -> UndoToken:
        if not isinstance(raw, str) or not raw:
            raise InvalidUndoToken
        try:
            data = signing.loads(raw, salt=_TOKEN_SALT)
        except signing.BadSignature as exc:
            raise InvalidUndoToken from exc
        token = cls(
            project_id=data["p"],
            user_id=data["u"],
            roots=[(pk, version) for pk, version in data["r"]],
            scope_change_ids=data["s"],
            cascaded=[(pk, version) for pk, version in data["c"]],
            links=[(pk, version) for pk, version in data["l"]],
            synced_children=data["k"],
            expires_at=datetime.datetime.fromtimestamp(data["x"], tz=datetime.UTC),
        )
        if token.user_id != str(user.pk):
            raise InvalidUndoToken
        return token

    def undoes(self, tasks: Iterable[Task]) -> bool:
        """Whether restoring ``tasks`` now is this delete's Undo rather than a re-add."""
        versions = dict(self.roots)
        return not self.expired and all(versions.get(str(t.pk)) == t.deleted_version for t in tasks)

    def rows(self) -> DeletedRows:
        """What this delete took and is still in Trash because of it.

        A row restored since, and one restored and deleted again, is left out.
        """

        def still(model: Any, taken: list[tuple[str, int]]) -> frozenset[str]:
            versions = dict(taken)
            found = model.objects.filter(pk__in=list(versions), is_deleted=True)
            return frozenset(
                str(pk)
                for pk, version in found.values_list("pk", "deleted_version")
                if versions[str(pk)] == (version or 0)
            )

        return DeletedRows(
            task_ids=still(Task, [*self.roots, *self.cascaded]),
            link_ids=still(Dependency, self.links),
            synced_children=self.synced_children,
        )


@dataclasses.dataclass(frozen=True)
class DeleteSnapshot:
    """The live rows a delete is about to take, read before it runs."""

    project_id: str
    task_ids: list[Any]
    links: list[dict[str, Any]]
    synced_children: dict[str, list[str]]


def snapshot_before_delete(project_id: Any, tasks: list[Task]) -> DeleteSnapshot | None:
    """Read what deleting ``tasks`` would take: their subtrees and all that hangs off them.

    A fixed number of queries whatever the size of the batch. Call before the first delete: the
    cascade leaves no marker that separates its rows from ones deleted earlier.
    """
    if not tasks:
        return None
    ids = list(task_subtrees(tasks).filter(is_deleted=False).values_list("pk", flat=True))
    links = [
        {
            "id": str(pk),
            "predecessor": str(pred),
            "successor": str(succ),
            "dep_type": dep_type,
        }
        for pk, pred, succ, dep_type in Dependency.objects.filter(
            Q(predecessor__in=ids) | Q(successor__in=ids), is_deleted=False
        )
        .order_by("pk")
        .values_list("pk", "predecessor_id", "successor_id", "dep_type")
    ]
    return DeleteSnapshot(
        project_id=str(project_id),
        task_ids=ids,
        links=links,
        synced_children=live_task_synced_children(ids),
    )


@dataclasses.dataclass(frozen=True)
class _Removed:
    """What one delete turned out to take, in outline order."""

    rows: list[Task]
    #: The receipt's ``deleted`` entry for each of ``rows``.
    deleted: list[dict[str, Any]]
    links: list[dict[str, Any]]
    #: ``deleted_version`` of each of ``links``.
    link_versions: dict[str, int]


def _removed_by(snapshot: DeleteSnapshot) -> _Removed | None:
    """Read back what the delete took, or ``None`` when it took nothing.

    Re-read rather than assumed: a batch op can be refused after the snapshot, and a
    refused row must not be reported as deleted.
    """
    rows = list(
        Task.objects.filter(pk__in=snapshot.task_ids, is_deleted=True)
        .only("id", "name", "type", "wbs_path", "deleted_version")
        .order_by("wbs_path", "pk")
    )
    if not rows:
        return None
    # In path order a parent always precedes its descendants, so one pass over the set
    # of paths already seen decides which rows went with something above them.
    paths = {str(r.wbs_path) for r in rows if r.wbs_path}

    def cascaded(row: Task) -> bool:
        labels = str(row.wbs_path).split(".") if row.wbs_path else []
        return any(".".join(labels[:depth]) in paths for depth in range(1, len(labels)))

    gone_links = (
        {
            str(pk): version or 0
            for pk, version in Dependency.objects.filter(
                pk__in=[link["id"] for link in snapshot.links], is_deleted=True
            ).values_list("pk", "deleted_version")
        }
        if snapshot.links
        else {}
    )
    return _Removed(
        rows=rows,
        deleted=[
            {
                "id": str(r.pk),
                "name": r.name,
                "type": r.type,
                "wbs_path": str(r.wbs_path) if r.wbs_path else "",
                "cascaded": cascaded(r),
            }
            for r in rows
        ],
        links=[link for link in snapshot.links if link["id"] in gone_links],
        link_versions=gone_links,
    )


def build_receipt(
    snapshot: DeleteSnapshot | None, sprint_impact: list[dict[str, Any]], actor: Any
) -> dict[str, Any] | None:
    """Describe what the delete actually removed, or ``None`` when it removed nothing."""
    removed = _removed_by(snapshot) if snapshot is not None else None
    if snapshot is None or removed is None:
        return None
    rows, deleted, gone_links = removed.rows, removed.deleted, removed.link_versions
    roots = [r for r, entry in zip(rows, deleted, strict=True) if not entry["cascaded"]]
    epic_ids = [r.pk for r in rows if r.type == TaskType.EPIC]
    epic_children = (
        [
            str(pk)
            for pk in Task.objects.filter(parent_epic__in=epic_ids, is_deleted=False)
            .order_by("pk")
            .values_list("pk", flat=True)
        ]
        if epic_ids
        else []
    )
    expires_at = timezone.now() + UNDO_WINDOW
    token = UndoToken(
        project_id=snapshot.project_id,
        user_id=str(actor.pk),
        roots=[(str(r.pk), r.deleted_version or 0) for r in roots],
        scope_change_ids=[entry["scope_change_id"] for entry in sprint_impact],
        expires_at=expires_at,
        cascaded=[
            (str(r.pk), r.deleted_version or 0)
            for r, entry in zip(rows, deleted, strict=True)
            if entry["cascaded"]
        ],
        links=list(gone_links.items()),
        # A refused row's children are still live, and a restore only touches tombstones.
        synced_children=snapshot.synced_children,
    )
    return {
        "deleted": deleted,
        "links_removed": removed.links,
        "epic_children": epic_children,
        "sprint_impact": sprint_impact,
        # The engine reruns after commit; the recalculation broadcast carries the result.
        "forecast_change": None,
        "actor": {
            "id": actor.pk,
            "name": actor.get_full_name() or actor.get_username(),
        },
        "retention_days": tombstone_retention_days(),
        "undo_token": token.dumps(),
        "expires_at": expires_at.isoformat(),
    }


def watch_deletes(project_id: Any, tasks: Iterable[Task]) -> DeleteSnapshot | None:
    """Snapshot ``tasks`` for :func:`announce_deletes`, or ``None`` when nobody listens.

    For a delete that answers with no receipt: an undo, an ungroup, a sweep, a sync
    upload. One query on a project with no ``task.deleted`` webhook. Call it before the
    first delete.
    """
    from trueppm_api.apps.projects.views import task_deletes_have_webhooks

    going = list(tasks)
    if not going or not task_deletes_have_webhooks(str(project_id)):
        return None
    return snapshot_before_delete(project_id, going)


def announce_deletes(snapshot: DeleteSnapshot | None, actor: Any) -> None:
    """Send ``task.deleted`` for what was really deleted since ``watch_deletes``.

    Call it once, at the end of the delete's transaction: the delivery rows commit or roll
    back with the delete.
    """
    from trueppm_api.apps.projects.views import _dispatch_webhook_batch

    removed = _removed_by(snapshot) if snapshot is not None else None
    if snapshot is None or removed is None:
        return
    _dispatch_webhook_batch(
        snapshot.project_id,
        "task.deleted",
        _deleted_payloads(removed.deleted, removed.links, snapshot.project_id, _actor_id(actor)),
    )


def _actor_id(actor: Any) -> Any:
    return actor.pk if getattr(actor, "is_authenticated", False) else None


def webhook_payloads(receipt: dict[str, Any], project_id: str) -> list[dict[str, Any]]:
    """The ``task.deleted`` payloads of a delete that has a receipt."""
    return _deleted_payloads(
        receipt["deleted"], receipt["links_removed"], project_id, receipt["actor"]["id"]
    )


def _deleted_payloads(
    deleted: list[dict[str, Any]], links: list[dict[str, Any]], project_id: str, actor_id: Any
) -> list[dict[str, Any]]:
    """One ``task.deleted`` payload per restore root.

    Ids and counts only, like every other task event: names stay behind the REST read.
    A cascaded row is counted on its root and gets no event of its own.
    """
    payloads = {
        d["id"]: {
            "id": d["id"],
            "project": project_id,
            "actor": actor_id,
            "subtree_count": 0,
            "links_removed": [],
        }
        for d in deleted
        if not d["cascaded"]
    }
    root_at = {d["wbs_path"]: d["id"] for d in deleted if not d["cascaded"]}
    root_of = {pk: pk for pk in payloads}
    for d in deleted:
        if d["cascaded"]:
            labels = d["wbs_path"].split(".")
            above = (".".join(labels[:depth]) for depth in range(1, len(labels)))
            root = next(root_at[path] for path in above if path in root_at)
            root_of[d["id"]] = root
            payloads[root]["subtree_count"] += 1
    for link in links:
        # A link between two roots went with both, so each names it.
        for root in {root_of.get(link["predecessor"]), root_of.get(link["successor"])} - {None}:
            payloads[root]["links_removed"].append(link["id"])
    return list(payloads.values())


def restored_payload(task: Task, actor: Any, *, via: str) -> dict[str, Any]:
    """The ``task.restored`` payload for ``task``. Build it while the row is still deleted."""
    return {
        "id": str(task.pk),
        "project": str(task.project_id),
        "actor": _actor_id(actor),
        # Says the task existed before, so a consumer that dropped it on task.deleted
        # does not count it as new work.
        "restored_from": {
            "via": via,
            "deleted_at": task.deleted_at.isoformat() if task.deleted_at else None,
        },
    }
