"""The delete receipt, its undo token and the batch restore (ADR-1719)."""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from tests.test_openapi_response_conformance import (
    assert_response_matches_schema,
    load_committed_schema,
)
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects import task_delete
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskType,
)
from trueppm_api.apps.projects.services import record_scope_injections_for_restore
from trueppm_api.apps.projects.task_delete import UNDO_WINDOW, UndoToken
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.apps.webhooks.models import Webhook

User = get_user_model()

pytestmark = pytest.mark.django_db


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="rec_owner", password="pw", first_name="Rae")


@pytest.fixture
def member() -> Any:
    return User.objects.create_user(username="rec_member", password="pw")


@pytest.fixture
def project(owner: Any, member: Any) -> Project:
    p = Project.objects.create(
        name="Apollo",
        code="APL",
        start_date=date(2026, 4, 1),
        calendar=Calendar.objects.create(name="Std"),
    )
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    ProjectMembership.objects.create(project=p, user=member, role=Role.MEMBER)
    return p


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 14",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.ACTIVE,
    )


def _tree(project: Project) -> dict[str, Task]:
    build = Task.objects.create(project=project, name="Build", duration=2, wbs_path="1")
    frame = Task.objects.create(project=project, name="Frame", duration=1, wbs_path="1.1")
    roof = Task.objects.create(project=project, name="Roof", duration=1, wbs_path="1.2")
    move = Task.objects.create(project=project, name="Move in", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=frame, successor=roof, dep_type="FS")
    Dependency.objects.create(predecessor=roof, successor=move, dep_type="FS")
    return {"build": build, "frame": frame, "roof": roof, "move": move}


def _bulk_delete(client: APIClient, project: Project, *tasks: Task) -> Any:
    return client.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "delete", "id": str(t.pk)} for t in tasks]},
        format="json",
    )


def _undo(client: APIClient, token: Any) -> Any:
    return client.post("/api/v1/tasks/restore/", {"undo_token": token}, format="json")


def _live(*tasks: Task) -> list[bool]:
    return [not Task.objects.get(pk=t.pk).is_deleted for t in tasks]


# --- the receipt ------------------------------------------------------------


def test_receipt_describes_the_subtree_the_links_and_the_actor(
    owner: Any, project: Project
) -> None:
    t = _tree(project)
    resp = _client(owner).delete(f"/api/v1/tasks/{t['build'].pk}/")
    assert resp.status_code == 200, resp.content
    body = resp.json()
    assert [(d["name"], d["cascaded"]) for d in body["deleted"]] == [
        ("Build", False),
        ("Frame", True),
        ("Roof", True),
    ]
    assert {(link["predecessor"], link["successor"]) for link in body["links_removed"]} == {
        (str(t["frame"].pk), str(t["roof"].pk)),
        (str(t["roof"].pk), str(t["move"].pk)),
    }
    assert body["sprint_impact"] == []
    assert body["epic_children"] == []
    assert body["forecast_change"] is None
    assert body["retention_days"] == 90
    assert body["actor"] == {"id": owner.pk, "name": "Rae"}
    remaining = (
        timezone.datetime.fromisoformat(body["expires_at"]) - timezone.now()
    ).total_seconds()
    assert 50 < remaining <= UNDO_WINDOW.total_seconds()


