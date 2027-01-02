"""Tests for the board-level activity feed (ADR-0160, #325).

Covers the aggregator over the three sources (HistoricalTask field diffs, sprint
transitions, TaskComment creates), server-side filtering (type / actor / since),
keyset pagination via ``until``, and the RBAC boundary (Viewer+ reads; non-member
403). Cost-field gating is structurally present but has no fields to hide yet (#73).
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import board_activity
from trueppm_api.apps.projects.board_activity import build_board_activity
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    Task,
    TaskComment,
    TaskStatus,
)

User = get_user_model()
pytestmark = pytest.mark.django_db


# --------------------------------------------------------------------------- #
# Fixtures / helpers
# --------------------------------------------------------------------------- #


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Std")
    return Project.objects.create(name="Proj", start_date=date(2026, 1, 1), calendar=calendar)


def _member(project: Project, username: str, role: int) -> Any:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def pm(project: Project) -> Any:
    return _member(project, "pm", Role.ADMIN)


@pytest.fixture
def dev(project: Project) -> Any:
    return _member(project, "dev", Role.MEMBER)


@pytest.fixture
def viewer(project: Project) -> Any:
    return _member(project, "viewer", Role.VIEWER)


@pytest.fixture
def outsider(db: object) -> Any:
    return User.objects.create_user(username="outsider", password="pw")


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/board/activity/"


def _save(task: Task, actor: Any) -> None:
    """Save a task attributing the HistoricalTask row to ``actor`` (simple-history)."""
    task._history_user = actor  # type: ignore[attr-defined]
    task.save()


def _types(results: list[dict[str, Any]]) -> list[str]:
    return [e["event_type"] for e in results]


# --------------------------------------------------------------------------- #
# Event sources
# --------------------------------------------------------------------------- #


def test_field_change_surfaces_task_updated_event(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)

    body = _client(dev).get(_url(project)).data
    updated = next(e for e in body["results"] if e["event_type"] == "task_updated")
    assert updated["actor"] == "dev"
    assert updated["task_id"] == str(task.pk)
    status_change = next(c for c in updated["changes"] if c["field"] == "status")
    assert status_change["old"] == TaskStatus.NOT_STARTED
    assert status_change["new"] == TaskStatus.IN_PROGRESS


def test_task_creation_surfaces_task_created_event(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    body = _client(dev).get(_url(project)).data
    created = next(e for e in body["results"] if e["event_type"] == "task_created")
    assert created["task_id"] == str(task.pk)
    assert created["changes"] == []


def test_comment_surfaces_comment_added_event(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    comment = TaskComment.objects.create(task=task, author=dev, body="looks good")

    body = _client(dev).get(_url(project)).data
    added = next(e for e in body["results"] if e["event_type"] == "comment_added")
    assert added["actor"] == "dev"
    assert added["task_id"] == str(task.pk)
    assert added["id"] == f"comment:{comment.pk}"


def test_sprint_assignment_surfaces_entered_sprint_event(project: Project, dev: Any) -> None:
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date=date(2026, 2, 1), finish_date=date(2026, 2, 14)
    )
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.sprint = sprint
    _save(task, dev)

    body = _client(dev).get(_url(project)).data
    entered = next(e for e in body["results"] if e["event_type"] == "entered_sprint")
    assert entered["sprint_id"] == str(sprint.pk)
    sprint_change = entered["changes"][0]
    assert sprint_change["field"] == "sprint"
    assert sprint_change["old"] is None
    assert sprint_change["new"] == "S1"
    # No SprintScopeChange row (pre-activation entry) → status is null, not absent
    # (ADR-0160 Amendment B3, #1264).
    assert entered["scope_change_status"] is None


def _enter_sprint(project: Project, actor: Any) -> tuple[Task, Sprint]:
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date=date(2026, 2, 1), finish_date=date(2026, 2, 14)
    )
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.sprint = sprint
    _save(task, actor)
    return task, sprint


@pytest.mark.parametrize(
    "scope_status",
    [ScopeChangeStatus.PENDING, ScopeChangeStatus.ACCEPTED, ScopeChangeStatus.REJECTED],
)
def test_entered_sprint_surfaces_scope_change_status(
    project: Project, dev: Any, scope_status: str
) -> None:
    """A post-activation injection's accept-gate status rides the entered_sprint event."""
    task, sprint = _enter_sprint(project, dev)
    SprintScopeChange.objects.create(
        task=task, sprint=sprint, subtask_name=task.name, status=scope_status
    )

    body = _client(dev).get(_url(project)).data
    entered = next(e for e in body["results"] if e["event_type"] == "entered_sprint")
    assert entered["scope_change_status"] == scope_status


