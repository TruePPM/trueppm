"""Tests for the program backlog (ADR-0069 Erratum, #733 / #737 / #739).

Covers:
- #733 model: defaults, server_version bump, soft-delete tombstone, FK cascade,
  enum validation, sync-readiness (VersionedModel contract).
- #737 endpoints: program-scoped list + item_type/status/tags filters; CRUD
  permission matrix; archive PATCH vs the rejected direct-PULLED PATCH; the
  pull action (happy path, never-a-sprint, RBAC on program + target project,
  cross-program rejection, double-pull idempotency); project-backlog read via
  the existing Task filters; post-delete rollback to PROPOSED; the task.created
  webhook fired on pull and suppressed on a rolled-back pull (#752).
- #739 trigram search: fuzzy match, similarity ordering, combines with filters,
  empty-q no-op, program scoping (no cross-program leakage).
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.commit_moment import commit_project
from trueppm_api.apps.projects.models import (
    BacklogItem,
    BacklogItemStatus,
    BacklogItemType,
    Calendar,
    ChangesetEntry,
    Label,
    LabelColor,
    Program,
    Project,
    ProjectLifecycle,
    Task,
    TaskLabel,
    TaskStatus,
    TaskType,
)

User = get_user_model()

# Deliberate tripwire, not a scaling proof: a pull creates a fresh task, so it has no
# blocker/AC rows whose count could be varied through the API. 30 is the measured cost
# after #1546 (the old bare-Task serialize measured 31), with zero headroom so a new
# per-field query on the pull response fails here and forces a conscious bump.
# +7 since ADR-1477 §2: a pull into a committed plan records one changeset entry.
# +3 since the recompute outbox row is written in the originating transaction: the
# pending-row INSERT runs inside its own savepoint (savepoint, insert, release).
# +1 since ADR-1687: the pull looks up the program webhooks for the status change.
# +1: one membership read before the response prints the pulled task's qualified id.
# +1: the task re-fetch asks whether an availability baseline can apply here (#5536).
_PULL_QUERY_BOUND = 43


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def owner(db: object) -> object:
    """Program OWNER who is deliberately NOT a member of the target project."""
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def member(db: object) -> object:
    """Program MEMBER who is also a MEMBER on the target project (can pull)."""
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def viewer(db: object) -> object:
    return User.objects.create_user(username="viewer", password="pw")


@pytest.fixture
def stranger(db: object) -> object:
    return User.objects.create_user(username="stranger", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def program(owner: object, member: object, viewer: object) -> Program:
    program = Program.objects.create(name="Phase 2")
    ProgramMembership.objects.create(program=program, user=owner, role=Role.OWNER)
    ProgramMembership.objects.create(program=program, user=member, role=Role.MEMBER)
    ProgramMembership.objects.create(program=program, user=viewer, role=Role.VIEWER)
    return program


@pytest.fixture
def project(program: Program, calendar: Calendar, member: object) -> Project:
    project = Project.objects.create(
        name="Build", start_date=date(2026, 4, 1), calendar=calendar, program=program
    )
    # `member` is project MEMBER (can be a pull target); `owner` is intentionally not.
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    return project


def _item(program: Program, **overrides: object) -> BacklogItem:
    kwargs: dict[str, object] = {
        "program": program,
        "title": "Single sign-on",
        "description": "Allow SSO login",
        "item_type": BacklogItemType.FEATURE,
    }
    kwargs.update(overrides)
    return BacklogItem.objects.create(**kwargs)


def _list_payload(resp: object) -> list:
    data = resp.data  # type: ignore[attr-defined]
    return data["results"] if isinstance(data, dict) and "results" in data else data


# ---------------------------------------------------------------------------
# #733 — model
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_model_defaults(program: Program) -> None:
    item = _item(program, item_type=BacklogItemType.TASK)
    assert item.status == BacklogItemStatus.PROPOSED
    assert item.item_type == BacklogItemType.TASK
    assert item.tags == []
    assert item.pulled_task is None
    # INSERT starts server_version at 1 so the sync delta can find it (since=0).
    assert item.server_version == 1


@pytest.mark.django_db
def test_server_version_bumps_on_save(program: Program) -> None:
    item = _item(program)
    first = item.server_version
    item.title = "SSO (revised)"
    item.save()
    item.refresh_from_db()
    assert item.server_version > first


@pytest.mark.django_db
def test_soft_delete_sets_tombstone(program: Program) -> None:
    item = _item(program)
    item.soft_delete()
    item.refresh_from_db()
    assert item.is_deleted is True
    assert item.deleted_version == item.server_version


@pytest.mark.django_db
def test_program_delete_cascades_backlog_items(program: Program) -> None:
    item = _item(program)
    # Memberships PROTECT the program; remove them, then a hard delete cascades
    # the program-owned backlog items (ADR-0070 cascade summary).
    ProgramMembership.objects.filter(program=program).delete()
    program.delete()
    assert not BacklogItem.objects.filter(pk=item.pk).exists()


# ---------------------------------------------------------------------------
# #737 — list + filters
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_list_empty_for_new_program(owner: object, program: Program) -> None:
    resp = _client(owner).get(f"/api/v1/programs/{program.pk}/backlog-items/")
    assert resp.status_code == 200
    assert _list_payload(resp) == []


@pytest.mark.django_db
def test_list_defaults_to_proposed_only(owner: object, program: Program) -> None:
    _item(program, title="Proposed one")
    _item(program, title="Archived one", status=BacklogItemStatus.ARCHIVED)
    resp = _client(owner).get(f"/api/v1/programs/{program.pk}/backlog-items/")
    titles = [i["title"] for i in _list_payload(resp)]
    assert titles == ["Proposed one"]


@pytest.mark.django_db
def test_list_filter_by_item_type_and_status_and_tags(owner: object, program: Program) -> None:
    _item(program, title="Epic A", item_type=BacklogItemType.EPIC, tags=["auth"])
    _item(program, title="Story B", item_type=BacklogItemType.STORY, tags=["ui"])
    base = f"/api/v1/programs/{program.pk}/backlog-items/"

    by_type = _client(owner).get(base, {"item_type": "epic"})
    assert [i["title"] for i in _list_payload(by_type)] == ["Epic A"]

    by_tag = _client(owner).get(base, {"tags": "ui"})
    assert [i["title"] for i in _list_payload(by_tag)] == ["Story B"]

    _item(program, title="Archived", status=BacklogItemStatus.ARCHIVED)
    by_status = _client(owner).get(base, {"status": "archived"})
    assert [i["title"] for i in _list_payload(by_status)] == ["Archived"]


@pytest.mark.django_db
def test_list_scoped_to_program(owner: object, program: Program, calendar: Calendar) -> None:
    other = Program.objects.create(name="Other")
    ProgramMembership.objects.create(program=other, user=owner, role=Role.OWNER)
    _item(program, title="Mine")
    _item(other, title="Theirs")
    resp = _client(owner).get(f"/api/v1/programs/{program.pk}/backlog-items/")
    assert [i["title"] for i in _list_payload(resp)] == ["Mine"]


@pytest.mark.django_db
def test_list_blocks_non_member(stranger: object, program: Program) -> None:
    resp = _client(stranger).get(f"/api/v1/programs/{program.pk}/backlog-items/")
    assert resp.status_code == 403


# ---------------------------------------------------------------------------
# #737 — create / update / delete permission matrix
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_member_can_create_sets_created_by_and_proposed(member: object, program: Program) -> None:
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/",
        {"title": "New feature", "item_type": "feature", "status": "archived"},
        format="json",
    )
    assert resp.status_code == 201
    item = BacklogItem.objects.get(pk=resp.data["id"])
    # status is forced to PROPOSED on create regardless of payload.
    assert item.status == BacklogItemStatus.PROPOSED
    assert item.created_by_id == member.pk  # type: ignore[attr-defined]


@pytest.mark.django_db
def test_viewer_cannot_create(viewer: object, program: Program) -> None:
    resp = _client(viewer).post(
        f"/api/v1/programs/{program.pk}/backlog-items/",
        {"title": "Nope"},
        format="json",
    )
    assert resp.status_code == 403


@pytest.mark.django_db
def test_patch_to_archived_allowed_but_pulled_rejected(member: object, program: Program) -> None:
    item = _item(program)
    url = f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/"

    ok = _client(member).patch(url, {"status": "archived"}, format="json")
    assert ok.status_code == 200
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.ARCHIVED

    bad = _client(member).patch(url, {"status": "pulled"}, format="json")
    assert bad.status_code == 400


@pytest.mark.django_db
def test_destroy_soft_deletes(member: object, program: Program) -> None:
    item = _item(program)
    resp = _client(member).delete(f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/")
    assert resp.status_code == 204
    item.refresh_from_db()
    assert item.is_deleted is True


# ---------------------------------------------------------------------------
# #737 — pull action
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_pull_happy_path_creates_backlog_task(
    member: object, program: Program, project: Project
) -> None:
    item = _item(program, story_points=5)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201

    task = Task.objects.get(pk=resp.data["task"]["id"])
    assert task.project_id == project.pk
    assert task.status == TaskStatus.BACKLOG
    assert task.sprint_id is None  # never lands in a sprint
    assert task.name == item.title
    assert task.notes == item.description
    assert task.story_points == 5

    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PULLED
    assert item.pulled_task_id == task.pk
    assert item.pulled_by_id == member.pk  # type: ignore[attr-defined]
    assert item.pulled_at is not None


@pytest.mark.django_db
def test_pull_fires_task_created_webhook(
    member: object,
    program: Program,
    project: Project,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    """A pull is a real Task-create, so it fires the task.created webhook (#752).

    The service imports ``dispatch_webhooks`` at call time, so patch it on its
    source module; ``django_capture_on_commit_callbacks(execute=True)`` runs the
    deferred ``transaction.on_commit`` dispatch so the mock records the call.
    """
    item = _item(program)
    with (
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as mock_dispatch,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = _client(member).post(
            f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
            {"project_id": str(project.pk)},
            format="json",
        )
    assert resp.status_code == 201
    task_id = resp.data["task"]["id"]

    fired = {c.args[1]: c.args[2] for c in mock_dispatch.call_args_list}
    assert "task.created" in fired, mock_dispatch.call_args_list
    payload = fired["task.created"]
    assert payload["id"] == str(task_id)
    assert payload["project"] == str(project.pk)
    assert payload["status"] == TaskStatus.BACKLOG
    # source distinguishes a pull from a board/schedule/sync create (ADR-0065).
    assert payload["source"] == "backlog_pull"


@pytest.mark.django_db
def test_pull_service_broadcasts_task_created_on_commit(
    member: object,
    program: Program,
    project: Project,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    """The pull service defers a board broadcast so watchers see the item appear.

    The HTTP test above covers the webhook; this pins the service contract
    itself: ``pull_to_project_backlog`` enqueues a
    ``broadcast_board_event(project_id, "task_created", {"id": <task>})`` via
    ``transaction.on_commit`` (the #1359 broadcast-gap guarantee), it fires once,
    and — because it is on_commit — only after the transaction lands. The service
    imports ``broadcast_board_event`` at call time, so patch it on its source
    module.
    """
    from trueppm_api.apps.projects.backlog_services import pull_to_project_backlog

    item = _item(program)
    events: list[tuple[str, dict[str, object]]] = []
    with (
        patch(
            "trueppm_api.apps.sync.broadcast.broadcast_board_event",
            side_effect=lambda _pid, et, payload: events.append((et, payload)),
        ),
        django_capture_on_commit_callbacks(execute=True) as callbacks,
    ):
        task = pull_to_project_backlog(item_id=str(item.pk), project=project, actor=member)
        # Deferred to on_commit: nothing has broadcast yet inside the block.
        assert events == []

    assert callbacks, "expected at least one on_commit callback to be captured"
    assert ("task_created", {"id": str(task.pk)}) in events
    assert [et for et, _ in events].count("task_created") == 1


@pytest.mark.django_db
def test_rejected_pull_fires_no_webhook(
    member: object,
    program: Program,
    calendar: Calendar,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    """A cross-program pull rolls back before commit, so no webhook is delivered."""
    other = Program.objects.create(name="Other")
    ProgramMembership.objects.create(program=other, user=member, role=Role.OWNER)
    other_project = Project.objects.create(
        name="Other build", start_date=date(2026, 4, 1), calendar=calendar, program=other
    )
    ProjectMembership.objects.create(project=other_project, user=member, role=Role.MEMBER)
    item = _item(program)

    with (
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as mock_dispatch,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = _client(member).post(
            f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
            {"project_id": str(other_project.pk)},
            format="json",
        )
    assert resp.status_code == 400
    mock_dispatch.assert_not_called()


@pytest.mark.django_db
def test_pulled_task_is_in_project_backlog_read(
    member: object, program: Program, project: Project
) -> None:
    """The pull target's backlog is the existing Task list (status=BACKLOG, sprint=none)."""
    item = _item(program)
    _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    resp = _client(member).get(
        "/api/v1/tasks/",
        {"project": str(project.pk), "status": "BACKLOG", "sprint": "none"},
    )
    assert resp.status_code == 200
    names = [t["name"] for t in _list_payload(resp)]
    assert item.title in names


# ---------------------------------------------------------------------------
# #1994 — pull wayfinding: serializer exposes the pulled task's project id + name
# so the web "Pulled" row + deep-link survive a reload (not just the optimistic
# in-memory pull).
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_pull_response_carries_project_wayfinding(
    member: object, program: Program, project: Project
) -> None:
    """The pull response's backlog_item names the target project (id + name)."""
    item = _item(program)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    body = resp.data["backlog_item"]
    assert str(body["pulled_task_project_id"]) == str(project.pk)
    assert body["pulled_task_project_name"] == project.name


@pytest.mark.django_db
def test_pulled_item_retains_project_wayfinding_on_reread(
    member: object, program: Program, project: Project
) -> None:
    """A fresh read of a PULLED item still carries the destination (survives reload)."""
    item = _item(program)
    _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    resp = _client(member).get(f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/")
    assert resp.status_code == 200
    assert str(resp.data["pulled_task_project_id"]) == str(project.pk)
    assert resp.data["pulled_task_project_name"] == project.name


@pytest.mark.django_db
def test_proposed_item_has_null_project_wayfinding(member: object, program: Program) -> None:
    """A not-yet-pulled item reports no destination (null, not an error)."""
    item = _item(program)
    resp = _client(member).get(f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/")
    assert resp.status_code == 200
    assert resp.data["pulled_task_project_id"] is None
    assert resp.data["pulled_task_project_name"] is None


@pytest.mark.django_db
def test_pulled_list_wayfinding_is_not_nplus1(
    member: object,
    program: Program,
    project: Project,
    django_assert_max_num_queries: Callable[..., Any],
) -> None:
    """Rendering the destination for many pulled rows stays a fixed query count
    (pulled_task__project is select_related, not a per-row lazy join)."""
    for i in range(4):
        item = _item(program, title=f"Item {i}")
        _client(member).post(
            f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
            {"project_id": str(project.pk)},
            format="json",
        )
    # ?status= (present-but-empty) returns all statuses incl. PULLED rows.
    with django_assert_max_num_queries(12):
        resp = _client(member).get(f"/api/v1/programs/{program.pk}/backlog-items/", {"status": ""})
    assert resp.status_code == 200
    pulled = [r for r in _list_payload(resp) if r["status"] == "pulled"]
    assert len(pulled) == 4
    assert all(r["pulled_task_project_name"] == project.name for r in pulled)


@pytest.mark.django_db
def test_pull_requires_project_membership(
    owner: object, program: Program, project: Project
) -> None:
    # owner has program-write (OWNER) but is NOT a member of the target project.
    item = _item(program)
    resp = _client(owner).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 403
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED


@pytest.mark.django_db
def test_pull_viewer_denied(viewer: object, program: Program, project: Project) -> None:
    item = _item(program)
    resp = _client(viewer).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 403


@pytest.mark.django_db
def test_pull_cross_program_project_rejected(
    member: object, program: Program, calendar: Calendar
) -> None:
    # A project that belongs to a different program must not be a valid target.
    other = Program.objects.create(name="Other")
    ProgramMembership.objects.create(program=other, user=member, role=Role.OWNER)
    other_project = Project.objects.create(
        name="Other build", start_date=date(2026, 4, 1), calendar=calendar, program=other
    )
    ProjectMembership.objects.create(project=other_project, user=member, role=Role.MEMBER)
    item = _item(program)

    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(other_project.pk)},
        format="json",
    )
    assert resp.status_code == 400
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED


@pytest.mark.django_db
def test_pull_missing_project_id(member: object, program: Program) -> None:
    item = _item(program)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {},
        format="json",
    )
    assert resp.status_code == 400


@pytest.mark.django_db
def test_double_pull_is_conflict(member: object, program: Program, project: Project) -> None:
    item = _item(program)
    url = f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/"
    first = _client(member).post(url, {"project_id": str(project.pk)}, format="json")
    assert first.status_code == 201
    second = _client(member).post(url, {"project_id": str(project.pk)}, format="json")
    assert second.status_code == 409
    # Only one Task was created.
    assert Task.objects.filter(project=project, name=item.title).count() == 1


@pytest.mark.django_db
def test_rollback_resets_item_when_pulled_task_deleted(
    member: object, program: Program, project: Project
) -> None:
    item = _item(program)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    task = Task.objects.get(pk=resp.data["task"]["id"])

    # Tasks soft-delete; the post_save receiver restores the item to PROPOSED.
    task.soft_delete()

    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED
    assert item.pulled_task_id is None
    assert item.pulled_at is None


# ---------------------------------------------------------------------------
# #739 — trigram fuzzy search
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_search_finds_near_spelling(owner: object, program: Program) -> None:
    # Single-word titles so the whole-string ``%`` similarity clears pg_trgm's
    # 0.3 threshold for a one-character typo ("authentcation" → "Authentication").
    _item(program, title="Authentication")
    _item(program, title="Reporting")
    resp = _client(owner).get(
        f"/api/v1/programs/{program.pk}/backlog-items/", {"q": "authentcation"}
    )
    assert resp.status_code == 200
    titles = [i["title"] for i in _list_payload(resp)]
    assert "Authentication" in titles
    assert "Reporting" not in titles


@pytest.mark.django_db
def test_search_orders_by_similarity(owner: object, program: Program) -> None:
    _item(program, title="Login")
    _item(program, title="Login flow redesign")
    resp = _client(owner).get(f"/api/v1/programs/{program.pk}/backlog-items/", {"q": "Login"})
    titles = [i["title"] for i in _list_payload(resp)]
    # Exact match ranks ahead of the longer, lower-similarity title.
    assert titles[0] == "Login"


@pytest.mark.django_db
def test_search_combines_with_item_type(owner: object, program: Program) -> None:
    _item(program, title="Billing epic", item_type=BacklogItemType.EPIC)
    _item(program, title="Billing story", item_type=BacklogItemType.STORY)
    resp = _client(owner).get(
        f"/api/v1/programs/{program.pk}/backlog-items/",
        {"q": "Billing", "item_type": "epic"},
    )
    titles = [i["title"] for i in _list_payload(resp)]
    assert titles == ["Billing epic"]


@pytest.mark.django_db
def test_empty_q_is_noop(owner: object, program: Program) -> None:
    _item(program, title="Alpha")
    _item(program, title="Beta")
    resp = _client(owner).get(f"/api/v1/programs/{program.pk}/backlog-items/", {"q": ""})
    assert len(_list_payload(resp)) == 2


@pytest.mark.django_db
def test_search_is_program_scoped(owner: object, program: Program) -> None:
    other = Program.objects.create(name="Other")
    ProgramMembership.objects.create(program=other, user=owner, role=Role.OWNER)
    _item(program, title="Shared widget")
    _item(other, title="Shared widget")
    resp = _client(owner).get(
        f"/api/v1/programs/{program.pk}/backlog-items/", {"q": "Shared widget"}
    )
    assert len(_list_payload(resp)) == 1


# ---------------------------------------------------------------------------
# #1995 — item-type ↔ task-type reconciliation
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("item_type", "expected_task_type"),
    [
        (BacklogItemType.EPIC, TaskType.EPIC),
        (BacklogItemType.STORY, TaskType.STORY),
        (BacklogItemType.TASK, TaskType.TASK),
        (BacklogItemType.BUG, TaskType.BUG),
        (BacklogItemType.SPIKE, TaskType.SPIKE),
        (BacklogItemType.CHORE, TaskType.TECH_DEBT),
        # FEATURE has no dedicated Task analogue → the documented TASK fallback.
        (BacklogItemType.FEATURE, TaskType.TASK),
    ],
)
def test_pull_maps_item_type_to_task_type(
    member: object,
    program: Program,
    project: Project,
    item_type: str,
    expected_task_type: str,
) -> None:
    """A pulled bug/spike/chore keeps its kind instead of collapsing to TASK (#1995)."""
    item = _item(program, item_type=item_type)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    task = Task.objects.get(pk=resp.data["task"]["id"])
    assert task.type == expected_task_type


