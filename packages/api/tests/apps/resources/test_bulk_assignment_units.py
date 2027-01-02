"""One allocation set on several of a person's assignments (#3463, ADR-1500)."""

from __future__ import annotations

import datetime
import secrets
import uuid
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    ApiToken,
    Calendar,
    Project,
    Task,
    TaskActivityEvent,
)
from trueppm_api.apps.resources import bulk_units
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.scheduling.models import ScheduleRequest
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()


def date(offset: int) -> datetime.date:
    """``offset`` days after next week's Monday; days already past are not judged."""
    today = timezone.localdate()
    return today + datetime.timedelta(days=7 - today.weekday() + offset)


@pytest.fixture
def world(db: Any) -> dict[str, Any]:
    cal = Calendar.objects.create(name="Std")
    user = User.objects.create_user(username="rm", password="x")
    person = Resource.objects.create(name="Aisha", calendar=cal)
    projects = {
        name: Project.objects.create(name=name, start_date=date(0), calendar=cal)
        for name in ("Atlas", "Borealis", "Secret")
    }
    for name in ("Atlas", "Borealis"):
        ProjectMembership.objects.create(user=user, project=projects[name], role=Role.SCHEDULER)
        ProjectResource.objects.create(project=projects[name], resource=person)
    client = APIClient()
    client.force_authenticate(user)
    return {"user": user, "person": person, "client": client, **projects}


def assigned(
    world: dict[str, Any], project: str, units: str, first: int = 0, last: int = 4, **task: Any
) -> TaskResource:
    fields = {"name": "T", "duration": 5, "status": "NOT_STARTED", **task}
    row = Task.objects.create(
        project=world[project], early_start=date(first), early_finish=date(last), **fields
    )
    return TaskResource.objects.create(task=row, resource=world["person"], units=Decimal(units))


def send(
    world: dict[str, Any], rows: list[TaskResource], units: str, *, dry: bool = False, **body: Any
) -> Any:
    return world["client"].post(
        f"/api/v1/resources/{world['person'].pk}/assignments/units/"
        + ("?dry_run=1" if dry else ""),
        {"assignments": [str(r.pk) for r in rows], "units": units, **body},
        format="json",
    )


def units_of(*rows: TaskResource) -> list[str]:
    return [str(TaskResource.objects.get(pk=r.pk).units) for r in rows]


def by_project(response: Any) -> dict[str, dict[str, Any]]:
    return {p["project_name"]: p for p in response.json()["projects"]}


# --- Saving -----------------------------------------------------------------


def test_one_save_changes_every_selected_row_in_every_project(world: dict[str, Any]) -> None:
    a, b = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "0.30")
    left = assigned(world, "Atlas", "0.10")

    response = send(world, [a, b], "0.40")

    assert response.status_code == 200, response.data
    assert response.json()["saved"] is True
    assert response.json()["changed"] == 2
    assert units_of(a, b, left) == ["0.40", "0.40", "0.10"]


def test_each_row_gets_the_activity_entry_of_a_single_edit(world: dict[str, Any]) -> None:
    a, same = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "0.40", 14, 18)
    send(world, [a, same], "0.40")

    (event,) = TaskActivityEvent.objects.all()
    assert event.task_id == a.task_id
    assert event.event_type == "assignee_units_changed"
    assert event.actor == world["user"]
    assert event.detail["units"] == {"from": "0.20", "to": "0.40"}
    assert "overage" not in event.detail


def test_a_recalculation_and_a_board_event_per_project_after_commit(
    world: dict[str, Any], monkeypatch: pytest.MonkeyPatch, django_capture_on_commit_callbacks: Any
) -> None:
    sent: list[tuple[str, str, dict[str, Any]]] = []
    monkeypatch.setattr(
        "trueppm_api.apps.sync.broadcast.broadcast_board_event",
        lambda pid, event, payload, *a, **k: sent.append((pid, event, payload)),
    )
    a, b = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "0.20")
    c = assigned(world, "Borealis", "0.20", name="U")
    ScheduleRequest.objects.all().delete()
    with django_capture_on_commit_callbacks(execute=False) as callbacks:
        assert send(world, [a, b, c], "0.30").status_code == 200
    assert sent == []
    for callback in callbacks:
        callback()

    updates = {pid: payload for pid, event, payload in sent if event == "assignment_updated"}
    assert len([frame for frame in sent if frame[1] == "assignment_updated"]) == 2
    assert updates == {
        str(world["Atlas"].pk): {"id": str(a.pk), "task_id": str(a.task_id)},
        str(world["Borealis"].pk): {
            "id": str(b.pk),
            "ids": [str(b.pk), str(c.pk)],
            "task_ids": [str(b.task_id), str(c.task_id)],
        },
    }
    assert {str(r.project_id) for r in ScheduleRequest.objects.all()} == {
        str(world["Atlas"].pk),
        str(world["Borealis"].pk),
    }


