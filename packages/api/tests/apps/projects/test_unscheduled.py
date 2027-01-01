"""Unscheduled work: the split, the bulk accept and the link dry run (#2986)."""

from __future__ import annotations

import secrets
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    ApiToken,
    Calendar,
    Dependency,
    Project,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskStatus,
)
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
from trueppm_api.apps.scheduling.tasks import recalculate_schedule
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

User = get_user_model()
START = date(2027, 1, 4)  # Monday


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Tower", start_date=START, calendar=cal)


def _client(project: Project, role: int | None, name: str = "u") -> APIClient:
    user = User.objects.create_user(username=f"{name}{role}", password="pw")
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def admin(project: Project) -> APIClient:
    return _client(project, Role.ADMIN)


def _task(project: Project, wbs: str, **kw: Any) -> Task:
    kw.setdefault("name", f"T{wbs}")
    kw.setdefault("duration", 2)
    return Task.objects.create(project=project, wbs_path=wbs, **kw)


def _link(pred: Task, succ: Task, **kw: Any) -> Dependency:
    return Dependency.objects.create(predecessor=pred, successor=succ, **kw)


def _recalc(project: Project) -> Project:
    """Run the real recalculation, as the queue would, and settle its outbox."""
    ScheduleRequest.objects.filter(project=project).update(status=ScheduleRequestStatus.DISPATCHED)
    recalculate_schedule.apply(args=[str(project.pk)], throw=True)
    ScheduleRequest.objects.filter(project=project).update(status=ScheduleRequestStatus.DONE)
    project.refresh_from_db()
    return project


def _get(client: APIClient, project: Project) -> dict[str, Any]:
    res = client.get(f"/api/v1/projects/{project.pk}/unscheduled/")
    assert res.status_code == 200, res.content
    return res.json()


def _accept(client: APIClient, project: Project, ids: list[str], prov: dict[str, Any]) -> Any:
    return client.post(
        f"/api/v1/projects/{project.pk}/unscheduled/accept/",
        {
            "task_ids": ids,
            "plan_version": prov["plan_version"],
            "computed_at": prov["computed_at"],
        },
        format="json",
    )


# ------------------------------------------------------------------------------ buckets


def test_buckets_split_by_predecessor_backlog_and_sprint(
    project: Project, admin: APIClient
) -> None:
    sprint = Sprint.objects.create(
        project=project, name="S15", start_date=START, finish_date=START + timedelta(days=13)
    )
    dated = _task(project, "1", planned_start=START)
    placeable = _task(project, "2")
    follower = _task(project, "3", planned_start=START)
    successor_only = _task(project, "4")
    alone = _task(project, "5")
    backlog = _task(project, "6", status=TaskStatus.BACKLOG)
    after_backlog = _task(project, "7")
    targeted = _task(project, "8", status=TaskStatus.BACKLOG, sprint=sprint)
    _task(project, "9", sprint=sprint)  # dated by its sprint window: in no bucket
    _task(project, "10", status=TaskStatus.IN_PROGRESS)
    _task(project, "11")  # a phase: rolls up from its child
    _task(project, "11.1", planned_start=START)
    _link(dated, placeable, lag=1)
    _link(successor_only, follower)
    _link(backlog, after_backlog)
    crew = Resource.objects.create(name="Wei L.", max_units=Decimal("1.0"))
    TaskResource.objects.create(task=alone, resource=crew, units=Decimal("1.0"))
    TaskResource.objects.create(task=successor_only, resource=crew, units=Decimal("0"))

    body = _get(admin, project)

    assert body["counts"] == {
        "placeable": 1,
        "unlinked": 3,
        "unlinked_with_resources": 1,
        "backlog": 1,
        "targeted": 1,
    }
    row = body["placeable"][0]
    assert (row["id"], row["predecessor_id"]) == (str(placeable.pk), str(dated.pk))
    assert (row["dep_type"], row["lag"], row["predecessor_count"]) == ("FS", 1, 1)
    # A Backlog predecessor is not in the engine's network, so it dates nothing.
    assert set(body["unlinked_ids"]) == {
        str(successor_only.pk),
        str(alone.pk),
        str(after_backlog.pk),
    }
    assert body["successor_only_ids"] == [str(successor_only.pk)]
    assert body["targeted"] == {str(sprint.pk): [str(targeted.pk)]}