@pytest.mark.django_db
@pytest.mark.parametrize("item_type", ["bug", "spike", "chore"])
def test_create_accepts_reconciled_item_types(
    member: object, program: Program, item_type: str
) -> None:
    """The create dropdown's dev-vocabulary types are now valid backend choices (#1995)."""
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/",
        {"title": f"A {item_type}", "item_type": item_type},
        format="json",
    )
    assert resp.status_code == 201
    assert BacklogItem.objects.get(pk=resp.data["id"]).item_type == item_type


# ---------------------------------------------------------------------------
# #1991 — story points writable on create
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_create_accepts_story_points(member: object, program: Program) -> None:
    """Story points are set on create (they were writable server-side but never sent)."""
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/",
        {"title": "Estimated", "item_type": "story", "story_points": 8},
        format="json",
    )
    assert resp.status_code == 201
    assert BacklogItem.objects.get(pk=resp.data["id"]).story_points == 8


# ---------------------------------------------------------------------------
# #1992 — tags carried onto the pulled task as labels
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_pull_carries_tags_as_labels(member: object, program: Program, project: Project) -> None:
    """A PO's thematic tags survive the pull as project labels on the new task."""
    item = _item(program, tags=["auth", "mobile"])
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201

    task = Task.objects.get(pk=resp.data["task"]["id"])
    label_names = sorted(task.labels.values_list("name", flat=True))
    assert label_names == ["auth", "mobile"]
    # New labels are project-scoped and take the neutral default palette slot.
    for label in Label.objects.filter(project=project):
        assert label.color == LabelColor.SLATE