@pytest.mark.parametrize("batch", [False, True], ids=["single", "batch"])
def test_receipt_leaves_out_what_was_deleted_earlier(
    owner: Any, project: Project, sprint: Sprint, batch: bool
) -> None:
    t = _tree(project)
    Task.objects.filter(pk=t["frame"].pk).update(sprint=sprint, story_points=3)
    kept_link = TaskLink.objects.create(
        task=t["roof"], url="https://example.com/kept", provider="generic"
    )
    gone_link = TaskLink.objects.create(
        task=t["roof"], url="https://example.com/gone", provider="generic"
    )
    gone_link.soft_delete()
    client = _client(owner)
    earlier_edge = Dependency.objects.create(
        predecessor=t["build"], successor=t["move"], dep_type="FS"
    )
    assert client.delete(f"/api/v1/dependencies/{earlier_edge.pk}/").status_code == 204
    assert client.delete(f"/api/v1/tasks/{t['frame'].pk}/").status_code == 200
    body = client.delete(f"/api/v1/tasks/{t['build'].pk}/").json()
    assert [d["name"] for d in body["deleted"]] == ["Build", "Roof"]
    assert len(body["links_removed"]) == 1

    # The undo gives back those two rows and that one link. What was deleted earlier
    # stays in Trash, and the sprint keeps the removal it recorded then.
    if batch:
        undone = _undo(client, body["undo_token"])
    else:
        undone = client.post(
            f"/api/v1/tasks/{t['build'].pk}/restore/",
            {"undo_token": body["undo_token"]},
            format="json",
        )
    assert undone.status_code == 200, undone.content
    assert _live(t["build"], t["roof"], t["frame"]) == [True, True, False]
    live = Dependency.objects.filter(is_deleted=False)
    assert [str(link.pk) for link in live] == [body["links_removed"][0]["id"]]
    kept_link.refresh_from_db()
    gone_link.refresh_from_db()
    assert (kept_link.is_deleted, gone_link.is_deleted) == (False, True)
    (change,) = SprintScopeChange.objects.all()
    assert (change.kind, change.status) == (ScopeChangeKind.REMOVAL, ScopeChangeStatus.RECORDED)
    assert Task.objects.get(pk=t["frame"].pk).sprint_pending is False


def test_a_restore_from_trash_still_brings_the_whole_subtree(owner: Any, project: Project) -> None:
    t = _tree(project)
    client = _client(owner)
    assert client.delete(f"/api/v1/tasks/{t['frame'].pk}/").status_code == 200
    assert client.delete(f"/api/v1/tasks/{t['build'].pk}/").status_code == 200
    assert client.post(f"/api/v1/tasks/{t['build'].pk}/restore/").status_code == 200
    assert _live(t["build"], t["roof"], t["frame"]) == [True, True, True]


def test_undo_leaves_a_row_that_was_restored_and_deleted_again(
    owner: Any, project: Project
) -> None:
    """A second delete of a child belongs to that delete's own token."""
    t = _tree(project)
    client = _client(owner)
    token = client.delete(f"/api/v1/tasks/{t['build'].pk}/").json()["undo_token"]
    assert client.post(f"/api/v1/tasks/{t['frame'].pk}/restore/").status_code == 200
    assert client.delete(f"/api/v1/tasks/{t['frame'].pk}/").status_code == 200
    assert _undo(client, token).status_code == 200
    assert _live(t["build"], t["roof"], t["frame"]) == [True, True, False]


def test_receipt_names_the_sprint_and_its_points(
    owner: Any, project: Project, sprint: Sprint
) -> None:
    Task.objects.create(project=project, name="Stays", sprint=sprint, story_points=28, wbs_path="1")
    card = Task.objects.create(
        project=project, name="Card", sprint=sprint, story_points=3, wbs_path="2"
    )
    (impact,) = _client(owner).delete(f"/api/v1/tasks/{card.pk}/").json()["sprint_impact"]
    assert impact["sprint_name"] == "Sprint 14"
    assert (impact["kind"], impact["points_before"], impact["points_after"]) == ("removal", 31, 28)


def test_epic_receipt_lists_the_live_stories_and_they_keep_the_link(
    owner: Any, project: Project
) -> None:
    epic = Task.objects.create(project=project, name="Epic", type=TaskType.EPIC, wbs_path="1")
    story = Task.objects.create(project=project, name="Story", parent_epic=epic, wbs_path="2")
    body = _client(owner).delete(f"/api/v1/tasks/{epic.pk}/").json()
    assert body["epic_children"] == [str(story.pk)]
    story.refresh_from_db()
    assert story.parent_epic_id == epic.pk and not story.is_deleted


def test_receipt_cost_does_not_grow_with_the_batch(
    owner: Any, project: Project, django_assert_max_num_queries: Any
) -> None:
    rows = [
        Task.objects.create(project=project, name=f"T{i}", duration=1, wbs_path=str(i + 1))
        for i in range(30)
    ]
    # Subtrees, links, and one read per kind of synced child.
    with django_assert_max_num_queries(6):
        snap = task_delete.snapshot_before_delete(project.pk, rows)
    Task.objects.filter(pk__in=[r.pk for r in rows]).update(is_deleted=True, deleted_version=2)
    with django_assert_max_num_queries(3):
        receipt = task_delete.build_receipt(snap, [], owner)
    assert receipt is not None and len(receipt["deleted"]) == 30