def test_scope_change_status_latest_row_wins(project: Project, dev: Any) -> None:
    """Re-injection of one task into the same sprint surfaces the latest decision."""
    task, sprint = _enter_sprint(project, dev)
    # Rows created in sequence → auto_now_add added_at is monotonic; the enrichment
    # orders by added_at so the later (accepted) row wins over the earlier (pending) one.
    SprintScopeChange.objects.create(
        task=task, sprint=sprint, subtask_name=task.name, status=ScopeChangeStatus.PENDING
    )
    SprintScopeChange.objects.create(
        task=task, sprint=sprint, subtask_name=task.name, status=ScopeChangeStatus.ACCEPTED
    )

    body = _client(dev).get(_url(project)).data
    entered = next(e for e in body["results"] if e["event_type"] == "entered_sprint")
    assert entered["scope_change_status"] == ScopeChangeStatus.ACCEPTED


def test_scope_change_status_present_and_null_on_non_sprint_events(
    project: Project, dev: Any
) -> None:
    """Every event row carries scope_change_status (null off entered_sprint) — uniform shape."""
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)

    body = _client(dev).get(_url(project)).data
    updated = next(e for e in body["results"] if e["event_type"] == "task_updated")
    assert "scope_change_status" in updated
    assert updated["scope_change_status"] is None


def test_assignee_change_resolves_to_username(project: Project, pm: Any, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.assignee = dev
    _save(task, pm)

    body = _client(pm).get(_url(project)).data
    updated = next(e for e in body["results"] if e["event_type"] == "task_updated")
    change = next(c for c in updated["changes"] if c["field"] == "assignee")
    assert change["old"] is None
    assert change["new"] == "dev"
    assert "old_display" not in change
    assert "new_display" not in change


def _assignee_changes(project: Project, pm: Any, dev: Any) -> None:
    """A task assigned to ``dev`` then cleared: one set-side and one cleared-side change."""
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.assignee = dev
    _save(task, pm)
    task.assignee = None
    _save(task, pm)


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER])
def test_assignee_values_are_hidden_below_admin(
    project: Project, pm: Any, dev: Any, role: int
) -> None:
    """Below Admin the assignee side that held a value reads "Hidden" (project-history policy)."""
    _assignee_changes(project, pm, dev)
    reader = _member(project, f"reader{role}", role)

    body = _client(reader).get(_url(project)).data
    changes = [
        c
        for e in body["results"]
        if e["event_type"] == "task_updated"
        for c in e["changes"]
        if c["field"] == "assignee"
    ]
    assert len(changes) == 2
    # Newest first: the clear (old held a value, new unset), then the set.
    cleared, assigned = changes
    assert cleared == {"field": "assignee", "old": None, "new": None, "old_display": "Hidden"}
    assert assigned == {"field": "assignee", "old": None, "new": None, "new_display": "Hidden"}
    # No account name anywhere in the payload, but the actor of the change stays visible.
    assert "dev" not in str([c for e in body["results"] for c in e["changes"]])
    assert all(e["actor"] == "pm" for e in body["results"] if e["event_type"] == "task_updated")


def test_assignee_values_are_visible_to_admin(project: Project, pm: Any, dev: Any) -> None:
    _assignee_changes(project, pm, dev)

    body = _client(pm).get(_url(project)).data
    changes = [
        c
        for e in body["results"]
        if e["event_type"] == "task_updated"
        for c in e["changes"]
        if c["field"] == "assignee"
    ]
    assert changes == [
        {"field": "assignee", "old": "dev", "new": None},
        {"field": "assignee", "old": None, "new": "dev"},
    ]


# --------------------------------------------------------------------------- #
# Filtering (server-side, ADR-0160)
# --------------------------------------------------------------------------- #


def test_filter_by_type(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)
    TaskComment.objects.create(task=task, author=dev, body="note")

    body = _client(dev).get(_url(project), {"type": "comment_added"}).data
    assert set(_types(body["results"])) == {"comment_added"}


def test_filter_by_actor(project: Project, pm: Any, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)  # dev's change
    task.status = TaskStatus.REVIEW
    _save(task, pm)  # pm's change

    body = _client(pm).get(_url(project), {"actor": str(dev.pk)}).data
    actors = {e["actor"] for e in body["results"]}
    assert actors == {"dev"}