@pytest.mark.django_db
def test_pull_coins_a_fresh_label_when_the_tagged_label_was_soft_deleted(
    member: object, program: Program, project: Project
) -> None:
    """#3437: a tombstone must neither be reused nor block coining the tag again."""
    dead = Label.objects.create(project=project, name="auth", is_deleted=True)
    item = _item(program, tags=["auth"])
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201

    task = Task.objects.get(pk=resp.data["task"]["id"])
    attached = list(task.labels.all())
    assert len(attached) == 1
    assert attached[0].pk != dead.pk
    assert attached[0].is_deleted is False


@pytest.mark.django_db
def test_pull_reuses_existing_label_case_insensitively(
    member: object, program: Program, project: Project
) -> None:
    """A tag matching an existing label (any case) reuses it — no near-duplicate."""
    existing = Label.objects.create(project=project, name="Auth", color=LabelColor.TEAL)
    item = _item(program, tags=["auth"])
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201

    task = Task.objects.get(pk=resp.data["task"]["id"])
    assert list(task.labels.all()) == [existing]
    # Reused, not re-coined: still a single "Auth"-ish label in the project, and its
    # curated color is untouched.
    assert Label.objects.filter(project=project).count() == 1
    existing.refresh_from_db()
    assert existing.color == LabelColor.TEAL