# --- undo versus restore ----------------------------------------------------


def test_expired_token_is_a_restore_from_trash(
    owner: Any, project: Project, sprint: Sprint
) -> None:
    card = Task.objects.create(
        project=project, name="Card", sprint=sprint, story_points=3, wbs_path="1"
    )
    client = _client(owner)
    token = client.delete(f"/api/v1/tasks/{card.pk}/").json()["undo_token"]
    with patch.object(
        task_delete.timezone, "now", return_value=timezone.now() + timedelta(seconds=61)
    ):
        resp = client.post(
            f"/api/v1/tasks/{card.pk}/restore/", {"undo_token": token}, format="json"
        )
    assert resp.status_code == 200, resp.content
    kinds = dict(SprintScopeChange.objects.values_list("kind", "status"))
    assert kinds == {
        ScopeChangeKind.REMOVAL: ScopeChangeStatus.RECORDED,
        ScopeChangeKind.INJECTION: ScopeChangeStatus.PENDING,
    }


def test_a_token_from_an_earlier_delete_does_not_undo_a_later_one(
    owner: Any, project: Project, sprint: Sprint
) -> None:
    card = Task.objects.create(
        project=project, name="Card", sprint=sprint, story_points=3, wbs_path="1"
    )
    client = _client(owner)
    url = f"/api/v1/tasks/{card.pk}/"
    first = client.delete(url).json()["undo_token"]
    assert client.post(f"{url}restore/", {"undo_token": first}, format="json").status_code == 200
    assert client.delete(url).status_code == 200
    assert client.post(f"{url}restore/", {"undo_token": first}, format="json").status_code == 200
    # The second delete's removal stays on record: its own token was never used.
    assert SprintScopeChange.objects.filter(
        kind=ScopeChangeKind.REMOVAL, status=ScopeChangeStatus.RECORDED
    ).exists()
    # And the old token bought no way round the gate: this restore waits for acceptance.
    assert SprintScopeChange.objects.filter(
        kind=ScopeChangeKind.INJECTION, status=ScopeChangeStatus.PENDING
    ).exists()


@pytest.mark.parametrize("token", [None, "", "nonsense", 7, ["x"]])
def test_batch_restore_refuses_a_token_it_did_not_sign(owner: Any, token: Any) -> None:
    resp = _undo(_client(owner), token)
    assert resp.status_code == 400, resp.content
    assert resp.json()["code"] == "invalid_undo_token"


@pytest.mark.parametrize(
    "path", ["/api/v1/tasks/{id}/restore/", "/api/v1/tasks/restore/"], ids=["single", "batch"]
)
def test_a_non_object_restore_body_matches_the_declared_400(
    owner: Any, project: Project, path: str
) -> None:
    move = _tree(project)["move"]
    client = _client(owner)
    assert client.delete(f"/api/v1/tasks/{move.pk}/").status_code == 200

    resp = client.post(path.replace("{id}", str(move.pk)), [], format="json")

    assert resp.json()["code"] == "invalid_body"
    assert_response_matches_schema(
        load_committed_schema(), resp, path, method="post", status_code="400"
    )
    assert _live(move) == [False]


def test_a_token_is_worth_nothing_to_someone_else(
    owner: Any, member: Any, project: Project
) -> None:
    t = _tree(project)
    token = _client(owner).delete(f"/api/v1/tasks/{t['move'].pk}/").json()["undo_token"]
    assert _undo(_client(member), token).json()["code"] == "invalid_undo_token"
    assert _live(t["move"]) == [False]


def test_a_token_does_not_outlive_the_role_that_earned_it(owner: Any, project: Project) -> None:
    t = _tree(project)
    client = _client(owner)
    token = client.delete(f"/api/v1/tasks/{t['move'].pk}/").json()["undo_token"]
    ProjectMembership.objects.filter(user=owner).update(role=Role.VIEWER)
    assert _undo(client, token).status_code == 403
    assert _live(t["move"]) == [False]


