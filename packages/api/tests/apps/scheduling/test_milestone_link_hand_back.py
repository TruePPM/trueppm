"""The API hands a milestone's link instant back to the engine (#5089).

The CPM write-back persists the engine's ``milestone_link_on`` and the next recalc
passes it back as ``live_link_on``; that is what keeps a signed-off milestone's
lagged successors from moving when a completed predecessor's lag or recorded
finish is edited (the engine half is pinned in the scheduler's
``test_closed_milestone_link_hand_back.py``).
"""

from __future__ import annotations

from datetime import date

import pytest

from trueppm_api.apps.projects.models import DeliveryMode, Project, Task
from trueppm_api.apps.scheduling.services import build_sched_tasks
from trueppm_api.apps.scheduling.tasks import _CPM_WRITE_FIELDS

pytestmark = pytest.mark.django_db


@pytest.fixture
def project() -> Project:
    return Project.objects.create(name="Hand-back", start_date=date(2026, 3, 2))


def test_a_milestone_hands_back_its_persisted_link_instant(project: Project) -> None:
    milestone = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
        milestone_link_on=date(2026, 3, 8),
    )
    work = Task.objects.create(project=project, name="W", duration=2)
    # A stray value on work is never handed back: the engine reads it only on a
    # milestone, and the converter does not pass it at all.
    Task.objects.filter(pk=work.pk).update(milestone_link_on=date(2026, 3, 8))
    work.refresh_from_db()
    by_name = {t.name: t for t in build_sched_tasks([milestone, work], suggest_approve=False)}
    assert by_name["M"].live_link_on == date(2026, 3, 8)
    assert by_name["W"].live_link_on is None


def test_an_unscheduled_milestone_hands_back_nothing(project: Project) -> None:
    milestone = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    [sched] = build_sched_tasks([milestone], suggest_approve=False)
    assert sched.live_link_on is None


def test_the_write_back_persists_the_link_instant() -> None:
    assert "milestone_link_on" in _CPM_WRITE_FIELDS