@pytest.mark.django_db
def test_two_pulls_sharing_a_tag_coin_one_label(
    member: object, program: Program, project: Project
) -> None:
    """Pulling two items with the same tag into one project reuses the label once."""
    first = _item(program, title="First", tags=["auth"])
    second = _item(program, title="Second", tags=["Auth"])  # different case, same tag
    base = f"/api/v1/programs/{program.pk}/backlog-items"
    r1 = _client(member).post(
        f"{base}/{first.pk}/pull/", {"project_id": str(project.pk)}, format="json"
    )
    r2 = _client(member).post(
        f"{base}/{second.pk}/pull/", {"project_id": str(project.pk)}, format="json"
    )
    assert r1.status_code == 201 and r2.status_code == 201

    # One label total (case-insensitive reuse across pulls), attached to both tasks.
    assert Label.objects.filter(project=project).count() == 1
    label = Label.objects.get(project=project)
    assert {str(pk) for pk in label.tasks.values_list("pk", flat=True)} == {
        str(r1.data["task"]["id"]),
        str(r2.data["task"]["id"]),
    }


@pytest.mark.django_db
def test_pull_with_no_tags_creates_no_labels(
    member: object, program: Program, project: Project
) -> None:
    item = _item(program, tags=[])
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    assert not Label.objects.filter(project=project).exists()
    assert not TaskLabel.objects.filter(task_id=resp.data["task"]["id"]).exists()


