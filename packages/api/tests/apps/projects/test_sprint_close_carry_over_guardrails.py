"""ADR-0101 guardrails at sprint-close carry-over (#5401) and the retro pull's scope
removal (#5403).

Close-time carry-over used to write ``Task.sprint`` with no guardrail evaluation. Each
task is now judged alone: the clean and WARN-level ones carry, a BLOCKed one stays in
the closing sprint and comes back as a warning on the close request.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    GuardrailLevel,
    Project,
    ProjectGuardrailPolicy,
    RetroActionItem,
    ScopeChangeKind,
    Sprint,
    SprintCloseRequest,
    SprintCloseRequestStatus,
    SprintRetro,
    SprintScopeChange,
    SprintState,
    SprintTaskDisposition,
    SprintTaskOutcome,
    Task,
    TaskStatus,
    format_qualified_task_ref,
)
from trueppm_api.apps.projects.retro_services import pull_carryover_item_to_sprint
from trueppm_api.apps.projects.services import apply_carry_over
from trueppm_api.apps.projects.tasks import close_sprint

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Apollo", start_date=date(2026, 1, 1), calendar=cal)


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 1),
        finish_date=date(2026, 1, 14),
        state=SprintState.ACTIVE,
    )


@pytest.fixture
def target(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S2",
        start_date=date(2026, 1, 15),
        finish_date=date(2026, 1, 28),
        state=SprintState.PLANNED,
    )


def _task(project: Project, sprint: Sprint, wbs: str, **kw: object) -> Task:
    return Task.objects.create(
        project=project,
        sprint=sprint,
        name=f"T{wbs}",
        wbs_path=wbs,
        duration=2,
        status=TaskStatus.IN_PROGRESS,
        **kw,
    )


@pytest.mark.django_db
def test_clean_task_carries_and_phase_stays_with_warning(
    project: Project, sprint: Sprint, target: Sprint
) -> None:
    clean = _task(project, sprint, "1.1")
    phase = _task(project, sprint, "3")
    Task.objects.create(project=project, name="child", wbs_path="3.1", duration=1)

    warnings: list[dict[str, object]] = []
    moved = apply_carry_over(sprint, str(target.pk), warnings_out=warnings)

    assert moved == [str(clean.pk)]
    clean.refresh_from_db()
    phase.refresh_from_db()
    assert clean.sprint_id == target.pk
    assert phase.sprint_id == sprint.pk
    assert [(w["task_id"], w["rule"], w["blocked"]) for w in warnings] == [
        (str(phase.pk), "phase_in_sprint", True)
    ]


@pytest.mark.django_db
def test_owner_block_on_window_keeps_task_and_warn_level_still_carries(
    project: Project, sprint: Sprint, target: Sprint
) -> None:
    outside = _task(
        project, sprint, "1.1", planned_start=date(2026, 3, 1), early_finish=date(2026, 3, 5)
    )
    ProjectGuardrailPolicy.objects.create(
        project=project, levels={"task_outside_sprint_window": GuardrailLevel.BLOCK}
    )

    warnings: list[dict[str, object]] = []
    assert apply_carry_over(sprint, str(target.pk), warnings_out=warnings) == []
    outside.refresh_from_db()
    assert outside.sprint_id == sprint.pk
    assert warnings[0]["rule"] == "task_outside_sprint_window"
    assert warnings[0]["blocked"] is True

    # Relaxed back to WARN: the task carries, and the verdict is still reported.
    ProjectGuardrailPolicy.objects.filter(project=project).update(levels={})
    warnings.clear()
    assert apply_carry_over(sprint, str(target.pk), warnings_out=warnings) == [str(outside.pk)]
    assert [(w["rule"], w["blocked"]) for w in warnings] == [("task_outside_sprint_window", False)]


@pytest.mark.django_db
def test_backlog_carry_over_is_not_evaluated(project: Project, sprint: Sprint) -> None:
    phase = _task(project, sprint, "1")
    Task.objects.create(project=project, name="child", wbs_path="1.1", duration=1)
    warnings: list[dict[str, object]] = []
    assert apply_carry_over(sprint, "backlog", warnings_out=warnings) == [str(phase.pk)]
    assert warnings == []


@pytest.mark.django_db
def test_close_records_warnings_and_blocked_outcome_is_not_carried(
    project: Project, sprint: Sprint, target: Sprint
) -> None:
    clean = _task(project, sprint, "1.1")
    phase = _task(project, sprint, "3")
    Task.objects.create(project=project, name="child", wbs_path="3.1", duration=1)
    req = SprintCloseRequest.objects.create(sprint=sprint, carry_over_to=str(target.pk))

    close_sprint(str(req.pk))

    req.refresh_from_db()
    assert req.status == SprintCloseRequestStatus.COMPLETED
    assert [(w["task_id"], w["blocked"]) for w in req.carry_over_warnings] == [
        (str(phase.pk), True)
    ]
    outcomes = {o.task_id: o for o in SprintTaskOutcome.objects.filter(sprint=sprint)}
    assert outcomes[clean.pk].disposition == SprintTaskDisposition.CARRIED
    assert outcomes[phase.pk].disposition == SprintTaskDisposition.DROPPED
    assert outcomes[phase.pk].next_sprint_id is None


@pytest.mark.django_db
def test_close_request_read_route_serializes_typed_warnings(
    project: Project, sprint: Sprint, target: Sprint
) -> None:
    phase = _task(project, sprint, "3")
    Task.objects.create(project=project, name="child", wbs_path="3.1", duration=1)
    owner = User.objects.create_user(username="own", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    req = SprintCloseRequest.objects.create(sprint=sprint, carry_over_to=str(target.pk))
    close_sprint(str(req.pk))

    client = APIClient()
    client.force_authenticate(user=owner)
    resp = client.get(f"/api/v1/sprints/{sprint.pk}/close-request/")

    assert resp.status_code == 200
    assert len(resp.data["carry_over_warnings"]) == 1
    warning = resp.data["carry_over_warnings"][0]
    assert set(warning) == {
        "task_id",
        "task_qualified_id",
        "task_name",
        "rule",
        "detail",
        "blocked",
    }
    assert warning["task_qualified_id"] == format_qualified_task_ref(phase)
    assert str(warning["task_id"]) == str(phase.pk)
    assert warning["blocked"] is True
    assert warning["rule"] == "phase_in_sprint"
    assert isinstance(warning["detail"], str)
    assert warning["detail"]


@pytest.mark.django_db
def test_seed_replay_close_leaves_phase_and_carries_leaf(
    project: Project, sprint: Sprint, target: Sprint, monkeypatch: pytest.MonkeyPatch
) -> None:
    from django.utils import timezone

    from trueppm_api.apps.projects.seed import replay

    leaf = _task(project, sprint, "1.1")
    phase = _task(project, sprint, "3")
    Task.objects.create(project=project, name="child", wbs_path="3.1", duration=1)
    sprint.state = SprintState.ACTIVE
    sprint.save()
    monkeypatch.setattr(replay, "_resolve_sprint", lambda ctx, target_ref: sprint)
    monkeypatch.setattr(replay, "_implied_carry_over_target", lambda ctx, sp: str(target.pk))
    beat = replay._Beat(when=timezone.now(), order=0, action="sprint.close", target="x")

    replay._apply_sprint_close(beat, None)  # type: ignore[arg-type]

    leaf.refresh_from_db()
    phase.refresh_from_db()
    assert leaf.sprint_id == target.pk
    assert phase.sprint_id == sprint.pk
    outcomes = {o.task_id: o for o in SprintTaskOutcome.objects.filter(sprint=sprint)}
    assert outcomes[leaf.pk].disposition == SprintTaskDisposition.CARRIED
    assert outcomes[phase.pk].disposition == SprintTaskDisposition.DROPPED
    assert outcomes[phase.pk].next_sprint_id is None


@pytest.mark.django_db
def test_is_phase_task_parity_with_the_live_guardrail(project: Project, sprint: Sprint) -> None:
    from rest_framework.exceptions import ValidationError as DRFValidationError

    from trueppm_api.apps.projects.serializers import TaskSerializer, is_phase_task

    sub_parent = _task(project, sprint, "1")
    Task.objects.create(project=project, name="sub", wbs_path="1.1", duration=1, is_subtask=True)
    phase = _task(project, sprint, "2")
    Task.objects.create(project=project, name="child", wbs_path="2.1", duration=1)
    leaf = _task(project, sprint, "3")

    evaluator = TaskSerializer()
    for task, expected in ((sub_parent, False), (phase, True), (leaf, False)):
        assert is_phase_task(task) is expected
        try:
            evaluator._evaluate_task_guardrails(task, sprint)
            raised = False
        except DRFValidationError:
            raised = True
        assert raised is expected


@pytest.mark.django_db
def test_retro_pull_out_of_active_sprint_records_scope_removal(
    project: Project, sprint: Sprint, target: Sprint
) -> None:
    user = User.objects.create_user(username="sched", password="pw")
    done = Sprint.objects.create(
        project=project,
        name="S0",
        start_date=date(2025, 12, 1),
        finish_date=date(2025, 12, 14),
        state=SprintState.COMPLETED,
    )
    retro = SprintRetro.objects.create(sprint=done, notes="r")
    item = RetroActionItem.objects.create(retro=retro, text="fix it")
    task = _task(project, sprint, "1.1")
    RetroActionItem.objects.filter(pk=item.pk).update(promoted_task_id=task.pk)
    item.refresh_from_db()

    pull_carryover_item_to_sprint(item, target, user)

    task.refresh_from_db()
    assert task.sprint_id == target.pk
    assert SprintScopeChange.objects.filter(
        task=task, sprint=sprint, kind=ScopeChangeKind.REMOVAL
    ).exists()
