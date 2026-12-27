"""Task/sprint model hygiene (#1781).

Four of the six findings in the issue were still live on main:

1. The legacy ``ON_HOLD`` status was writable, and sprint close neither completed nor
   carried it over, so it stayed linked to a closed sprint.
2. ``committed_sprint_tasks`` (the ADR-0102 commitment helper) counted epics, which
   ``CommittedTaskManager`` excludes.
3. ADR-0101 guardrails ran on an update that assigned a sprint, but not on a create
   carrying one, over REST or through a sync-upload create.
4. The sync pull served a summary row's stored ``percent_complete`` instead of the
   rollup the REST task API serves.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.inbound_sync import _resolve_status
from trueppm_api.apps.projects.models import (
    Calendar,
    GuardrailLevel,
    GuardrailPolicySource,
    Project,
    ProjectGuardrailPolicy,
    ScopeChangeKind,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskStatus,
    TaskType,
    committed_sprint_tasks,
)
from trueppm_api.apps.projects.services import (
    _sprint_rollup_aggregates,
    apply_carry_over,
    compute_milestone_rollup_payload,
    detect_commitment_slip,
    maybe_record_scope_injection,
    maybe_record_scope_removal,
    project_forecast,
    record_scope_injections_for_restore,
    record_scope_removals_for_delete,
    snapshot_committed_metrics,
    snapshot_completed_metrics,
    snapshot_sprint_task_outcomes,
)

User = get_user_model()


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="owner1781", password="pw")


@pytest.fixture
def project(owner: Any) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@pytest.fixture
def member_client(project: Project) -> APIClient:
    """A team member: velocity points are team-only by default (ADR-0104)."""
    user = User.objects.create_user(username="member1781", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


@pytest.fixture
def next_sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S2",
        start_date=date(2026, 1, 19),
        finish_date=date(2026, 1, 30),
        state=SprintState.PLANNED,
    )


# --------------------------------------------------------------------------- #
# 1. ON_HOLD
# --------------------------------------------------------------------------- #


def test_on_hold_refused_on_create(client: APIClient, project: Project) -> None:
    resp = client.post(
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "T", "duration": 1, "status": "ON_HOLD"},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "legacy_status"
    assert not Task.objects.filter(name="T").exists()


def test_on_hold_refused_on_update(client: APIClient, project: Project) -> None:
    task = Task.objects.create(project=project, name="T", wbs_path="1", duration=1)
    resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"status": "ON_HOLD"}, format="json")
    assert resp.status_code == 400
    assert resp.data["code"] == "legacy_status"
    task.refresh_from_db()
    assert task.status == TaskStatus.NOT_STARTED


def test_legacy_on_hold_row_can_echo_its_status(client: APIClient, project: Project) -> None:
    # A row written before the refusal is still editable while it keeps ON_HOLD: a
    # write that re-sends the value it already holds is not a change.
    task = Task.objects.create(
        project=project, name="T", wbs_path="1", duration=1, status=TaskStatus.ON_HOLD
    )
    resp = client.patch(
        f"/api/v1/tasks/{task.pk}/", {"status": "ON_HOLD", "name": "Renamed"}, format="json"
    )
    assert resp.status_code == 200, resp.data
    task.refresh_from_db()
    assert task.name == "Renamed"
    assert task.status == TaskStatus.ON_HOLD


def test_on_hold_carries_to_next_sprint(
    project: Project, sprint: Sprint, next_sprint: Sprint
) -> None:
    task = Task.objects.create(
        project=project, name="Held", wbs_path="1", status=TaskStatus.ON_HOLD, sprint=sprint
    )
    snapshot_sprint_task_outcomes(sprint, carry_over_to=str(next_sprint.pk))
    moved = apply_carry_over(sprint, str(next_sprint.pk))
    task.refresh_from_db()
    assert moved == [str(task.pk)]
    assert task.sprint_id == next_sprint.pk
    assert task.status == TaskStatus.ON_HOLD  # a sprint target moves the FK only
    outcome = sprint.task_outcomes.get(task=task)
    assert outcome.disposition == "carried"


def test_on_hold_folds_to_backlog_on_backlog_carry_over(project: Project, sprint: Sprint) -> None:
    task = Task.objects.create(
        project=project, name="Held", wbs_path="1", status=TaskStatus.ON_HOLD, sprint=sprint
    )
    before = task.server_version
    apply_carry_over(sprint, "backlog")
    task.refresh_from_db()
    assert task.sprint_id is None
    assert task.status == TaskStatus.BACKLOG
    assert task.server_version > before  # saved, so the offline delta picks it up


def test_inbound_status_map_folds_on_hold(project: Project) -> None:
    from types import SimpleNamespace

    token = SimpleNamespace(status_map={"parked": "ON_HOLD"}, token_prefix="tp_x")
    assert _resolve_status("parked", token) == TaskStatus.BACKLOG.value  # type: ignore[arg-type]


def test_new_token_status_map_refuses_on_hold(client: APIClient, project: Project) -> None:
    from trueppm_api.apps.projects.serializers import ProjectApiTokenCreateSerializer

    ser = ProjectApiTokenCreateSerializer(data={"name": "t", "status_map": {"parked": "ON_HOLD"}})
    assert not ser.is_valid()
    assert "status_map" in ser.errors


# --------------------------------------------------------------------------- #
# 2. Epics are not committed sprint scope
# --------------------------------------------------------------------------- #


def test_epic_in_sprint_is_not_committed_scope(project: Project, sprint: Sprint) -> None:
    story = Task.objects.create(
        project=project, name="Story", wbs_path="1", sprint=sprint, story_points=3
    )
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="2",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    assert list(committed_sprint_tasks(sprint.pk)) == [story]
    committed, _ = _sprint_rollup_aggregates([sprint])
    assert committed[sprint.pk] == 3


def test_completed_epic_does_not_count_toward_velocity(project: Project, sprint: Sprint) -> None:
    Task.objects.create(
        project=project,
        name="Story",
        wbs_path="1",
        sprint=sprint,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="2",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
        status=TaskStatus.COMPLETE,
    )
    snapshot_completed_metrics(sprint)  # sets the fields; the close transaction saves
    assert sprint.completed_points == 3
    assert sprint.completed_task_count == 1


def test_forecast_remaining_points_exclude_epics(project: Project, sprint: Sprint) -> None:
    Task.objects.create(project=project, name="Story", wbs_path="1", sprint=sprint, story_points=3)
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="2",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    assert project_forecast(project.pk)["remaining_committed_points"] == 3


@pytest.mark.parametrize(("task_type", "slips"), [(TaskType.TASK, True), (TaskType.EPIC, False)])
def test_commitment_slip_ignores_epics(
    project: Project, sprint: Sprint, task_type: str, slips: bool
) -> None:
    task = Task.objects.create(
        project=project,
        name="Work",
        wbs_path="1",
        sprint=sprint,
        story_points=3,
        type=task_type,
        planned_start=date(2026, 1, 12),
        duration=1,
    )
    task.refresh_from_db()
    proposal = detect_commitment_slip(task, new_start=date(2026, 1, 12), new_duration=20)
    assert (proposal is not None) is slips


def test_epic_linked_to_active_sprint_skips_the_accept_gate(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    story = Task.objects.create(project=project, name="Story", wbs_path="1", story_points=3)
    epic = Task.objects.create(
        project=project, name="Epic", wbs_path="2", story_points=8, type=TaskType.EPIC
    )
    for t in (story, epic):
        t.sprint = sprint
        t.save()
    # The control: a story entering an ACTIVE sprint waits for acceptance (ADR-0102).
    assert maybe_record_scope_injection(story, None, owner) is not None
    # An epic contributes no committed points, so there is nothing to accept.
    assert maybe_record_scope_injection(epic, None, owner) is None
    epic.refresh_from_db()
    assert epic.sprint_pending is False
    assert not SprintScopeChange.objects.filter(task=epic).exists()


def test_epic_leaving_active_sprint_records_no_removal(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    epic = Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    epic.sprint = None
    epic.save()
    assert maybe_record_scope_removal(epic, sprint.pk, owner) is False
    assert not SprintScopeChange.objects.filter(task=epic).exists()


def test_deleting_an_epic_subtree_counts_only_committed_story_points(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    epic = Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    child = Task.objects.create(
        project=project, name="Child", wbs_path="1.1", sprint=sprint, story_points=3
    )
    Task.objects.create(project=project, name="Other", wbs_path="2", sprint=sprint, story_points=5)

    impact = record_scope_removals_for_delete(epic, owner)

    # before = 3 + 5 (the epic is not committed scope); only the child's 3 leave.
    assert [(e["task"], e["points_before"], e["points_after"]) for e in impact] == [
        (str(child.pk), 8, 5)
    ]
    assert not SprintScopeChange.objects.filter(task=epic).exists()
    assert SprintScopeChange.objects.filter(task=child, kind=ScopeChangeKind.REMOVAL).exists()


def _pending_epic(project: Project, sprint: Sprint, owner: Any, *, wbs: str) -> Task:
    """An epic injected before epics stopped entering the ADR-0102 gate."""
    from trueppm_api.apps.projects.services import record_sprint_scope_change

    epic = Task.objects.create(
        project=project, name="Epic", wbs_path=wbs, story_points=8, type=TaskType.EPIC
    )
    epic.sprint = sprint
    epic.save()
    record_sprint_scope_change(task=epic, sprint=sprint, by=owner)
    epic.refresh_from_db()
    assert epic.sprint_pending is True
    return epic


def _pending_injection_status(task: Task) -> str:
    return SprintScopeChange.objects.get(task=task, kind=ScopeChangeKind.INJECTION).status


def test_pending_epic_leaving_active_sprint_still_reverts_its_injection(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    epic = _pending_epic(project, sprint, owner, wbs="1")
    epic.sprint = None
    epic.save()
    assert maybe_record_scope_removal(epic, sprint.pk, owner) is True
    assert _pending_injection_status(epic) == "reverted"
    assert not SprintScopeChange.objects.filter(task=epic, kind=ScopeChangeKind.REMOVAL).exists()


def test_deleting_a_pending_epic_still_reverts_its_injection(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    epic = _pending_epic(project, sprint, owner, wbs="1")
    impact = record_scope_removals_for_delete(epic, owner)
    assert [e["task"] for e in impact] == [str(epic.pk)]
    assert _pending_injection_status(epic) == "reverted"


def test_restoring_an_epic_into_active_sprint_skips_the_accept_gate(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    epic = Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    story = Task.objects.create(
        project=project, name="Story", wbs_path="1.1", sprint=sprint, story_points=3
    )
    created = record_scope_injections_for_restore([epic], owner)
    # The story (the control) re-enters through the gate; the epic does not.
    assert [row.task_id for row in created] == [story.pk]
    epic.refresh_from_db()
    assert epic.sprint_pending is False
    assert not SprintScopeChange.objects.filter(task=epic).exists()


def _close_with_epic(project: Project, sprint: Sprint, next_sprint: Sprint) -> None:
    """A sprint holding an epic and its stories, closed with carry-over to S2.

    Committed: done story 3 + open story 5 = 8 (the epic's 8 is its stories').
    """
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    Task.objects.create(
        project=project,
        name="Done",
        wbs_path="1.1",
        sprint=sprint,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    Task.objects.create(project=project, name="Open", wbs_path="1.2", sprint=sprint, story_points=5)
    snapshot_committed_metrics(sprint)
    snapshot_completed_metrics(sprint)
    snapshot_sprint_task_outcomes(sprint, carry_over_to=str(next_sprint.pk))
    apply_carry_over(sprint, str(next_sprint.pk))
    sprint.state = SprintState.COMPLETED
    sprint.save()


def test_sprint_review_points_add_up_with_an_epic_carried(
    member_client: APIClient, project: Project, sprint: Sprint, next_sprint: Sprint
) -> None:
    _close_with_epic(project, sprint, next_sprint)
    resp = member_client.get(f"/api/v1/sprints/{sprint.pk}/outcome/")
    assert resp.status_code == 200, resp.data
    body = resp.json()
    # The epic stays listed: it was in the sprint and did not ship.
    assert sorted(d["task_title"] for d in body["didnt_ship"]) == ["Epic", "Open"]
    assert body["didnt_ship_summary"]["carried_count"] == 2
    # ...but its points are its stories', so completed + carried == committed.
    assert body["didnt_ship_summary"]["carried_points"] == 5
    assert sprint.committed_points == 8
    assert sprint.completed_points + body["didnt_ship_summary"]["carried_points"] == 8
    review = body["review"]
    assert review["commitment"]["committed_count"] == 2
    assert review["commitment"]["shipped_count"] == 1
    assert review["commitment"]["carried_count"] == 1


def test_sprint_review_completed_epic_adds_no_points(
    member_client: APIClient, project: Project, sprint: Sprint
) -> None:
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
        status=TaskStatus.COMPLETE,
    )
    Task.objects.create(
        project=project,
        name="Done",
        wbs_path="1.1",
        sprint=sprint,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    # Provisional (ACTIVE): live derivation.
    review = member_client.get(f"/api/v1/sprints/{sprint.pk}/outcome/").json()["review"]
    assert review["commitment"]["shipped_count"] == 1
    assert review["no_criteria_count"] == 2  # both still listed for the review
    assert sorted(s["task_title"] for s in review["shipped"]) == ["Done", "Epic"]
    # Closed: snapshot rows.
    snapshot_sprint_task_outcomes(sprint, carry_over_to="none")
    sprint.state = SprintState.COMPLETED
    sprint.save()
    review = member_client.get(f"/api/v1/sprints/{sprint.pk}/outcome/").json()["review"]
    assert review["commitment"]["shipped_count"] == 1


def test_sprint_review_accepted_points_skip_epics(
    member_client: APIClient, project: Project, sprint: Sprint
) -> None:
    from trueppm_api.apps.projects.models import AcceptanceCriterion

    epic = Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
        status=TaskStatus.COMPLETE,
    )
    story = Task.objects.create(
        project=project,
        name="Done",
        wbs_path="1.1",
        sprint=sprint,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    for t in (epic, story):
        AcceptanceCriterion.objects.create(task=t, text="ok", met=True, position=0)
    review = member_client.get(f"/api/v1/sprints/{sprint.pk}/outcome/").json()["review"]
    assert review["accepted_count"] == 2
    assert review["accepted_points"] == 3


def test_provisional_didnt_ship_still_lists_epics(
    member_client: APIClient, project: Project, sprint: Sprint
) -> None:
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="1",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    Task.objects.create(project=project, name="Open", wbs_path="1.1", sprint=sprint, story_points=5)
    body = member_client.get(f"/api/v1/sprints/{sprint.pk}/outcome/").json()
    # Before close the epic is still listed with the open story; disposition (and so
    # every per-disposition point total) is not decided until the sprint closes.
    assert sorted(d["task_title"] for d in body["didnt_ship"]) == ["Epic", "Open"]
    assert body["didnt_ship_summary"]["carried_points"] == 0


# --------------------------------------------------------------------------- #
# 3. Guardrails on create-with-sprint
# --------------------------------------------------------------------------- #


def _block_window(project: Project) -> None:
    ProjectGuardrailPolicy.objects.create(
        project=project,
        levels={"task_outside_sprint_window": GuardrailLevel.BLOCK},
        source=GuardrailPolicySource.OWNER,
    )


def test_create_into_sprint_blocked_by_escalated_guardrail(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Late",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-02-02",
        },
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "guardrail_blocked"
    assert resp.data["rule"] == "task_outside_sprint_window"
    assert not Task.objects.filter(name="Late").exists()


def test_create_into_sprint_warns_at_default_level(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Late",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-02-02",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data
    rules = [w["rule"] for w in resp.data.get("warnings", [])]
    assert rules == ["task_outside_sprint_window"]


def test_create_inside_sprint_window_is_clean(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Fits",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-01-06",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data
    assert [w for w in resp.data.get("warnings", []) if w["rule"] != "dropped_fields"] == []


def test_create_guardrails_trip_recurring_rule(project: Project, sprint: Sprint) -> None:
    # TaskSerializer does not accept ``is_recurring`` on a REST write (it comes back
    # under ``dropped_fields``), so the rule is exercised at the evaluator: a create
    # whose validated attrs say recurring trips it, and one that does not stays clean.
    from trueppm_api.apps.projects.serializers import TaskSerializer

    ser = TaskSerializer()
    base = {"project": project, "planned_start": date(2026, 1, 6)}
    assert ser._evaluate_create_guardrails({**base, "is_recurring": True}, sprint) == [
        "recurring_in_sprint"
    ]
    assert ser._evaluate_create_guardrails(base, sprint) == []


def test_sync_create_into_sprint_blocked_by_escalated_guardrail(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    task_id = str(uuid.uuid4())
    resp = client.post(
        f"/api/v1/projects/{project.pk}/sync/",
        {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {
                "tasks": {
                    "created": [
                        {
                            "id": task_id,
                            "name": "Late",
                            "sprint": str(sprint.pk),
                            "planned_start": "2026-02-02",
                        }
                    ],
                    "updated": [],
                    "deleted": [],
                }
            },
        },
        format="json",
    )
    assert resp.status_code == 400
    assert not Task.objects.filter(pk=task_id).exists()


# --------------------------------------------------------------------------- #
# 4. Sync pull serves the rollup percent
# --------------------------------------------------------------------------- #


def test_sync_pull_serves_summary_rollup_percent(client: APIClient, project: Project) -> None:
    parent = Task.objects.create(
        project=project, name="Phase", wbs_path="1", duration=2, percent_complete=0
    )
    Task.objects.create(project=project, name="A", wbs_path="1.1", duration=1, percent_complete=100)
    Task.objects.create(project=project, name="B", wbs_path="1.2", duration=1, percent_complete=20)

    rest = client.get(f"/api/v1/tasks/{parent.pk}/")
    assert rest.status_code == 200
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": "0"})
    assert resp.status_code == 200
    rows = {r["id"]: r for r in resp.data["changes"]["tasks"]["updated"]}
    synced = rows[str(parent.pk)]["percent_complete"]
    assert synced == pytest.approx(60.0)
    assert synced == pytest.approx(float(rest.data["percent_complete"]))
    # A leaf still serves its own stored value.
    leaf = next(r for r in rows.values() if r["name"] == "B")
    assert float(leaf["percent_complete"]) == pytest.approx(20.0)


def _milestone_with_sprint(project: Project, wbs: str) -> Task:
    milestone = Task.objects.create(
        project=project,
        name=f"M{wbs}",
        wbs_path=wbs,
        duration=0,
        is_milestone=True,
        percent_complete=0,
    )
    sp = Sprint.objects.create(
        project=project,
        name=f"S-{wbs}",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
        target_milestone=milestone,
        committed_points=4,
        committed_task_count=2,
    )
    Task.objects.create(
        project=project,
        name=f"Done {wbs}",
        wbs_path=f"{wbs}9",
        sprint=sp,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    Task.objects.create(
        project=project, name=f"Open {wbs}", wbs_path=f"{wbs}8", sprint=sp, story_points=1
    )
    return milestone


def test_sync_pull_serves_milestone_rollup_percent(client: APIClient, project: Project) -> None:
    milestone = _milestone_with_sprint(project, "5")
    payload = compute_milestone_rollup_payload(milestone)
    assert payload is not None
    expected = payload["percent_complete"]
    assert expected  # a real, non-zero rollup, unlike the stored 0

    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": "0"})
    assert resp.status_code == 200
    rows = {r["id"]: r for r in resp.data["changes"]["tasks"]["updated"]}
    assert float(rows[str(milestone.pk)]["percent_complete"]) == pytest.approx(float(expected))


def _sync_query_count(client: APIClient, project: Project) -> int:
    with CaptureQueriesContext(connection) as ctx:
        resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": "0"})
    assert resp.status_code == 200
    return len(ctx.captured_queries)


def test_sync_milestone_rollup_query_count_is_constant(
    client: APIClient, project: Project, django_assert_max_num_queries: Any
) -> None:
    _milestone_with_sprint(project, "1")
    _sync_query_count(client, project)  # warm per-request caches
    baseline = _sync_query_count(client, project)
    for i in range(2, 12):
        _milestone_with_sprint(project, str(i))
    # Ten more milestones, each with its own targeting sprint, add no queries: the
    # page's rollups are batched (#1781, ``_SyncTaskListSerializer``).
    with django_assert_max_num_queries(baseline):
        resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": "0"})
    assert resp.status_code == 200


def test_openapi_marks_on_hold_as_legacy() -> None:
    from trueppm_api.core.openapi import _mark_legacy_enum_values

    doc: dict[str, Any] = {
        "TaskStatusEnum": {"description": "* `REVIEW` - Review\n* `ON_HOLD` - On hold"},
        "Other": {"description": "unrelated"},
    }
    _mark_legacy_enum_values(doc)
    _mark_legacy_enum_values(doc)  # idempotent
    desc = doc["TaskStatusEnum"]["description"]
    assert desc.count("refused on write") == 1
    assert "`REVIEW` - Review" in desc
    assert doc["Other"]["description"] == "unrelated"