@pytest.mark.django_db
def test_pull_broadcasts_label_created_for_new_labels(
    member: object,
    program: Program,
    project: Project,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    """Coining a label from a tag tells open boards via a deferred label_created event."""
    from trueppm_api.apps.projects.backlog_services import pull_to_project_backlog

    item = _item(program, tags=["auth"])
    events: list[tuple[str, dict[str, object]]] = []
    with (
        patch(
            "trueppm_api.apps.sync.broadcast.broadcast_board_event",
            side_effect=lambda _pid, et, payload: events.append((et, payload)),
        ),
        django_capture_on_commit_callbacks(execute=True),
    ):
        pull_to_project_backlog(item_id=str(item.pk), project=project, actor=member)

    label = Label.objects.get(project=project, name="auth")
    assert ("label_created", {"id": str(label.pk)}) in events


# ---------------------------------------------------------------------------
# #2906 — field parity across the pull
# ---------------------------------------------------------------------------
#
# Four fields have now been dropped at this crossing and filed one at a time:
# story points (#1991), tags (#1992), type (#1995) and priority_rank (#2906).
# A fifth point fix is not the lesson. The classification below covers *every*
# concrete BacklogItem field, so adding a field to the model fails
# ``test_every_backlog_item_field_is_classified_for_the_pull`` until someone
# decides whether the pull should carry it — which is the decision that was
# silently skipped four times.

# Content fields: describe the work item, so a pull must carry them. Value is a
# human-readable note on where the value lands on the Task.
_PULL_CARRIES = {
    "title": "Task.name",
    "description": "Task.notes (Task has no description field)",
    "item_type": "Task.type via _ITEM_TYPE_TO_TASK_TYPE",
    "tags": "project Labels via _apply_tags_as_labels",
    "priority_rank": "Task.priority_rank",
    "story_points": "Task.story_points",
}

# Everything else, each with the reason it is deliberately not carried. These are
# sync plumbing, the scope the item is leaving, or provenance of the pull itself.
_PULL_DOES_NOT_CARRY = {
    "id": "the Task is a new row with its own pk",
    "server_version": "VersionedModel sync plumbing, per-row",
    "sync_seq": "VersionedModel sync plumbing, per-row",
    "is_deleted": "soft-delete state of the item, not of the work",
    "deleted_version": "soft-delete plumbing",
    "program": "the scope the item is leaving; the Task is project-scoped",
    "status": "BacklogItem lifecycle (PROPOSED->PULLED); the Task starts at BACKLOG",
    "pulled_task": "provenance of the pull, written by the pull itself",
    "pulled_at": "provenance of the pull",
    "pulled_by": "provenance of the pull",
    "created_by": "row provenance; the Task records its own creator",
    "created_at": "row provenance; the Task gets its own timestamp",
    "updated_at": "row provenance; the Task gets its own timestamp",
}


def test_every_backlog_item_field_is_classified_for_the_pull() -> None:
    """A new BacklogItem field must be explicitly carried or explicitly excluded."""
    concrete = {f.name for f in BacklogItem._meta.get_fields() if getattr(f, "concrete", False)}
    classified = set(_PULL_CARRIES) | set(_PULL_DOES_NOT_CARRY)

    assert concrete - classified == set(), (
        "BacklogItem grew a field that the pull neither carries nor documents as "
        "excluded. Decide which, and add it to _PULL_CARRIES or "
        f"_PULL_DOES_NOT_CARRY: {sorted(concrete - classified)}"
    )
    assert classified - concrete == set(), (
        "These names are classified but are no longer BacklogItem fields; the "
        f"classification has gone stale: {sorted(classified - concrete)}"
    )
    # The overlap would make a field both carried and excluded, silently passing.
    assert set(_PULL_CARRIES) & set(_PULL_DOES_NOT_CARRY) == set()


@pytest.mark.django_db
def test_pull_carries_every_content_field(
    member: object, program: Program, project: Project
) -> None:
    """The positive control behind the classification: each carried field lands."""
    item = _item(
        program,
        title="Rank-carrying story",
        description="Body text that must land in notes",
        item_type=BacklogItemType.BUG,
        tags=["payments", "urgent"],
        priority_rank=30,
        story_points=8,
    )
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201

    task = Task.objects.get(pk=resp.data["task"]["id"])
    assert task.name == "Rank-carrying story"
    assert task.notes == "Body text that must land in notes"
    assert task.type == TaskType.BUG
    assert task.priority_rank == 30
    assert task.story_points == 8
    assert {label.name for label in Label.objects.filter(tasklabel__task=task)} == {
        "payments",
        "urgent",
    }


@pytest.mark.django_db
def test_pull_preserves_relative_intake_order(
    member: object, program: Program, project: Project
) -> None:
    """The property a PO actually loses: order among items pulled from one pool.

    Asserting on ordering rather than the literal integer is what makes this a
    test of the intent (#2906) instead of a restatement of the assignment.
    """
    third = _item(program, title="Third", priority_rank=30)
    first = _item(program, title="First", priority_rank=10)
    second = _item(program, title="Second", priority_rank=20)

    for item in (third, first, second):  # pull order deliberately not rank order
        resp = _client(member).post(
            f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
            {"project_id": str(project.pk)},
            format="json",
        )
        assert resp.status_code == 201

    ranked = Task.objects.filter(project=project, priority_rank__isnull=False).order_by(
        "priority_rank"
    )
    assert [t.name for t in ranked] == ["First", "Second", "Third"]


@pytest.mark.django_db
def test_pull_of_an_unranked_item_leaves_the_rank_null(
    member: object, program: Program, project: Project
) -> None:
    """An unranked pool is valid; carrying must not invent a rank."""
    item = _item(program, title="Unranked")
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    assert Task.objects.get(pk=resp.data["task"]["id"]).priority_rank is None


# ---------------------------------------------------------------------------
# #3354 — the target project's own lifecycle, not just the program's
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_pull_is_refused_when_the_target_project_is_archived(
    member: object, program: Program, project: Project
) -> None:
    """A pull creates a Task, and archived projects take no writes.

    `IsProgramNotClosed` gates the *program*; nothing checked the project's own
    archived flag. `IsProjectNotArchived` cannot cover this route either — the
    target project arrives in the request body, so there is no `project_pk` kwarg
    and `get_object()` returns the `BacklogItem`. Same blind spot as
    `ProjectTemplateViewSet.apply`, same explicit fix.
    """
    item = _item(program, story_points=5)
    project.is_archived = True
    project.save(update_fields=["is_archived"])

    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )

    assert resp.status_code == 403, resp.data
    # Same message-parity pin as the template apply route — and it doubles as the
    # only thing distinguishing this refusal from the role refusal above it, which
    # is also a 403. The comment on the assert claims that ordering; this checks it.
    from trueppm_api.apps.access.permissions import IsProjectNotArchived

    assert resp.data["detail"] == IsProjectNotArchived.message
    assert Task.objects.filter(project=project).count() == 0
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED
    assert item.pulled_task_id is None