def test_deleted_links_do_not_place_a_task(project: Project, admin: APIClient) -> None:
    pred, succ = _task(project, "1", planned_start=START), _task(project, "2")
    _link(pred, succ).soft_delete()
    assert _get(admin, project)["counts"]["placeable"] == 0


def test_empty_project_has_zero_counts(project: Project, admin: APIClient) -> None:
    assert set(_get(admin, project)["counts"].values()) == {0}


# --------------------------------------------------------------------------- provenance


def test_a_recalculation_leaves_the_dates_current(project: Project, admin: APIClient) -> None:
    """The write-back stamps rows, which draws from the plan version; that is not an edit."""
    pred, succ = _task(project, "1", planned_start=START), _task(project, "2")
    _link(pred, succ)
    _recalc(project)

    body = _get(admin, project)

    assert project.recalculated_version == project.last_sync_version
    assert body["_provenance"]["stale"] is False
    assert body["_provenance"]["computable"] is True
    assert body["_provenance"]["plan_version"] == project.last_sync_version
    assert body["placeable"][0]["start"] == "2027-01-06"
    assert body["placeable"][0]["finish"] == "2027-01-07"


def test_a_queued_recalculation_makes_the_dates_stale(project: Project, admin: APIClient) -> None:
    task = _task(project, "1", planned_start=START)
    _recalc(project)
    task.duration = 9
    task.save()
    ScheduleRequest.objects.create(project=project)
    assert _get(admin, project)["_provenance"]["stale"] is True


def test_an_edit_that_queues_no_recalculation_is_not_stale(
    project: Project, admin: APIClient
) -> None:
    """A rename draws a plan version but queues no run, so nothing is coming to wait for."""
    task = _task(project, "1", planned_start=START)
    _recalc(project)
    task.name = "Renamed"
    task.save()
    project.refresh_from_db()
    assert project.last_sync_version > project.recalculated_version
    assert _get(admin, project)["_provenance"]["stale"] is False


def test_a_run_that_missed_a_newer_edit_stays_stale(project: Project, admin: APIClient) -> None:
    """An edit landing while the engine runs was not read by it, so its dates are not new."""
    from trueppm_api.apps.scheduling import tasks

    task = _task(project, "1", planned_start=START)
    before = _recalc(project).recalculated_version
    run = tasks._run_schedule

    def run_then_edit(*args: Any, **kwargs: Any) -> bool:
        handed_off = run(*args, **kwargs)
        task.refresh_from_db()
        task.duration = 9
        task.save()
        ScheduleRequest.objects.create(project=project)
        return handed_off

    with patch.object(tasks, "_run_schedule", side_effect=run_then_edit):
        recalculate_schedule.apply(args=[str(project.pk)], throw=True)
    project.refresh_from_db()
    assert project.recalculated_version == before
    assert _get(admin, project)["_provenance"]["stale"] is True


def test_a_failed_recalculation_names_the_loop(project: Project, admin: APIClient) -> None:
    a, b = _task(project, "1"), _task(project, "2")
    _link(a, b)
    _link(b, a)
    Project.objects.filter(pk=project.pk).update(schedule_failed_at=datetime.now(UTC))

    body = _get(admin, project)

    assert body["_provenance"]["computable"] is False
    assert set(body["cycle"]) == {str(a.pk), str(b.pk)}
    assert body["cycle"][0] == body["cycle"][-1]


def test_a_failure_that_is_not_a_loop_has_no_cycle(project: Project, admin: APIClient) -> None:
    Project.objects.filter(pk=project.pk).update(schedule_failed_at=datetime.now(UTC))
    assert _get(admin, project)["cycle"] is None


# ------------------------------------------------------------------------------- accept


def _placeable_plan(project: Project) -> list[Task]:
    pred = _task(project, "1", planned_start=START)
    rows = [_task(project, "2"), _task(project, "3")]
    for row in rows:
        _link(pred, row)
    _recalc(project)
    return rows


def test_accept_commits_each_engine_start_with_one_recalculation(
    project: Project, admin: APIClient, django_capture_on_commit_callbacks: Any
) -> None:
    rows = _placeable_plan(project)
    ids = [str(r.pk) for r in rows]
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        django_capture_on_commit_callbacks(execute=True),
    ):
        res = _accept(admin, project, ids, _get(admin, project)["_provenance"])

    assert res.status_code == 200, res.content
    assert res.json() == {
        "accepted": [{"id": i, "planned_start": "2027-01-06"} for i in ids],
        "rejected": [],
    }
    for row in rows:
        row.refresh_from_db()
        assert row.planned_start == date(2027, 1, 6)
        assert row.status == TaskStatus.NOT_STARTED
    enqueue.assert_called_once_with(str(project.pk))
    events = [c.args for c in broadcast.call_args_list if c.args[1] == "tasks_bulk_mutated"]
    assert len(events) == 1
    assert set(events[0][2]["task_ids"]) == set(ids)


