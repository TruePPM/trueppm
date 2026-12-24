"""Per-process bound on CPM passes run inside a request (#4657)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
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


def test_no_endpoint_runs_the_engine_while_every_slot_is_held(
    monkeypatch: pytest.MonkeyPatch, settings: object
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
        simulations = [
            client.post(f"{base}/monte-carlo/", {}, format="json"),
            client.get(f"{base}/monte-carlo/whatif/?task_id={task.pk}&duration_delta=1"),
        ]
        reads = [client.get(url) for url in degraded]
        evaluated = client.post(
            f"{base}/schedule/whatif/", {"mode": "evaluate", "moves": [move]}, format="json"
        )

    for refused in busy:
        assert refused.status_code == 503, (refused.request["PATH_INFO"], refused.content)
        assert refused.has_header("Retry-After"), refused.request["PATH_INFO"]
    assert [r.status_code for r in simulations] == [503, 503]
    assert evaluated.status_code == 200
    variance, commitment = (response.json() for response in reads)
    for body, rows in (
        (variance, [*variance["results"], variance["summary"]["top_slip"]]),
        (commitment, commitment["at_risk"]),
    ):
        assert body["causes_unavailable"] is True
        assert rows
        assert all(r["cause"] is None and r["derivation_ref"] is None for r in rows)


def test_the_reads_say_causes_are_available_when_a_slot_is_free() -> None:
    client, _ = _urls()
    project = Project.objects.get(name="P")
    baseline = Baseline.objects.create(project=project, name="v1", has_cpm_dates=True)

    body = client.get(f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/").json()

    assert body["causes_unavailable"] is False
