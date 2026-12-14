"""Program rollup rows carry the SPI ratio and its basis (#4311)."""

from __future__ import annotations

import datetime

import pytest
from django.utils import timezone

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