def test_one_bulk_call_undoes_an_accept(project: Project, admin: APIClient) -> None:
    ids = [str(r.pk) for r in _placeable_plan(project)]
    _accept(admin, project, ids, _get(admin, project)["_provenance"])
    res = admin.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "update", "id": i, "data": {"planned_start": None}} for i in ids]},
        format="json",
    )
    assert res.status_code == 207
    assert not Task.objects.filter(pk__in=ids, planned_start__isnull=False).exists()


def test_an_accept_can_be_found_and_undone_after_a_reload(
    project: Project, admin: APIClient
) -> None:
    """The trays keep their own Undo in the page; the ledger row outlives it."""
    ids = [str(r.pk) for r in _placeable_plan(project)][:2]
    _accept(admin, project, ids, _get(admin, project)["_provenance"])
    assert Task.objects.filter(pk__in=ids, planned_start__isnull=False).count() == 2

    [row] = admin.get(f"/api/v1/projects/{project.pk}/batch-operations/").json()["results"]
    assert (row["kind"], row["task_count"], row["changed_fields"], row["is_undoable"]) == (
        "bulk_edit",
        2,
        ["planned_start"],
        True,
    )
    res = admin.post(f"/api/v1/bulk-edit-operations/{row['id']}/undo/")
    assert res.json()["undo"] == {"reverted": 2, "kept": 0, "refused": 0}
    assert not Task.objects.filter(pk__in=ids, planned_start__isnull=False).exists()


def test_undoing_an_accept_after_progress_keeps_the_task_started(
    project: Project, admin: APIClient
) -> None:
    ids = [str(r.pk) for r in _placeable_plan(project)]
    _accept(admin, project, ids, _get(admin, project)["_provenance"])
    assert admin.patch(f"/api/v1/tasks/{ids[0]}/", {"percent_complete": 40}).status_code == 200
    started = Task.objects.get(pk=ids[0])
    assert started.status == TaskStatus.IN_PROGRESS

    res = admin.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "update", "id": ids[0], "data": {"planned_start": None}}]},
        format="json",
    )

    assert res.status_code == 207
    row = Task.objects.get(pk=ids[0])
    assert row.planned_start is None
    assert (row.status, row.percent_complete) == (TaskStatus.IN_PROGRESS, 40)
    assert row.actual_start == started.actual_start is not None


@pytest.mark.parametrize("field", ["plan_version", "computed_at"])
def test_a_stale_accept_is_refused_whole(project: Project, admin: APIClient, field: str) -> None:
    rows = _placeable_plan(project)
    prov = _get(admin, project)["_provenance"]
    prov[field] = prov[field] - 1 if field == "plan_version" else "2020-01-01T00:00:00Z"

    res = _accept(admin, project, [str(r.pk) for r in rows], prov)

    assert res.status_code == 409
    assert res.json()["code"] == "stale_schedule"
    assert not Task.objects.filter(
        pk__in=[r.pk for r in rows], planned_start__isnull=False
    ).exists()


def test_accept_is_refused_while_a_recalculation_is_outstanding(
    project: Project, admin: APIClient
) -> None:
    rows = _placeable_plan(project)
    rows[0].save()
    ScheduleRequest.objects.create(project=project)
    res = _accept(admin, project, [str(rows[0].pk)], _get(admin, project)["_provenance"])
    assert res.status_code == 409


def test_accept_is_refused_after_a_failed_recalculation(project: Project, admin: APIClient) -> None:
    rows = _placeable_plan(project)
    Project.objects.filter(pk=project.pk).update(schedule_failed_at=datetime.now(UTC))
    res = _accept(admin, project, [str(rows[0].pk)], _get(admin, project)["_provenance"])
    assert res.status_code == 409


def test_accept_never_dates_an_unlinked_task(project: Project, admin: APIClient) -> None:
    placeable = _placeable_plan(project)[0]
    alone = _task(project, "4")
    _recalc(project)
    res = _accept(
        admin,
        project,
        [str(placeable.pk), str(alone.pk)],
        _get(admin, project)["_provenance"],
    )
    assert [r["id"] for r in res.json()["accepted"]] == [str(placeable.pk)]
    assert [(r["id"], r["code"]) for r in res.json()["rejected"]] == [
        (str(alone.pk), "not_placeable")
    ]
    alone.refresh_from_db()
    assert alone.planned_start is None