def test_unknown_type_is_400(project: Project, dev: Any) -> None:
    resp = _client(dev).get(_url(project), {"type": "nonsense"})
    assert resp.status_code == 400


def test_invalid_until_is_400(project: Project, dev: Any) -> None:
    resp = _client(dev).get(_url(project), {"until": "not-a-date"})
    assert resp.status_code == 400


def test_unknown_actor_returns_empty(project: Project, dev: Any) -> None:
    Task.objects.create(project=project, name="Card", duration=5)
    resp = _client(dev).get(_url(project), {"actor": "999999"})
    assert resp.status_code == 200
    assert resp.data["results"] == []


# --------------------------------------------------------------------------- #
# Keyset pagination
# --------------------------------------------------------------------------- #


def test_keyset_pagination_walks_without_overlap(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    for s in (TaskStatus.IN_PROGRESS, TaskStatus.REVIEW, TaskStatus.COMPLETE):
        task.status = s
        _save(task, dev)

    first = _client(dev).get(_url(project), {"limit": 2}).data
    assert len(first["results"]) == 2
    assert first["next_until"] is not None

    second = _client(dev).get(_url(project), {"limit": 2, "until": first["next_until"]}).data
    first_ids = {e["id"] for e in first["results"]}
    second_ids = {e["id"] for e in second["results"]}
    assert first_ids.isdisjoint(second_ids)  # no overlap across pages


def _move(task: Task, actor: Any, to: str) -> None:
    task.status = to
    _save(task, actor)


def test_to_status_returns_only_moves_into_that_status(project: Project, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    _move(task, dev, TaskStatus.IN_PROGRESS)
    _move(task, dev, TaskStatus.REVIEW)
    task.name = "Renamed"  # saved while already in Review: not a move into it
    _save(task, dev)
    TaskComment.objects.create(task=task, author=dev, body="note")
    Task.objects.create(project=project, name="Born in review", duration=1, status="REVIEW")

    results = _client(dev).get(_url(project), {"to_status": "REVIEW"}).data["results"]

    assert _types(results) == ["task_updated"]
    assert {"field": "status", "old": "IN_PROGRESS", "new": "REVIEW"} in results[0]["changes"]


def test_to_status_pages_past_the_bounded_scan(project: Project, dev: Any) -> None:
    """Old matches behind more than OVERFETCH * limit newer rows are still returned."""
    task = Task.objects.create(project=project, name="Card", duration=5)
    for _ in range(2):
        _move(task, dev, TaskStatus.REVIEW)
        _move(task, dev, TaskStatus.IN_PROGRESS)
    for i in range(10):
        task.name = f"Card {i}"
        _save(task, dev)

    client = _client(dev)
    first = client.get(_url(project), {"to_status": "REVIEW", "limit": 1}).data
    assert len(first["results"]) == 1
    second = client.get(
        _url(project), {"to_status": "REVIEW", "limit": 1, "until": first["next_until"]}
    ).data
    assert len(second["results"]) == 1
    assert second["results"][0]["id"] != first["results"][0]["id"]
    assert second["next_until"] is None


def test_rows_without_an_event_do_not_end_the_feed(
    project: Project, dev: Any, django_assert_max_num_queries: Any
) -> None:
    """A restore or undo writes one row per task; older events stay reachable (#1779)."""
    task = Task.objects.create(project=project, name="Card", duration=5)
    _move(task, dev, TaskStatus.IN_PROGRESS)
    for _ in range(12):  # three windows of rows that change nothing the feed shows
        _save(task, dev)

    with django_assert_max_num_queries(25):
        page = build_board_activity(project, limit=1, event_types={"task_updated"})

    assert [e["changes"][0]["new"] for e in page["results"]] == ["IN_PROGRESS"]


def test_a_page_that_hits_the_read_bound_returns_a_cursor(
    project: Project,
    dev: Any,
    monkeypatch: pytest.MonkeyPatch,
    django_assert_max_num_queries: Any,
) -> None:
    monkeypatch.setattr(board_activity, "_DEEP_BATCH", 4)
    monkeypatch.setattr(board_activity, "_MAX_BATCHES", 2)
    task = Task.objects.create(project=project, name="Card", duration=5)
    _move(task, dev, TaskStatus.IN_PROGRESS)
    for _ in range(19):  # leaves the move as the last row of the third page's first batch
        _save(task, dev)
    # Newer than every unread row, so it belongs to the first page.
    TaskComment.objects.create(task=task, author=dev, body="note")

    pages: list[dict[str, Any]] = []
    until = None
    for _ in range(10):
        with django_assert_max_num_queries(15):
            pages.append(build_board_activity(project, limit=1, until=until))
        if pages[-1]["next_until"] is None:
            break
        until = datetime.fromisoformat(pages[-1]["next_until"])

    assert pages[1]["results"] == [] and pages[1]["next_until"] is not None
    assert [e["event_type"] for p in pages for e in p["results"]] == [
        "comment_added",
        "task_updated",  # the move, diffed against a row in another batch
        "task_created",
    ]


def test_comments_filtered_out_of_a_full_window_do_not_end_the_feed(
    project: Project, pm: Any, dev: Any
) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    mine = TaskComment.objects.create(task=task, author=dev, body="mine")
    for _ in range(6):
        TaskComment.objects.create(task=task, author=pm, body="theirs")
    params = {"limit": 1, "type": "comment_added", "actor": str(dev.pk)}

    first = _client(dev).get(_url(project), params).data
    assert first["results"] == [] and first["next_until"] is not None
    second = _client(dev).get(_url(project), {**params, "until": first["next_until"]}).data
    assert [e["id"] for e in second["results"]] == [f"comment:{mine.pk}"]


def test_to_status_combines_with_actor_sprint_and_type(project: Project, pm: Any, dev: Any) -> None:
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date=date(2026, 1, 1), finish_date=date(2026, 1, 14)
    )
    inside = Task.objects.create(project=project, name="In", duration=5, sprint=sprint)
    outside = Task.objects.create(project=project, name="Out", duration=5)
    _move(inside, dev, TaskStatus.COMPLETE)
    _move(outside, pm, TaskStatus.COMPLETE)

    def names(**params: str) -> list[str]:
        resp = _client(dev).get(_url(project), {"to_status": "COMPLETE", **params})
        assert resp.status_code == 200
        return [e["task_name"] for e in resp.data["results"]]

    assert names(actor=str(pm.pk)) == ["Out"]
    assert names(actor="nobody") == []
    assert names(sprint=str(sprint.pk)) == ["In"]
    assert names(type="comment_added") == []


def test_to_status_hides_assignee_below_admin(project: Project, pm: Any, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.assignee = pm
    task.status = TaskStatus.REVIEW
    _save(task, pm)

    results = _client(dev).get(_url(project), {"to_status": "REVIEW"}).data["results"]

    assignee = next(c for c in results[0]["changes"] if c["field"] == "assignee")
    assert assignee["new"] is None
    assert assignee["new_display"] == "Hidden"


def test_unknown_to_status_is_400(project: Project, dev: Any) -> None:
    assert _client(dev).get(_url(project), {"to_status": "DONE"}).status_code == 400


# --------------------------------------------------------------------------- #
# RBAC boundary
# --------------------------------------------------------------------------- #


def test_viewer_can_read_feed(project: Project, viewer: Any, dev: Any) -> None:
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)
    resp = _client(viewer).get(_url(project))
    assert resp.status_code == 200
    assert any(e["event_type"] == "task_updated" for e in resp.data["results"])


def test_non_member_is_forbidden(project: Project, outsider: Any) -> None:
    resp = _client(outsider).get(_url(project))
    assert resp.status_code in (403, 404)


def test_member_can_read_feed_on_archived_project(project: Project, dev: Any) -> None:
    """The activity feed stays readable after archiving (#1890) —
    IsProjectNotArchived is deliberately omitted: history/activity is a read-only
    audit surface that must stay accessible after a project is archived."""
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)
    project.is_archived = True
    project.save(update_fields=["is_archived"])
    resp = _client(dev).get(_url(project))
    assert resp.status_code == 200
    assert any(e["event_type"] == "task_updated" for e in resp.data["results"])


