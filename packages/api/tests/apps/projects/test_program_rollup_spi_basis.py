"""Program rollup rows carry the SPI ratio and its basis (#4311)."""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import program_rollup
from trueppm_api.apps.projects import views as project_views
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Program,
    Project,
    Task,
)
from trueppm_api.apps.projects.program_rollup import program_project_rows

pytestmark = pytest.mark.django_db


def test_rows_expose_baseline_and_no_baseline_basis() -> None:
    today = timezone.localdate()
    past = today - datetime.timedelta(days=3)
    calendar = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="P")
    ids = []
    for name, baselined in (("with", True), ("without", False), ("empty", False)):
        project = Project.objects.create(
            name=name, program=program, calendar=calendar, start_date=past
        )
        ids.append(project.id)
        if name == "empty":
            continue
        task = Task.objects.create(project=project, name="t", duration=1, early_finish=past)
        if baselined:
            baseline = Baseline.objects.create(
                project=project, name="b1", is_active=True, has_cpm_dates=True
            )
            BaselineTask.objects.create(
                baseline=baseline, task_id=task.id, start=past, finish=past, duration=1
            )

    rows = {r["name"]: r for r in program_project_rows(program, accessible_project_ids=set(ids))}

    assert (rows["with"]["spi"], rows["with"]["spi_basis"]) == (0.0, "baseline")
    assert (rows["without"]["spi"], rows["without"]["spi_basis"]) == (0.0, "no_baseline")
    assert (rows["empty"]["spi"], rows["empty"]["spi_basis"]) == (None, None)


def test_row_spi_band_matches_the_project_overview_at_the_rounding_edge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """1899/2000 = 0.9495 is below the 0.95 band unrounded and on it rounded."""
    calendar = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="P")
    project = Project.objects.create(
        name="edge", program=program, calendar=calendar, start_date=timezone.localdate()
    )
    user = get_user_model().objects.create_user(username="spi_edge", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)

    def counts(
        project_ids: list[Any], today: datetime.date, *, basis_out: dict[Any, str] | None = None
    ) -> dict[Any, tuple[int, int]]:
        if basis_out is not None:
            basis_out.update(dict.fromkeys(project_ids, "no_baseline"))
        return dict.fromkeys(project_ids, (2000, 1899))

    monkeypatch.setattr(program_rollup, "spi_counts_by_project", counts)
    monkeypatch.setattr(project_views, "spi_counts_by_project", counts)

    client = APIClient()
    client.force_authenticate(user=user)
    overview = client.get(reverse("project-overview", kwargs={"pk": project.pk})).json()
    (row,) = program_project_rows(program, accessible_project_ids={project.id})

    assert row["spi"] == overview["spi"] == 0.95
    assert row["schedule_health"] == overview["schedule_health"] == "on_track"


def test_overview_row_ignores_a_cache_only_forecast() -> None:
    """#5196: the overview row's P80 is the persisted run's, never a cache-only what-if."""
    from django.core.cache import cache

    from trueppm_api.apps.scheduling.models import MonteCarloRun
    from trueppm_api.apps.scheduling.views import mc_latest_cache_key

    calendar = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="P")
    kw: dict[str, object] = {"calendar": calendar, "program": program}
    saved = Project.objects.create(
        name="saved", code="SAV", start_date=datetime.date(2026, 1, 5), **kw
    )
    whatif = Project.objects.create(
        name="whatif", code="WIF", start_date=datetime.date(2026, 1, 5), **kw
    )
    MonteCarloRun.objects.create(project=saved, p80=datetime.date(2027, 1, 1), n_simulations=1000)
    for p in (saved, whatif):
        cache.set(
            mc_latest_cache_key(p.pk),
            {"p80": "2027-09-09", "last_run_at": timezone.now().isoformat()},
            timeout=60,
        )
    rows = {
        r["name"]: r
        for r in program_project_rows(program, accessible_project_ids={saved.id, whatif.id})
    }
    cache.clear()
    assert rows["saved"]["p80"] == "2027-01-01"
    assert rows["whatif"]["p80"] is None