def test_accept_takes_no_task_from_another_project(project: Project, admin: APIClient) -> None:
    _placeable_plan(project)
    other = Project.objects.create(name="Other", start_date=START, calendar=project.calendar)
    foreign = _task(other, "1")
    res = _accept(admin, project, [str(foreign.pk)], _get(admin, project)["_provenance"])
    assert res.json()["accepted"] == []
    assert res.json()["rejected"][0]["code"] == "not_placeable"


def test_a_member_accepts_only_tasks_they_may_edit(project: Project) -> None:
    rows = _placeable_plan(project)
    client = _client(project, Role.MEMBER)
    member = User.objects.get(username=f"u{Role.MEMBER}")
    Task.objects.filter(pk=rows[0].pk).update(assignee=member)
    res = _accept(client, project, [str(r.pk) for r in rows], _get(client, project)["_provenance"])
    assert res.status_code == 200, res.content
    assert [r["id"] for r in res.json()["accepted"]] == [str(rows[0].pk)]
    assert [r["code"] for r in res.json()["rejected"]] == ["forbidden"]


@pytest.mark.parametrize("role", [None, Role.VIEWER, Role.SCHEDULER])
def test_accept_needs_a_plan_author(project: Project, role: int | None) -> None:
    client = _client(project, role)
    prov = {"plan_version": 0, "computed_at": None}
    task = _task(project, "1")
    assert _accept(client, project, [str(task.pk)], prov).status_code == 403


def test_reading_needs_membership(project: Project) -> None:
    url = f"/api/v1/projects/{project.pk}/unscheduled/"
    assert _client(project, None).get(url).status_code == 403
    assert APIClient().get(url).status_code == 401
    assert _client(project, Role.VIEWER).get(url).status_code == 200


# ------------------------------------------------------------------------------ dry run


def _dry_run(client: APIClient, project: Project, **body: Any) -> Any:
    return client.post(f"/api/v1/projects/{project.pk}/dependencies/dry-run/", body, format="json")


def test_dry_run_answers_without_linking(project: Project, admin: APIClient) -> None:
    pred = _task(project, "1", planned_start=START, duration=5)
    rows = [_task(project, "2", duration=3), _task(project, "3", duration=1)]
    _recalc(project)

    res = _dry_run(
        admin, project, predecessor_id=str(pred.pk), successor_ids=[str(r.pk) for r in rows]
    )

    assert res.status_code == 200, res.content
    body = res.json()
    assert [(s["task_id"], s["start"], s["finish"]) for s in body["starts"]] == [
        (str(rows[0].pk), "2027-01-11", "2027-01-13"),
        (str(rows[1].pk), "2027-01-11", "2027-01-11"),
    ]
    assert body["finish_change"] == {
        "current": "2027-01-08",
        "whatif": "2027-01-13",
        "delta_working_days": 3,
    }
    assert body["reason"] is None
    assert body["_provenance"]["engine_version"]
    assert not Dependency.objects.exists()


def test_dry_run_names_who_goes_over_capacity(project: Project) -> None:
    pred = _task(project, "1", planned_start=START, duration=5)
    busy = _task(project, "2", planned_start=date(2027, 1, 11), duration=5)
    placed = _task(project, "3", duration=5)
    wei = Resource.objects.create(name="Wei L.", max_units=Decimal("1.0"))
    for task in (busy, placed):
        TaskResource.objects.create(task=task, resource=wei, units=Decimal("1.0"))
    _recalc(project)

    body = {"predecessor_id": str(pred.pk), "successor_ids": [str(placed.pk)]}
    # The Scheduler is inside the capacity signal's default audience; an Admin is not.
    seen = _dry_run(_client(project, Role.SCHEDULER), project, **body).json()
    assert seen["over_allocated_count"] == 1
    assert seen["over_allocated"] == [
        {
            "resource": str(wei.pk),
            "resource_name": "Wei L.",
            "week": "2027-01-11",
            "load_pct": 200,
        }
    ]
    # A Member may know that someone goes over, not who.
    hidden = _dry_run(_client(project, Role.MEMBER), project, **body).json()
    assert (hidden["over_allocated_count"], hidden["over_allocated"]) == (1, [])