# --------------------------------------------------------------------------- #
# Sprint scope (?sprint=, ADR-0412 #1946)
# --------------------------------------------------------------------------- #


def _sprint(project: Project, name: str = "S1") -> Sprint:
    return Sprint.objects.create(
        project=project, name=name, start_date=date(2026, 2, 1), finish_date=date(2026, 2, 14)
    )


def test_sprint_scope_narrows_to_that_sprints_tasks(project: Project, dev: Any) -> None:
    """?sprint= keeps events for tasks currently in the sprint, drops the rest."""
    sprint = _sprint(project)
    in_sprint = Task.objects.create(project=project, name="In sprint", duration=5, sprint=sprint)
    in_sprint.status = TaskStatus.IN_PROGRESS
    _save(in_sprint, dev)

    out_sprint = Task.objects.create(project=project, name="Not in sprint", duration=5)
    out_sprint.status = TaskStatus.IN_PROGRESS
    _save(out_sprint, dev)

    body = _client(dev).get(_url(project), {"sprint": str(sprint.pk)}).data
    task_ids = {e["task_id"] for e in body["results"]}
    assert task_ids == {str(in_sprint.pk)}


def test_sprint_scope_keeps_removal_visible_in_the_sprint_it_left(
    project: Project, dev: Any
) -> None:
    """An exited_sprint stays visible in the sprint it left even after the task moves on."""
    sprint = _sprint(project)
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.sprint = sprint
    _save(task, dev)  # entered_sprint
    task.sprint = None
    _save(task, dev)  # exited_sprint — task's CURRENT sprint is now None

    body = _client(dev).get(_url(project), {"sprint": str(sprint.pk)}).data
    types = _types(body["results"])
    # Both the entry and the exit reference this sprint (old/new id) — both survive
    # the scope filter even though the task's live sprint_id is now null.
    assert "entered_sprint" in types
    assert "exited_sprint" in types


