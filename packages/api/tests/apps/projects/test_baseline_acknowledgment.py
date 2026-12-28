"""The server record behind the Read to Author confirm (ADR-1749, #3756)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineAcknowledgment,
    Calendar,
    Project,
)

User = get_user_model()

pytestmark = pytest.mark.django_db


@pytest.fixture
def project() -> Project:
    calendar = Calendar.objects.create(name="ack-cal")
    return Project.objects.create(name="P", start_date=date(2026, 1, 5), calendar=calendar)


@pytest.fixture
def baseline(project: Project) -> Baseline:
    return Baseline.objects.create(project=project, name="Baseline v1", is_active=True)


def _client(project: Project, name: str, role: int | None) -> APIClient:
    user = User.objects.create_user(username=name, password="pw")
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _url(project: Project, baseline: Baseline) -> str:
    return reverse(
        "project-baselines-acknowledgment",
        kwargs={"project_pk": project.pk, "baseline_pk": baseline.pk},
    )


def test_post_records_once_and_get_reads_it_back(project: Project, baseline: Baseline) -> None:
    member = _client(project, "mia", Role.MEMBER)
    url = _url(project, baseline)
    assert member.get(url).json() == {"acknowledged": False, "acknowledged_at": None}

    first = member.post(url)
    second = member.post(url)

    assert first.status_code == second.status_code == 200
    assert first.json()["acknowledged"] is True
    assert second.json() == first.json()
    assert member.get(url).json() == first.json()
    row = BaselineAcknowledgment.objects.get()
    assert (row.project_id, row.baseline_id) == (project.pk, baseline.pk)
    assert row.history.count() == 1


def test_it_is_per_user_and_per_baseline(project: Project, baseline: Baseline) -> None:
    alice = _client(project, "alice", Role.ADMIN)
    bob = _client(project, "bob", Role.MEMBER)
    alice.post(_url(project, baseline))
    newer = Baseline.objects.create(project=project, name="Baseline v2")

    assert bob.get(_url(project, baseline)).json()["acknowledged"] is False
    assert alice.get(_url(project, newer)).json()["acknowledged"] is False


@pytest.mark.parametrize(
    ("role", "status"),
    [(Role.VIEWER, 403), (Role.SCHEDULER, 403), (None, 403), (Role.OWNER, 200)],
)
def test_only_someone_who_can_enter_author_records(
    project: Project, baseline: Baseline, role: int | None, status: int
) -> None:
    client = _client(project, "u", role)
    assert client.post(_url(project, baseline)).status_code == status
    assert BaselineAcknowledgment.objects.count() == (1 if status == 200 else 0)


def test_archived_project_and_foreign_baseline_are_refused(
    project: Project, baseline: Baseline
) -> None:
    member = _client(project, "mia", Role.MEMBER)
    other = Project.objects.create(
        name="Other", start_date=date(2026, 1, 5), calendar=project.calendar
    )
    foreign = Baseline.objects.create(project=other, name="Theirs")
    assert member.post(_url(project, foreign)).status_code == 404

    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert member.post(_url(project, baseline)).status_code == 403


def test_a_viewer_sees_who_started_in_the_changelog(project: Project, baseline: Baseline) -> None:
    alice = _client(project, "alice", Role.MEMBER)
    viewer = _client(project, "vera", Role.VIEWER)
    alice.post(_url(project, baseline))
    alice.post(_url(project, baseline))

    url = reverse("project-changelog", kwargs={"project_pk": project.pk})
    response = viewer.get(url, {"object_type": "baseline_acknowledgment"})

    assert response.status_code == 200
    [entry] = response.json()["results"]
    assert entry["object_type"] == "baseline_acknowledgment"
    assert entry["object_label"] == "Baseline v1"
    assert entry["change_type"] == "created"
    # Below Admin every other source hides the actor; here the actor is the fact.
    assert entry["user"]["display_name"] == "alice"
    assert entry["history_date"]


def test_removing_a_record_adds_no_feed_row(project: Project, baseline: Baseline) -> None:
    alice = _client(project, "alice", Role.ADMIN)
    alice.post(_url(project, baseline))
    BaselineAcknowledgment.objects.get().delete()

    url = reverse("project-changelog", kwargs={"project_pk": project.pk})
    results = alice.get(url, {"object_type": "baseline_acknowledgment"}).json()["results"]
    assert [r["change_type"] for r in results] == ["created"]