def test_a_dry_run_writes_nothing(world: dict[str, Any]) -> None:
    a = assigned(world, "Atlas", "0.20")
    response = send(world, [a], "0.40", dry=True)
    assert response.json()["saved"] is False
    assert units_of(a) == ["0.20"]
    assert not TaskActivityEvent.objects.exists()


def test_a_repeated_key_replays_the_first_answer(world: dict[str, Any]) -> None:
    a = assigned(world, "Atlas", "0.20")
    world["client"].credentials(HTTP_IDEMPOTENCY_KEY="k1")
    first = send(world, [a], "0.40")
    TaskResource.objects.filter(pk=a.pk).update(units="0.10")
    assert send(world, [a], "0.40").json() == first.json()
    assert units_of(a) == ["0.10"]


# --- The ceiling --------------------------------------------------------------


def test_raises_that_each_fit_alone_are_judged_together(world: dict[str, Any]) -> None:
    a, b = assigned(world, "Atlas", "0.40"), assigned(world, "Borealis", "0.40")
    assert by_project(send(world, [a], "0.60", dry=True))["Atlas"]["fits"] is True

    response = send(world, [a, b], "0.60")

    assert response.status_code == 409
    assert response.json()["code"] == "allocation_over_ceiling"
    verdicts = by_project(response)
    for name in ("Atlas", "Borealis"):
        assert verdicts[name]["fits"] is False
        week = verdicts[name]["verdict"]["first_breaking_week"]
        assert (week["load_pct"], week["current_load_pct"]) == (120.0, 80.0)
        assert [(c["kind"], c["pct"]) for c in week["contributions"]] == [
            ("this_change", 60.0),
            ("other_project", 60.0),
        ]
    assert units_of(a, b) == ["0.40", "0.40"]


def test_several_rows_of_one_project_are_one_change(world: dict[str, Any]) -> None:
    rows = [assigned(world, "Atlas", "0.20") for _ in range(2)]
    assigned(world, "Atlas", "0.10")
    week = by_project(send(world, rows, "0.60", dry=True))["Atlas"]["verdict"][
        "first_breaking_week"
    ]
    assert [(c["kind"], c["pct"]) for c in week["contributions"]] == [
        ("this_change", 120.0),
        ("this_project", 10.0),
    ]


def test_a_raise_offset_by_a_lowered_row_is_not_refused(world: dict[str, Any]) -> None:
    up, down = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "1.10")
    assert by_project(send(world, [up], "0.60", dry=True))["Atlas"]["fits"] is False
    assert send(world, [up, down], "0.60").status_code == 200  # 130% before, 120% after
    assert units_of(up, down) == ["0.60", "0.60"]


def test_the_verdict_is_on_the_week_that_breaks_first(world: dict[str, Any]) -> None:
    late = assigned(world, "Atlas", "0.10", 14, 18, name="A")
    early = assigned(world, "Atlas", "0.10", 7, 11, name="B")
    week = by_project(send(world, [late, early], "1.10", dry=True))["Atlas"]["verdict"][
        "first_breaking_week"
    ]
    assert week["week_start"] == date(7).isoformat()


@pytest.mark.parametrize(("units", "fits"), [("0.99", True), ("1.00", True), ("1.30", False)])
def test_the_threshold_is_above_the_ceiling(world: dict[str, Any], units: str, fits: bool) -> None:
    a = assigned(world, "Atlas", "0.20")
    assert by_project(send(world, [a], units, dry=True))["Atlas"]["fits"] is fits