@pytest.mark.django_db
def test_pull_service_refuses_an_archived_project_without_a_view(
    member: object, program: Program, project: Project
) -> None:
    """The floor underneath the view — this service already has non-view callers.

    Archived is lifecycle state, a property of the target plan rather than of the
    caller, so it has to hold for a caller that never passes through `pull`.
    """
    from rest_framework.exceptions import PermissionDenied

    from trueppm_api.apps.projects.backlog_services import pull_to_project_backlog

    item = _item(program, story_points=5)
    project.is_archived = True
    project.save(update_fields=["is_archived"])

    with pytest.raises(PermissionDenied):
        pull_to_project_backlog(item_id=str(item.pk), project=project, actor=member)

    assert Task.objects.filter(project=project).count() == 0
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED


# ---------------------------------------------------------------------------
# #1546 — pull response serializes through the annotated queryset + request ctx
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_pull_response_carries_permission_flags_for_the_puller(
    program: Program, project: Project
) -> None:
    """The just-pulled task must not render read-only (#1546).

    A bare ``TaskSerializer(task)`` has no request in context, so ``can_edit`` /
    ``can_delete`` / ``can_log_time`` all fail closed to False.
    """
    admin = User.objects.create_user(username="padmin", password="pw")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.MEMBER)
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    item = _item(program)
    resp = _client(admin).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    task = resp.data["task"]
    assert task["can_edit"] is True
    assert task["can_delete"] is True
    assert task["can_log_time"] is True