def test_sprint_scope_composes_with_type_filter(project: Project, dev: Any) -> None:
    sprint = _sprint(project)
    task = Task.objects.create(project=project, name="Card", duration=5, sprint=sprint)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)
    TaskComment.objects.create(task=task, author=dev, body="note")

    body = _client(dev).get(_url(project), {"sprint": str(sprint.pk), "type": "comment_added"}).data
    assert set(_types(body["results"])) == {"comment_added"}


def test_sprint_scope_composes_with_actor_filter(project: Project, pm: Any, dev: Any) -> None:
    sprint = _sprint(project)
    task = Task.objects.create(project=project, name="Card", duration=5, sprint=sprint)
    task.status = TaskStatus.IN_PROGRESS
    _save(task, dev)  # dev
    task.status = TaskStatus.REVIEW
    _save(task, pm)  # pm

    body = _client(pm).get(_url(project), {"sprint": str(sprint.pk), "actor": str(dev.pk)}).data
    assert {e["actor"] for e in body["results"]} == {"dev"}


def test_sprint_scope_paginates_without_overlap(project: Project, dev: Any) -> None:
    sprint = _sprint(project)
    task = Task.objects.create(project=project, name="Card", duration=5, sprint=sprint)
    for s in (TaskStatus.IN_PROGRESS, TaskStatus.REVIEW, TaskStatus.COMPLETE):
        task.status = s
        _save(task, dev)

    first = _client(dev).get(_url(project), {"sprint": str(sprint.pk), "limit": 2}).data
    assert len(first["results"]) == 2
    assert first["next_until"] is not None
    second = (
        _client(dev)
        .get(_url(project), {"sprint": str(sprint.pk), "limit": 2, "until": first["next_until"]})
        .data
    )
    assert {e["id"] for e in first["results"]}.isdisjoint({e["id"] for e in second["results"]})


def test_sprint_scope_never_leaks_internal_keys(project: Project, dev: Any) -> None:
    """The internal _old/_new sprint ids used by the scope filter must not surface."""
    sprint = _sprint(project)
    task = Task.objects.create(project=project, name="Card", duration=5)
    task.sprint = sprint
    _save(task, dev)
    body = _client(dev).get(_url(project), {"sprint": str(sprint.pk)}).data
    for e in body["results"]:
        assert not any(k.startswith("_") for k in e), e


def test_sprint_scope_cross_project_id_is_404(project: Project, dev: Any) -> None:
    other = Project.objects.create(
        name="Other", start_date=date(2026, 1, 1), calendar=project.calendar
    )
    foreign_sprint = _sprint(other, name="Foreign")
    resp = _client(dev).get(_url(project), {"sprint": str(foreign_sprint.pk)})
    assert resp.status_code == 404


def test_sprint_scope_unknown_id_is_404(project: Project, dev: Any) -> None:
    import uuid

    resp = _client(dev).get(_url(project), {"sprint": str(uuid.uuid4())})
    assert resp.status_code == 404


def test_sprint_scope_malformed_id_is_400(project: Project, dev: Any) -> None:
    resp = _client(dev).get(_url(project), {"sprint": "not-a-uuid"})
    assert resp.status_code == 400