def test_every_breaking_project_needs_its_own_reason(world: dict[str, Any]) -> None:
    a, b = assigned(world, "Atlas", "0.40"), assigned(world, "Borealis", "0.40")
    atlas = {"project": str(world["Atlas"].pk), "reason": "Launch"}
    assert send(world, [a, b], "0.60", accept_overages=[atlas]).status_code == 409
    assert units_of(a, b) == ["0.40", "0.40"]

    borealis = {"project": str(world["Borealis"].pk), "reason": "Cover"}
    assert send(world, [a, b], "0.60", accept_overages=[atlas, borealis]).status_code == 200
    recorded = {
        e.task.project.name: e.detail["overage"]
        for e in TaskActivityEvent.objects.select_related("task__project")
    }
    assert recorded == {
        "Atlas": {"week": date(0).isoformat(), "reason": "Launch"},
        "Borealis": {"week": date(0).isoformat(), "reason": "Cover"},
    }


def test_load_on_a_project_the_caller_cannot_read_counts_and_is_withheld(
    world: dict[str, Any],
) -> None:
    assigned(world, "Secret", "0.70")
    a = assigned(world, "Atlas", "0.20")
    response = send(world, [a], "0.60")
    assert response.status_code == 409
    week = by_project(response)["Atlas"]["verdict"]["first_breaking_week"]
    assert week["load_pct"] is None
    assert "Secret" not in response.content.decode()


def test_what_cannot_be_judged_is_said_and_not_held(world: dict[str, Any]) -> None:
    a = assigned(world, "Atlas", "0.20", status="COMPLETE")
    response = send(world, [a], "1.50")
    assert response.status_code == 200
    atlas = by_project(response)["Atlas"]
    assert (atlas["fits"], atlas["not_judged_reasons"]) == (None, ["not_counted"])
    assert units_of(a) == ["1.50"]


def test_someone_on_no_roster_the_caller_schedules_is_not_judged(world: dict[str, Any]) -> None:
    a = assigned(world, "Atlas", "0.20")
    ProjectResource.objects.all().update(is_deleted=True)
    atlas = by_project(send(world, [a], "1.50", dry=True))["Atlas"]
    assert (atlas["fits"], atlas["not_judged_reasons"]) == (None, ["not_on_your_roster"])


def test_a_failed_check_saves_nothing(
    world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    a = assigned(world, "Atlas", "0.20")

    def boom(**_kwargs: Any) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(bulk_units, "build_verdict", boom)
    assert send(world, [a], "0.40").status_code == 503
    assert units_of(a) == ["0.20"]


# --- Who may write what -------------------------------------------------------


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
def test_one_project_below_resource_manager_refuses_the_whole_selection(
    world: dict[str, Any], role: int
) -> None:
    a, b = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "0.20")
    ProjectMembership.objects.filter(project=world["Borealis"]).update(role=role)
    assert (
        world["client"]
        .patch(f"/api/v1/task-resources/{b.pk}/", {"units": "0.30"}, format="json")
        .status_code
        == 403
    )
    for dry in (True, False):
        assert send(world, [a, b], "0.30", dry=dry).status_code == 403
    assert units_of(a, b) == ["0.20", "0.20"]


def test_a_workspace_admin_who_reads_the_list_may_not_write_a_project_they_are_not_on(
    world: dict[str, Any],
) -> None:
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=world["user"], role=WorkspaceRole.ADMIN
    )
    mine, secret = assigned(world, "Atlas", "0.20"), assigned(world, "Secret", "0.20")
    listed = world["client"].get(f"/api/v1/resources/{world['person'].pk}/assignments/").json()
    assert {r["id"]: r["can_edit_units"] for r in listed["results"]} == {
        str(mine.pk): True,
        str(secret.pk): False,
    }
    refused = send(world, [mine, secret], "0.30")
    assert refused.status_code == 400
    assert units_of(mine, secret) == ["0.20", "0.20"]
    # Word for word what an id that does not exist gets.
    unknown = TaskResource(pk=uuid.uuid4())
    assert send(world, [mine, unknown], "0.30").json() == refused.json()