@pytest.mark.django_db
def test_pull_response_denies_edit_to_unassigned_member(
    member: object, program: Program, project: Project
) -> None:
    """A plain Member who is not an assignee genuinely cannot edit or delete the
    new task; the flags report that rather than over-exposing True (#1546)."""
    item = _item(program)
    resp = _client(member).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.data["task"]["can_edit"] is False
    assert resp.data["task"]["can_delete"] is False


@pytest.mark.django_db
def test_pull_response_flags_match_the_task_detail_read(program: Program, project: Project) -> None:
    """The pull envelope's flags agree with a follow-up GET, so the response
    neither under- nor over-exposes versus the authoritative read path."""
    # A project ADMIN, for whom every flag is True: an unassigned Member reads False on
    # can_edit/can_delete under both old and new code, which would make this vacuous.
    admin = User.objects.create_user(username="padmin2", password="pw")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.MEMBER)
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    item = _item(program)
    client = _client(admin)
    resp = client.post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201
    pulled = resp.data["task"]
    detail = client.get(f"/api/v1/tasks/{pulled['id']}/")
    assert detail.status_code == 200
    assert detail.data["can_edit"] is True
    assert detail.data["can_log_time"] is True
    for flag in ("can_edit", "can_delete", "can_log_time", "can_edit_estimates"):
        assert pulled[flag] == detail.data[flag], flag


@pytest.mark.django_db
def test_pull_query_count_is_bounded(
    member: object,
    program: Program,
    project: Project,
    django_assert_max_num_queries: Callable[..., Any],
) -> None:
    """The pull fires no stray per-field queries for blocker/AC fields (#1546)."""
    item = _item(program)
    client = _client(member)
    with django_assert_max_num_queries(_PULL_QUERY_BOUND):
        resp = client.post(
            f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
            {"project_id": str(project.pk)},
            format="json",
        )
    assert resp.status_code == 201


@pytest.mark.django_db
def test_pull_refuses_the_resource_management_band(
    owner: object, program: Program, project: Project
) -> None:
    """#2748: a pull creates a Task, so it takes the plan-authoring rule (ADR-0773 §2).

    The program owner passes the program-write gate; on the target project they hold
    the Resource Manager role, which may not author a task over REST or sync.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role

    ProjectMembership.objects.create(project=project, user=owner, role=Role.SCHEDULER)
    item = _item(program)
    resp = _client(owner).post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 403
    item.refresh_from_db()
    assert item.status == BacklogItemStatus.PROPOSED


def test_backlog_list_honors_page_size_up_to_200(program: Program, owner: object) -> None:
    """#5397: the web asks for page_size=200; the global paginator ignored it."""
    BacklogItem.objects.bulk_create(
        [
            BacklogItem(program=program, title=f"Item {i}", item_type=BacklogItemType.FEATURE)
            for i in range(205)
        ]
    )
    url = f"/api/v1/programs/{program.pk}/backlog-items/"
    client = _client(owner)
    assert len(client.get(url).data["results"]) == 50
    assert len(client.get(url + "?page_size=200").data["results"]) == 200
    assert len(client.get(url + "?page_size=9999").data["results"]) == 200


# ---------------------------------------------------------------------------
# #1993 — batch pull
# ---------------------------------------------------------------------------


def _batch(user: object, program: Program, project_id: object, ids: list) -> Any:
    return _client(user).post(
        f"/api/v1/programs/{program.pk}/backlog-items/pull-batch/",
        {"project_id": str(project_id), "item_ids": [str(i) for i in ids]},
        format="json",
    )


def _assert_nothing_pulled(project: Project, *items: BacklogItem) -> None:
    assert not Task.objects.filter(project=project).exists()
    for item in items:
        item.refresh_from_db()
        assert item.pulled_task_id is None