def test_dry_run_counts_bookings(project: Project) -> None:
    """A booking is load here too: tasks use up their own project's, and add to another's."""
    pred = _task(project, "1", planned_start=START, duration=5)
    placed = _task(project, "2", duration=5)
    wei = Resource.objects.create(name="Wei L.", max_units=Decimal("1.0"))
    TaskResource.objects.create(task=placed, resource=wei, units=Decimal("1.0"))
    _recalc(project)
    week = {"share_start": date(2027, 1, 11), "share_end": date(2027, 1, 15)}
    other = Project.objects.create(name="Other", start_date=START, calendar=project.calendar)
    body = {"predecessor_id": str(pred.pk), "successor_ids": [str(placed.pk)]}
    scheduler = _client(project, Role.SCHEDULER)

    ProjectResource.objects.create(project=project, resource=wei, share_pct=40, **week)
    assert _dry_run(scheduler, project, **body).json()["over_allocated_count"] == 0

    ProjectResource.objects.create(project=other, resource=wei, share_pct=50, **week)
    # Not on the other project: its booking is neither counted nor hinted at.
    assert _dry_run(scheduler, project, **body).json()["over_allocated_count"] == 0

    user = User.objects.get(username=f"u{Role.SCHEDULER}")
    ProjectMembership.objects.create(project=other, user=user, role=Role.SCHEDULER)
    (person,) = _dry_run(scheduler, project, **body).json()["over_allocated"]
    assert (person["resource"], person["week"], person["load_pct"]) == (
        str(wei.pk),
        "2027-01-11",
        150,
    )


def test_dry_run_after_a_phase_follows_its_children(project: Project, admin: APIClient) -> None:
    phase = _task(project, "1")
    _task(project, "1.1", planned_start=START, duration=5)
    row = _task(project, "2", duration=1)
    _recalc(project)
    res = _dry_run(admin, project, predecessor_id=str(phase.pk), successor_ids=[str(row.pk)])
    assert res.json()["starts"][0]["start"] == "2027-01-11"


def test_dry_run_refuses_a_loop_and_unknown_tasks(project: Project, admin: APIClient) -> None:
    a, b = _task(project, "1"), _task(project, "2")
    _link(a, b)
    _recalc(project)
    loop = _dry_run(admin, project, predecessor_id=str(b.pk), successor_ids=[str(a.pk)])
    assert loop.status_code == 400
    itself = _dry_run(admin, project, predecessor_id=str(a.pk), successor_ids=[str(a.pk)])
    assert itself.status_code == 400
    other = Project.objects.create(name="Other", start_date=START, calendar=project.calendar)
    foreign = _dry_run(
        admin, project, predecessor_id=str(a.pk), successor_ids=[str(_task(other, "1").pk)]
    )
    assert foreign.status_code == 400


def test_dry_run_above_the_ceiling_says_so(
    project: Project, admin: APIClient, settings: Any
) -> None:
    settings.WHATIF_RECOMPUTE_MAX_TASKS = 1
    a, b = _task(project, "1"), _task(project, "2")
    res = _dry_run(admin, project, predecessor_id=str(a.pk), successor_ids=[str(b.pk)])
    assert res.status_code == 200
    assert res.json()["reason"] == "project_above_live_preview_ceiling"
    assert res.json()["finish_change"] is None


def test_dry_run_needs_membership(project: Project) -> None:
    body = {"predecessor_id": str(project.pk), "successor_ids": [str(START_ID)]}
    assert _dry_run(_client(project, None), project, **body).status_code == 403


def test_dry_run_is_not_for_agent_tokens(project: Project, admin: APIClient) -> None:
    """Its input hash covers the dependency list, which an agent's scope can withhold."""
    pred, row = _task(project, "1"), _task(project, "2")
    raw = TOKEN_PREFIX + secrets.token_hex(32)
    ApiToken.objects.create(
        owner=User.objects.get(username=f"u{Role.ADMIN}"),
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        scopes=["mcp:read"],
    )
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    assert agent.get(f"/api/v1/projects/{project.pk}/unscheduled/").status_code == 200
    body = {"predecessor_id": str(pred.pk), "successor_ids": [str(row.pk)]}
    assert _dry_run(agent, project, **body).status_code == 401


START_ID = "00000000-0000-4000-8000-000000000001"


# ------------------------------------------------------------------- the other bulk acts