@pytest.mark.parametrize("caller", ["viewer", "owner_elsewhere"])
def test_a_caller_who_may_change_nothing_is_refused_before_the_body_is_read(
    world: dict[str, Any], caller: str
) -> None:
    a = assigned(world, "Atlas", "0.20")
    user = User.objects.create_user(username=caller, password="x")
    if caller == "viewer":
        ProjectMembership.objects.create(user=user, project=world["Atlas"], role=Role.VIEWER)
    else:
        other = Project.objects.create(name="Other", start_date=date(0))
        ProjectMembership.objects.create(user=user, project=other, role=Role.OWNER)
    world["client"].force_authenticate(user)
    url = f"/api/v1/resources/{world['person'].pk}/assignments/units/"

    refused = [
        world["client"].post(url, {}, format="json"),
        world["client"].post(url + "?dry_run=maybe", {"units": "9"}, format="json"),
        send(world, [a], "0.30"),
        send(world, [a], "0.30", dry=True),
        # No assignments, or no such person: the same answer.
        world["client"].post(f"/api/v1/resources/{uuid.uuid4()}/assignments/units/", {}),
    ]

    assert [r.status_code for r in refused] == [403] * len(refused)
    assert all(r.json() == refused[0].json() for r in refused)
    assert units_of(a) == ["0.20"]
    assert not TaskActivityEvent.objects.exists()


def test_another_persons_assignment_is_refused(world: dict[str, Any]) -> None:
    # A row of the person's own that the caller may change, so the selection is looked at.
    assigned(world, "Atlas", "0.10")
    a = assigned(world, "Atlas", "0.20")
    other = Resource.objects.create(name="Ben")
    TaskResource.objects.filter(pk=a.pk).update(resource=other)
    assert send(world, [a], "0.30").status_code == 400
    assert units_of(a) == ["0.20"]


def test_an_archived_project_refuses_the_whole_selection(world: dict[str, Any]) -> None:
    a, b = assigned(world, "Atlas", "0.20"), assigned(world, "Borealis", "0.20")
    Project.objects.filter(pk=world["Borealis"].pk).update(is_archived=True)
    assert send(world, [a, b], "0.30").status_code == 403
    assert units_of(a, b) == ["0.20", "0.20"]
    assert bulk_units.editable_projects(
        type("R", (), {"user": world["user"]})()  # type: ignore[arg-type]
    ) == {world["Atlas"].pk}


@pytest.mark.parametrize(("scope", "allowed"), [("legacy:full", True), ("mcp:read", False)])
def test_a_personal_token_writes_as_its_owner_and_an_agent_token_never(
    world: dict[str, Any], scope: str, allowed: bool
) -> None:
    mine, secret = assigned(world, "Atlas", "0.20"), assigned(world, "Secret", "0.20")
    raw = TOKEN_PREFIX + secrets.token_hex(32)
    ApiToken.objects.create(
        owner=world["user"],
        name="t",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        scopes=[scope],
    )
    world["client"] = APIClient()
    world["client"].credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    if not allowed:
        for dry in (True, False):
            assert send(world, [mine], "0.30", dry=dry).status_code == 401
        assert units_of(mine) == ["0.20"]
        return
    assert send(world, [mine, secret], "0.30").status_code == 400
    assert units_of(mine, secret) == ["0.20", "0.20"]
    assert send(world, [mine], "0.30").status_code == 200
    assert units_of(mine) == ["0.30"]


def test_an_anonymous_caller_is_refused(world: dict[str, Any]) -> None:
    a = assigned(world, "Atlas", "0.20")
    world["client"] = APIClient()
    assert send(world, [a], "0.30").status_code == 401


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"assignments": []}, "assignments"),
        ({"assignments": [str(uuid.uuid4()) for _ in range(51)]}, "assignments"),
        ({"units": "0.00"}, "units"),
        ({"units": "2.01"}, "units"),
        ({"accept_overages": [{"project": str(uuid.uuid4()), "reason": " "}]}, "accept_overages"),
    ],
)
def test_bad_bodies_are_field_keyed_400s(
    world: dict[str, Any], body: dict[str, Any], field: str
) -> None:
    row = assigned(world, "Atlas", "0.20")
    response = world["client"].post(
        f"/api/v1/resources/{world['person'].pk}/assignments/units/",
        {"assignments": [str(row.pk)], "units": "0.30", **body},
        format="json",
    )
    assert response.status_code == 400
    assert field in response.json()


def test_query_count_does_not_grow_with_the_rows(world: dict[str, Any]) -> None:
    def count(rows: list[TaskResource], units: str) -> int:
        with CaptureQueriesContext(
            connection,
        ) as queries:
            assert send(world, rows, units).status_code == 200
        return len(queries)

    few = [assigned(world, "Atlas", "0.01") for _ in range(2)]
    many = few + [assigned(world, "Atlas", "0.01") for _ in range(8)]
    count(few, "0.02")  # Warm what is cached per process.
    assert count(few, "0.03") == count(many, "0.04")