@pytest.mark.django_db
def test_batch_pull_creates_one_backlog_task_per_item_in_request_order(
    member: object,
    program: Program,
    project: Project,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    first = _item(program, title="First", tags=["infra"])
    second = _item(program, title="Second", tags=["infra"])
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as webhooks,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = _batch(member, program, project.pk, [second.pk, first.pk])

    assert resp.status_code == 201, resp.data
    assert [r["item_id"] for r in resp.data["results"]] == [str(second.pk), str(first.pk)]
    for row in resp.data["results"]:
        task = Task.objects.get(pk=row["task_id"])
        assert task.project_id == project.pk
        assert task.status == TaskStatus.BACKLOG
        assert task.sprint_id is None
        item = BacklogItem.objects.get(pk=row["item_id"])
        assert item.status == BacklogItemStatus.PULLED
        assert item.pulled_task_id == task.pk
    events = [c.args[1] for c in broadcast.call_args_list]
    assert events.count("task_created") == 2
    assert events.count("label_created") == 1
    assert [c.args[1] for c in webhooks.call_args_list].count("task.created") == 2
    status_changed = [
        c.args[2]["id"]
        for c in webhooks.call_args_list
        if c.args[1] == "backlog_item.status_changed"
    ]
    assert sorted(status_changed) == sorted([str(first.pk), str(second.pk)])


@pytest.mark.django_db
def test_batch_pull_is_all_or_nothing_when_one_item_is_not_proposed(
    member: object, program: Program, project: Project
) -> None:
    ok = _item(program, title="Ok")
    archived = _item(program, title="Gone", status=BacklogItemStatus.ARCHIVED)
    resp = _batch(member, program, project.pk, [ok.pk, archived.pk])
    assert resp.status_code == 409
    _assert_nothing_pulled(project, ok, archived)


@pytest.mark.django_db
def test_batch_pull_refuses_another_programs_item(
    member: object, program: Program, project: Project
) -> None:
    ok = _item(program, title="Ok")
    foreign = _item(Program.objects.create(name="Other"), title="Foreign")
    resp = _batch(member, program, project.pk, [ok.pk, foreign.pk])
    assert resp.status_code == 404
    _assert_nothing_pulled(project, ok, foreign)


@pytest.mark.django_db
def test_batch_pull_rolls_back_when_a_later_item_fails(
    member: object, program: Program, project: Project
) -> None:
    from trueppm_api.apps.projects import backlog_services

    items = [_item(program, title="A"), _item(program, title="B")]
    real = backlog_services._convert_locked_item
    calls: list[int] = []

    def flaky(*args: Any) -> Any:
        if calls:
            raise backlog_services.BacklogItemNotPullable("boom")
        calls.append(1)
        return real(*args)

    with patch.object(backlog_services, "_convert_locked_item", flaky):
        resp = _batch(member, program, project.pk, [i.pk for i in items])
    assert resp.status_code == 409
    _assert_nothing_pulled(project, *items)


@pytest.mark.django_db
@pytest.mark.parametrize("who", ["viewer", "stranger", "owner"])
def test_batch_pull_applies_the_single_pull_role_gates(
    who: str, request: pytest.FixtureRequest, program: Program, project: Project
) -> None:
    # viewer/stranger fail the program gate; owner is not on the target project.
    item = _item(program)
    resp = _batch(request.getfixturevalue(who), program, project.pk, [item.pk])
    assert resp.status_code == 403
    _assert_nothing_pulled(project, item)


@pytest.mark.django_db
def test_batch_pull_refuses_an_archived_or_foreign_target(
    member: object, program: Program, project: Project, calendar: Calendar
) -> None:
    item = _item(program)
    elsewhere = Project.objects.create(name="Out", start_date=date(2026, 4, 1), calendar=calendar)
    ProjectMembership.objects.create(project=elsewhere, user=member, role=Role.MEMBER)
    assert _batch(member, program, elsewhere.pk, [item.pk]).status_code == 400
    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert _batch(member, program, project.pk, [item.pk]).status_code == 403
    _assert_nothing_pulled(project, item)


@pytest.mark.django_db
def test_batch_pull_bounds_the_item_list(
    member: object, program: Program, project: Project
) -> None:
    item = _item(program)
    for ids in ([], [item.pk, item.pk], [uuid.uuid4() for _ in range(101)]):
        resp = _batch(member, program, project.pk, ids)
        assert resp.status_code == 400, ids[:2]
        assert "item_ids" in resp.data
    _assert_nothing_pulled(project, item)


@pytest.mark.django_db
def test_batch_pull_query_growth_per_item_stays_within_the_single_pull(
    member: object,
    program: Program,
    project: Project,
    django_assert_max_num_queries: Callable[..., Any],
) -> None:
    def measure(count: int) -> int:
        ids = [_item(program, title=f"Q{count}-{n}").pk for n in range(count)]
        with django_assert_max_num_queries(10_000) as ctx:
            assert _batch(member, program, project.pk, ids).status_code == 201
        return len(ctx.captured_queries)

    measure(1)  # warm per-project rows (sequence, pending recalc)
    one, five = measure(1), measure(5)
    assert (five - one) / 4 <= _PULL_QUERY_BOUND / 2, (one, five)


@pytest.mark.django_db
def test_batch_pull_into_a_committed_plan_records_one_add_covering_every_task(
    member: object, program: Program, project: Project
) -> None:
    """ADR-1477 §2: the batch is one structural act, amending the plan once."""
    project.lifecycle = ProjectLifecycle.DRAFT
    project.save(update_fields=["lifecycle"])
    Task.objects.create(
        project=project,
        name="Committed work",
        wbs_path="1",
        duration=3,
        early_start=date(2026, 3, 2),
        early_finish=date(2026, 3, 4),
    )
    commit_project(project, user=member)
    items = [_item(program, title=f"Item {i}") for i in range(3)]

    resp = _batch(member, program, project.pk, [i.pk for i in items])

    assert resp.status_code == 201, resp.data
    entry = ChangesetEntry.objects.get(project=project)
    assert (entry.kind, entry.author) == ("add", member)
    assert sorted(str(pk) for pk in entry.task_ids) == sorted(
        r["task_id"] for r in resp.data["results"]
    )