# --- the batch --------------------------------------------------------------


def test_bulk_delete_is_one_receipt_and_one_undo(
    owner: Any, project: Project, sprint: Sprint
) -> None:
    t = _tree(project)
    Task.objects.filter(pk=t["move"].pk).update(sprint=sprint, story_points=5)
    client = _client(owner)
    resp = _bulk_delete(client, project, t["frame"], t["move"])
    assert resp.status_code == 207, resp.content
    receipt = resp.json()["delete_receipt"]
    assert [d["name"] for d in receipt["deleted"]] == ["Frame", "Move in"]
    assert len(receipt["links_removed"]) == 2
    assert [i["points"] for i in receipt["sprint_impact"]] == [5]

    undone = _undo(client, receipt["undo_token"])
    assert undone.status_code == 200, undone.content
    assert _live(t["frame"], t["move"]) == [True, True]
    assert Dependency.objects.filter(is_deleted=False).count() == 2
    (change,) = SprintScopeChange.objects.all()
    assert change.status == ScopeChangeStatus.REVERTED
    assert Task.objects.get(pk=t["move"].pk).sprint_pending is False


def test_bulk_delete_has_a_receipt_however_the_id_is_spelled(owner: Any, project: Project) -> None:
    """The delete applies to an uppercase or unhyphenated id, so its undo must exist too."""
    t = _tree(project)
    resp = _client(owner).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "operations": [
                {"op": "delete", "id": str(t["frame"].pk).upper()},
                {"op": "delete", "id": t["move"].pk.hex},
            ]
        },
        format="json",
    )
    assert resp.status_code == 207 and not resp.json()["rejected"], resp.content
    receipt = resp.json()["delete_receipt"]
    assert [d["name"] for d in receipt["deleted"]] == ["Frame", "Move in"]


def test_restoring_one_task_of_a_batch_leaves_the_others_out_of_the_sprint(
    owner: Any, project: Project, sprint: Sprint
) -> None:
    one, two = (
        Task.objects.create(
            project=project, name=name, sprint=sprint, story_points=3, wbs_path=path
        )
        for name, path in (("One", "1"), ("Two", "2"))
    )
    client = _client(owner)
    token = _bulk_delete(client, project, one, two).json()["delete_receipt"]["undo_token"]

    def statuses() -> dict[str, list[tuple[str, str]]]:
        rows = SprintScopeChange.objects.order_by("task__name").values_list(
            "task__name", "kind", "status"
        )
        return {n: [(str(k), str(s)) for name, k, s in rows if name == n] for n in ("One", "Two")}

    removal = str(ScopeChangeKind.REMOVAL.value)
    recorded, reverted = (
        str(ScopeChangeStatus.RECORDED.value),
        str(ScopeChangeStatus.REVERTED.value),
    )
    first = client.post(f"/api/v1/tasks/{one.pk}/restore/", {"undo_token": token}, format="json")
    assert first.status_code == 200, first.content
    assert statuses() == {"One": [(removal, reverted)], "Two": [(removal, recorded)]}

    # The same token still undoes the second one while it lasts.
    second = client.post(f"/api/v1/tasks/{two.pk}/restore/", {"undo_token": token}, format="json")
    assert second.status_code == 200, second.content
    assert statuses() == {"One": [(removal, reverted)], "Two": [(removal, reverted)]}
    assert not Task.objects.filter(pk__in=[one.pk, two.pk], sprint_pending=True).exists()


def test_batch_restore_scope_gate_reads_do_not_grow_with_the_batch(
    owner: Any, project: Project, django_assert_num_queries: Any
) -> None:
    rows = [
        Task.objects.create(project=project, name=f"T{i}", duration=1, wbs_path=str(i + 1))
        for i in range(20)
    ]
    with django_assert_num_queries(1):
        assert record_scope_injections_for_restore(rows, owner) == []