def test_assigning_into_an_active_sprint_is_a_pending_injection(
    project: Project, admin: APIClient
) -> None:
    """AC5.8: "Assign N to sprint" goes through ``tasks/bulk`` and its scope gate."""
    sprint = Sprint.objects.create(
        project=project,
        name="S15",
        start_date=START,
        finish_date=START + timedelta(days=13),
        state=SprintState.ACTIVE,
    )
    task = _task(project, "1")
    res = admin.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "update", "id": str(task.pk), "data": {"sprint": str(sprint.pk)}}]},
        format="json",
    )
    assert res.status_code == 207
    change = SprintScopeChange.objects.get(task=task)
    assert (change.status, change.kind) == ("pending", "injection")
    assert _get(admin, project)["counts"]["unlinked"] == 0


def _bulk_links(client: APIClient, project: Project, **bucket: Any) -> Any:
    return client.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"dependencies": bucket}, format="json"
    )


def test_links_are_added_and_taken_back_as_one_request_each(
    project: Project, admin: APIClient, django_capture_on_commit_callbacks: Any
) -> None:
    pred, a, b = (_task(project, w) for w in ("1", "2", "3"))
    edges = [{"predecessor": str(pred.pk), "successor": str(t.pk)} for t in (a, b)]
    made = _bulk_links(admin, project, created=edges)
    assert made.status_code == 207, made.content
    ids = [d["id"] for d in made.json()["dependencies"]["applied"]]
    assert len(ids) == 2

    Webhook.objects.create(
        project=project,
        url="https://hooks.example.com/t",
        events=["dependency.deleted"],
        secret="s3cret",
        created_by=User.objects.get(username=f"u{Role.ADMIN}"),
    )
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch("trueppm_api.apps.webhooks.dispatch._enqueue_deliveries"),
        django_capture_on_commit_callbacks(execute=True),
    ):
        undone = _bulk_links(admin, project, deleted=ids)

    assert undone.json()["dependencies"] == {"applied": [], "rejected": [], "deleted": ids}
    assert not Dependency.live.exists()
    enqueue.assert_called_once_with(str(project.pk))
    # One board event for the links of the batch, and one webhook for each.
    events = [c.args[1] for c in broadcast.call_args_list]
    assert events == ["tasks_bulk_mutated", "tasks_restructured"]
    sent = WebhookDelivery.objects.filter(event_type="dependency.deleted")
    assert sorted(d.payload["id"] for d in sent) == sorted(ids)


def test_link_deletes_keep_to_the_project_and_the_role(project: Project, admin: APIClient) -> None:
    other = Project.objects.create(name="Other", start_date=START, calendar=project.calendar)
    foreign = _link(_task(other, "1"), _task(other, "2"))
    own = _link(_task(project, "1"), _task(project, "2"))

    res = _bulk_links(admin, project, deleted=[str(foreign.pk), "nope"])
    assert [r["code"] for r in res.json()["dependencies"]["rejected"]] == [
        "not_found",
        "malformed_id",
    ]
    member = _bulk_links(_client(project, Role.MEMBER), project, deleted=[str(own.pk)])
    assert member.json()["dependencies"]["rejected"][0]["code"] == "forbidden"
    assert member.json()["capabilities_denied"] == ["dependencies"]
    assert Dependency.live.count() == 2

    both = _bulk_links(
        admin,
        project,
        deleted=[str(own.pk)],
        created=[{"predecessor": str(own.predecessor_id), "successor": str(own.successor_id)}],
    )
    assert both.status_code == 400
    assert _bulk_links(admin, project).status_code == 400


@pytest.mark.parametrize("rows", [2, 12])
def test_the_read_does_not_grow_with_the_rows(
    project: Project, admin: APIClient, rows: int, django_assert_max_num_queries: Any
) -> None:
    pred = _task(project, "1", planned_start=START)
    for n in range(rows):
        _link(pred, _task(project, f"{n + 2}"))
        _task(project, f"{n + 50}")
    with django_assert_max_num_queries(14):
        _get(admin, project)


def test_an_unlinked_task_already_counts_as_load_at_the_engines_date(project: Project) -> None:
    """The tray tells people this, so it has to stay true."""
    from trueppm_api.apps.projects.utilization import aggregate_utilization_weekly

    task = _task(project, "1", duration=5)
    wei = Resource.objects.create(name="Wei L.", max_units=Decimal("1.0"))
    TaskResource.objects.create(task=task, resource=wei, units=Decimal("1.0"))
    _recalc(project)
    weekly = aggregate_utilization_weekly(project, START, 2)
    assert weekly["resources"][0]["util"] == [100, 0]
