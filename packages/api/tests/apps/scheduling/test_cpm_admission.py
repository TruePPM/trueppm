"""Per-process bound on CPM passes run inside a request (#4657)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Dependency,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.scheduling import cpm_admission, mc_admission

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def one_slot(settings: object, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    cache.clear()  # throttle buckets
    settings.CPM_ON_READ_MAX_CONCURRENT = 1  # type: ignore[attr-defined]
    monkeypatch.setattr(cpm_admission, "CPM_SLOT_WAIT_SECONDS", 0.01)
    yield
    cache.clear()


def _urls() -> tuple[APIClient, list[str]]:
    user = get_user_model().objects.create_user(username="pm", password="x")
    calendar = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="Prog")
    project = Project.objects.create(
        name="P", start_date=date(2026, 1, 5), calendar=calendar, program=program
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
    task = Task.objects.create(project=project, name="T", duration=2, wbs_path="1")
    client = APIClient()
    client.force_authenticate(user=user)
    base = f"/api/v1/projects/{project.pk}/schedule"
    return client, [
        f"{base}/derivation/?task_id={task.pk}&quantity=early_finish",
        f"{base}/driving-chain/?task_id={task.pk}",
        f"/api/v1/programs/{program.pk}/schedule/",
    ]


def test_a_held_slot_refuses_with_503_and_releasing_it_admits() -> None:
    client, urls = _urls()
    for url in urls:
        # Warm: the driving chain only runs CPM once the task has a schedule.
        Task.objects.update(early_start=date(2026, 1, 5), early_finish=date(2026, 1, 6))
        with cpm_admission.cpm_slot() as held:
            assert held
            refused = client.get(url)
        assert refused.status_code == 503, url
        assert refused.json()["code"] == "schedule_busy"
        assert refused["Retry-After"] == str(cpm_admission.CPM_BUSY_RETRY_AFTER_SECONDS)

        assert client.get(url).status_code == 200, url


def test_none_disables_the_bound(settings: object) -> None:
    settings.CPM_ON_READ_MAX_CONCURRENT = None  # type: ignore[attr-defined]
    with cpm_admission.cpm_slot() as first, cpm_admission.cpm_slot() as second:
        assert first and second


def _accept_external_predecessor(project: Project, task: Task) -> None:
    """Hold ``task`` behind another project, so building the network runs a pass."""
    other = Project.objects.create(
        name="Q", start_date=project.start_date, calendar=project.calendar, program=project.program
    )
    predecessor = Task.objects.create(
        project=other,
        name="U",
        duration=2,
        wbs_path="1",
        early_start=date(2026, 1, 5),
        early_finish=date(2026, 1, 6),
    )
    Dependency.objects.create(
        predecessor=predecessor,
        successor=task,
        pending_acceptance=False,
        accepted_at=timezone.now(),
    )


@pytest.mark.parametrize("linked", [False, True], ids=["own-links", "external-links"])
def test_no_endpoint_runs_the_engine_while_every_slot_is_held(
    monkeypatch: pytest.MonkeyPatch, settings: object, linked: bool, mc_async: None
) -> None:
    """With both pools held, a pass can only be one that asked for no slot."""
    import trueppm_scheduler
    from trueppm_scheduler import engine

    settings.MC_MAX_CONCURRENT = 1  # type: ignore[attr-defined]
    monkeypatch.setattr(mc_admission, "MC_SLOT_WAIT_SECONDS", 0.01)
    client, urls = _urls()
    project = Project.objects.get(name="P")
    task = Task.objects.get(name="T")
    Task.objects.filter(pk=task.pk).update(
        early_start=date(2026, 1, 5), early_finish=date(2026, 1, 30)
    )
    sprint = Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )
    Task.objects.filter(pk=task.pk).update(sprint=sprint)
    if linked:
        _accept_external_predecessor(project, task)
    baseline = Baseline.objects.create(project=project, name="v1", has_cpm_dates=True)
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=task.pk,
        task_name=task.name,
        start=date(2026, 1, 5),
        finish=date(2026, 1, 6),
        duration=2,
    )

    def refuse(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("the engine ran on the request thread without a slot")

    for module in (trueppm_scheduler, engine):
        monkeypatch.setattr(module, "schedule", refuse)
        monkeypatch.setattr(module, "monte_carlo", refuse, raising=False)

    base = f"/api/v1/projects/{project.pk}"
    move = {"task_id": str(task.pk), "start": "2026-01-12", "finish": "2026-01-13"}
    degraded = [
        f"{base}/baselines/{baseline.pk}/variance/",
        f"/api/v1/sprints/{sprint.pk}/commitment-status/",
    ]
    with cpm_admission.cpm_slot() as cpm, mc_admission.simulation_slot() as sim:
        assert cpm and sim
        busy = [client.get(url) for url in [*urls, f"{base}/schedule/bug-report-export/"]]
        busy.append(
            client.post(
                f"{base}/schedule/whatif/", {"mode": "recompute", "moves": [move]}, format="json"
            )
        )
        # The run is only queued here; its simulation is a worker's, not this thread's.
        queued = client.post(f"{base}/monte-carlo/", {}, format="json")
        what_if = client.get(f"{base}/monte-carlo/whatif/?task_id={task.pk}&duration_delta=1")
        reads = [client.get(url) for url in degraded]
        evaluated = client.post(
            f"{base}/schedule/whatif/", {"mode": "evaluate", "moves": [move]}, format="json"
        )

    for refused in busy:
        assert refused.status_code == 503, (refused.request["PATH_INFO"], refused.content)
        assert refused.has_header("Retry-After"), refused.request["PATH_INFO"]
    assert queued.status_code == 202
    # The what-if builds its network first, so the CPM pool is what refuses it.
    assert what_if.status_code == 503
    assert what_if.json()["code"] == "schedule_busy"
    assert what_if.has_header("Retry-After")
    assert evaluated.status_code == 200
    variance, commitment = (response.json() for response in reads)
    for body, rows in (
        (variance, [*variance["results"], variance["summary"]["top_slip"]]),
        (commitment, commitment["at_risk"]),
    ):
        assert body["causes_unavailable"] is True
        assert rows
        assert all(r["cause"] is None and r["derivation_ref"] is None for r in rows)


def test_one_slot_is_enough_for_a_project_held_by_another() -> None:
    """The build's pass and the view's own share a request without refusing it."""
    client, urls = _urls()
    project = Project.objects.get(name="P")
    task = Task.objects.get(name="T")
    Task.objects.filter(pk=task.pk).update(
        early_start=date(2026, 1, 7), early_finish=date(2026, 1, 8)
    )
    _accept_external_predecessor(project, task)
    base = f"/api/v1/projects/{project.pk}"

    for url in [*urls, f"{base}/schedule/bug-report-export/"]:
        assert client.get(url).status_code == 200, url
    what_if = client.get(f"{base}/monte-carlo/whatif/?task_id={task.pk}&duration_delta=1")
    assert what_if.status_code == 200, what_if.content


def test_the_reads_say_causes_are_available_when_a_slot_is_free() -> None:
    client, _ = _urls()
    project = Project.objects.get(name="P")
    baseline = Baseline.objects.create(project=project, name="v1", has_cpm_dates=True)

    body = client.get(f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/").json()

    assert body["causes_unavailable"] is False