def test_product_owner_facet_does_not_restore_a_batch(
    owner: Any, member: Any, project: Project
) -> None:
    """The facet edits a story but does not delete one, so it does not undelete one either.

    The token is the PO's own, from a delete made while they were still an Admin.
    """
    story = Task.objects.create(
        project=project, name="Story", type=TaskType.STORY, wbs_path="1", duration=1
    )
    ProjectMembership.objects.filter(user=member).update(role=Role.ADMIN)
    token = _client(member).delete(f"/api/v1/tasks/{story.pk}/").json()["undo_token"]
    ProjectMembership.objects.filter(user=member).update(role=Role.MEMBER)
    team = Team.objects.create(project=project, name="Team", short_id="T01", is_default=True)
    TeamMembership.objects.create(
        team=team, user=member, role=TeamRole.MEMBER, is_product_owner=True
    )
    resp = _undo(_client(member), token)
    assert resp.status_code == 403, resp.content
    assert _live(story) == [False]


def test_bulk_delete_of_a_child_and_its_parent_undoes_whole(owner: Any, project: Project) -> None:
    t = _tree(project)
    client = _client(owner)
    receipt = _bulk_delete(client, project, t["frame"], t["build"]).json()["delete_receipt"]
    assert [d["name"] for d in receipt["deleted"] if not d["cascaded"]] == ["Build"]
    assert _undo(client, receipt["undo_token"]).status_code == 200
    assert _live(t["build"], t["frame"], t["roof"]) == [True, True, True]


def test_bulk_receipt_leaves_out_a_refused_row(owner: Any, member: Any, project: Project) -> None:
    t = _tree(project)
    Task.objects.filter(pk=t["move"].pk).update(assignee=member)
    resp = _bulk_delete(_client(member), project, t["frame"], t["move"]).json()
    assert [r["code"] for r in resp["rejected"]] == ["forbidden"]
    assert [d["name"] for d in resp["delete_receipt"]["deleted"]] == ["Move in"]


def test_bulk_without_a_delete_has_no_receipt(owner: Any, project: Project) -> None:
    resp = _client(owner).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "create", "data": {"name": "New", "duration": 1}}]},
        format="json",
    )
    assert resp.json()["delete_receipt"] is None


def test_batch_undo_restores_nothing_when_one_task_cannot_return(
    owner: Any, project: Project
) -> None:
    t = _tree(project)
    client = _client(owner)
    token = _bulk_delete(client, project, t["frame"], t["move"]).json()["delete_receipt"][
        "undo_token"
    ]
    Task.objects.create(project=project, name="Squatter", duration=1, wbs_path="2")
    resp = _undo(client, token)
    assert resp.status_code == 409, resp.content
    assert resp.json()["code"] == "wbs_path_occupied"
    assert "Squatter" in resp.json()["detail"]
    assert _live(t["frame"], t["move"]) == [False, False]


def test_batch_undo_refuses_when_a_task_left_trash(owner: Any, project: Project) -> None:
    t = _tree(project)
    client = _client(owner)
    token = _bulk_delete(client, project, t["frame"], t["move"]).json()["delete_receipt"][
        "undo_token"
    ]
    assert client.post(f"/api/v1/tasks/{t['move'].pk}/restore/").status_code == 200
    resp = _undo(client, token)
    assert (resp.status_code, resp.json()["code"]) == (409, "restore_unavailable")
    assert _live(t["frame"]) == [False]


# --- history, webhooks, Trash -----------------------------------------------


def test_delete_and_restore_reach_history_and_webhooks(
    owner: Any, project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    t = _tree(project)
    client = _client(owner)
    Webhook.objects.create(
        project=project,
        url="https://hooks.example.com/t",
        events=["task.deleted", "task.restored"],
        secret="s3cret",
        created_by=owner,
    )
    with patch("trueppm_api.apps.projects.views._dispatch_webhooks") as dispatch:
        with django_capture_on_commit_callbacks(execute=True):
            token = client.delete(f"/api/v1/tasks/{t['build'].pk}/").json()["undo_token"]
        with django_capture_on_commit_callbacks(execute=True):
            assert _undo(client, token).status_code == 200
        with django_capture_on_commit_callbacks(execute=True):
            _bulk_delete(client, project, t["frame"], t["move"])
        with django_capture_on_commit_callbacks(execute=True):
            assert client.post(f"/api/v1/tasks/{t['move'].pk}/restore/").status_code == 200
    events = [
        (c.args[1], c.args[2]) for c in dispatch.call_args_list if c.args[1].startswith("task.")
    ]
    assert [name for name, _ in events] == [
        "task.deleted",
        "task.restored",
        "task.deleted",
        "task.deleted",
        "task.restored",
    ]
    assert events[0][1]["subtree_count"] == 2
    assert len(events[0][1]["links_removed"]) == 2
    assert events[1][1]["id"] == str(t["build"].pk)
    assert events[1][1]["restored_from"]["via"] == "undo"
    assert events[1][1]["restored_from"]["deleted_at"]
    assert events[4][1]["restored_from"]["via"] == "trash"
    assert {payload["actor"] for _, payload in events} == {owner.pk}

    rows = list(Task.history.filter(id=t["move"].pk).order_by("history_date", "history_id"))
    assert [r.is_deleted for r in rows[-2:]] == [True, False]


@pytest.mark.parametrize("path", ["phase", "sync"])
def test_every_way_to_delete_a_task_tells_webhooks(
    owner: Any, project: Project, path: str, django_capture_on_commit_callbacks: Any
) -> None:
    """A phase removed on the Workflow page and an offline delete are deletes too."""
    t = _tree(project)
    client = _client(owner)
    Webhook.objects.create(
        project=project,
        url="https://hooks.example.com/t",
        events=["task.deleted"],
        secret="s3cret",
        created_by=owner,
    )
    with (
        patch("trueppm_api.apps.projects.views._dispatch_webhooks") as dispatch,
        django_capture_on_commit_callbacks(execute=True),
    ):
        if path == "phase":
            resp = client.delete(f"/api/v1/projects/{project.pk}/phases/{t['move'].pk}/")
        else:
            # The child is named before its parent, and one id is unknown here.
            ids = [str(t["frame"].pk), str(t["build"].pk), str(project.pk)]
            resp = client.post(
                f"/api/v1/projects/{project.pk}/sync/",
                {
                    "client_batch_id": str(uuid.uuid4()),
                    "last_pulled_at": 0,
                    "changes": {"tasks": {"created": [], "updated": [], "deleted": ids}},
                },
                format="json",
            )
    assert resp.status_code in (200, 204), resp.content
    root = t["move"] if path == "phase" else t["build"]
    links = {
        str(pk) for pk in Dependency.objects.filter(is_deleted=True).values_list("pk", flat=True)
    }
    ((project_id, _, payload),) = [
        c.args for c in dispatch.call_args_list if c.args[1] == "task.deleted"
    ]
    assert project_id == str(project.pk)
    assert (payload["id"], payload["project"], payload["actor"]) == (
        str(root.pk),
        str(project.pk),
        owner.pk,
    )
    assert payload["subtree_count"] == (0 if path == "phase" else 2)
    assert set(payload["links_removed"]) == links and links


def test_a_batch_nobody_listens_to_dispatches_nothing(
    owner: Any, project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    t = _tree(project)
    with (
        patch("trueppm_api.apps.projects.views._dispatch_webhooks") as dispatch,
        django_capture_on_commit_callbacks(execute=True),
    ):
        assert _bulk_delete(_client(owner), project, t["frame"], t["move"]).status_code == 207
    assert [c for c in dispatch.call_args_list if c.args[1] == "task.deleted"] == []


def test_an_empty_trash_still_states_the_retention_period(
    owner: Any, project: Project, settings: Any
) -> None:
    settings.TRUEPPM_TOMBSTONE_RETENTION_DAYS = 45
    body = _client(owner).get(f"/api/v1/tasks/trash/?project={project.pk}").json()
    assert body == {"results": [], "truncated": False, "retention_days": 45}


def test_token_round_trips() -> None:
    now = timezone.now()
    user = User(pk=3)
    token = UndoToken(
        "p", "3", [("a", 4)], ["s"], now + UNDO_WINDOW, [("b", 2)], [("l", 1)], {"m.M": ["k"]}
    )
    loaded = UndoToken.loads(token.dumps(), user=user)
    assert loaded == token and not loaded.expired
