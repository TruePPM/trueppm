"""Malformed input answers a 4xx, never a 500 (#5409, #5298).

Each request below is the shape the scheduled ``api:fuzz`` run (schemathesis ST101)
sent when it found a 500 or a 400 whose body matched no declared schema.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard", working_days=31)
    return Project.objects.create(name="Fuzz", start_date=date(2026, 4, 1), calendar=cal)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="fuzz_admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def tasks(project: Project) -> tuple[Task, Task]:
    a = Task.objects.create(project=project, name="A", duration=1)
    b = Task.objects.create(project=project, name="B", duration=1)
    return a, b


def test_task_relations_unknown_relation_type_is_400_keyed_by_param(
    client: APIClient, project: Project, tasks: tuple[Task, Task]
) -> None:
    res = client.get(
        "/api/v1/task-relations/",
        {"relation_type": "AAA", "project": str(project.pk), "task": str(tasks[0].pk)},
    )
    assert res.status_code == 400
    assert "relation_type" in res.json()


@pytest.mark.parametrize(
    "payload",
    [
        {"after_id": None, "before_id": ""},
        {"after_id": "", "before_id": None},
        {"before_id": "not-a-uuid"},
        {"after_id": 7},
        {"before_id": ["x"]},
    ],
)
def test_reorder_malformed_anchor_is_400(
    client: APIClient, tasks: tuple[Task, Task], payload: dict[str, object]
) -> None:
    res = client.post(f"/api/v1/tasks/{tasks[0].pk}/reorder/", payload, format="json")
    assert res.status_code == 400, res.content


def test_reorder_valid_anchor_still_works(client: APIClient, tasks: tuple[Task, Task]) -> None:
    res = client.post(
        f"/api/v1/tasks/{tasks[0].pk}/reorder/", {"after_id": str(tasks[1].pk)}, format="json"
    )
    assert res.status_code == 200, res.content


def test_scheduler_runs_repeated_unparseable_started_before_is_400(
    client: APIClient, project: Project
) -> None:
    res = client.get(
        f"/api/v1/projects/{project.pk}/scheduler-runs/?started_before=null&started_before=null"
    )
    assert res.status_code == 400
    assert "started_before" in res.json()


@pytest.mark.parametrize("value", ["9999-12-31T23:59:59-23:59", "0001-01-01T00:00:00+23:59"])
def test_scheduler_runs_extreme_datetime_is_not_a_500(
    client: APIClient, project: Project, value: str
) -> None:
    res = client.get(f"/api/v1/projects/{project.pk}/scheduler-runs/", {"started_before": value})
    assert res.status_code < 500


@pytest.mark.parametrize(
    "body",
    [
        {
            "first_sprint_capacity_points": "187108872925604",
            "start_date": "3517-09-30",
            "count": "25",
            "length_days": "2",
            "dry_run": "false",
            "junk": "x",
        },
        {"start_date": "9999-12-31", "count": 52, "length_days": 30},
        {"start_date": "5874897-01-01", "count": 3},
        {"start_date": "2026-04-01", "count": 3, "first_sprint_capacity_points": 2**63},
    ],
)
def test_sprint_generate_overflowing_input_is_4xx(
    client: APIClient, project: Project, body: dict[str, object]
) -> None:
    for dry_run in ("true", "false"):
        res = client.post(
            f"/api/v1/projects/{project.pk}/sprints/generate/",
            {**body, "dry_run": dry_run},
            format="multipart",
        )
        assert 400 <= res.status_code < 500, (dry_run, res.status_code, res.content[:300])


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/projects/{p}/board/activity/?since=9999-12-31T23:59:59-23:59",
        "/api/v1/projects/{p}/board/activity/?until=0001-01-01T00:00:00%2B23:59",
        "/api/v1/projects/{p}/history/?since=0001-01-01T00:00:00%2B23:59",
        "/api/v1/projects/{p}/forecast-snapshots/?since=9999-12-31T23:59:59-23:59",
    ],
)
def test_datetime_filters_with_out_of_range_instant_are_not_a_500(
    client: APIClient, project: Project, path: str
) -> None:
    res = client.get(path.format(p=project.pk))
    assert res.status_code < 500, (path, res.status_code)


def test_normalize_instant_bounds() -> None:
    from datetime import UTC, datetime, timedelta, timezone

    from trueppm_api.core.query_params import normalize_instant

    ok = datetime(2026, 4, 1, 12, tzinfo=timezone(timedelta(hours=2)))
    assert normalize_instant(ok) == datetime(2026, 4, 1, 10, tzinfo=UTC)
    assert normalize_instant(datetime(1, 1, 1, tzinfo=UTC)) is None
    assert normalize_instant(datetime(9999, 12, 31, tzinfo=UTC)) is None


_BAD_INSTANTS = ["0001-01-01T00:00:00+23:59", "9999-12-31T23:59:59-23:59"]


@pytest.mark.parametrize("bad", _BAD_INSTANTS)
def test_changelog_cursor_out_of_range_instant_is_400(
    client: APIClient, project: Project, bad: str
) -> None:
    import base64
    import json

    raw = json.dumps({"d": bad, "r": 0, "id": 1})
    token = base64.urlsafe_b64encode(raw.encode()).decode()
    res = client.get(f"/api/v1/projects/{project.pk}/changelog/", {"cursor": token})
    assert res.status_code == 400
    assert "cursor" in res.json()


@pytest.mark.parametrize("bad", _BAD_INSTANTS)
def test_asset_cursor_out_of_range_instant_is_400(
    client: APIClient, project: Project, bad: str
) -> None:
    import base64
    import json
    import uuid

    raw = json.dumps({"d": bad, "r": 0, "id": str(uuid.uuid4())})
    token = base64.urlsafe_b64encode(raw.encode()).decode()
    for url in (f"/api/v1/projects/{project.pk}/assets/", "/api/v1/assets/"):
        res = client.get(url, {"cursor": token})
        assert res.status_code == 400, url
        assert "cursor" in res.json()


@pytest.mark.parametrize("bad", _BAD_INSTANTS)
def test_notification_snooze_out_of_range_until_is_400(client: APIClient, bad: str) -> None:
    from trueppm_api.apps.notifications.models import Notification

    user = User.objects.get(username="fuzz_admin")
    notif = Notification.objects.create(recipient=user, event_type="mention", subject="s", body="b")
    res = client.post(f"/api/v1/me/notifications/{notif.pk}/snooze/", {"until": bad}, format="json")
    assert res.status_code == 400
    assert res.json()["detail"] == "until must be an ISO 8601 datetime or null."


@pytest.mark.parametrize("bad", _BAD_INSTANTS)
def test_git_event_out_of_range_timestamp_is_not_stale(
    project: Project, tasks: tuple[Task, Task], bad: str
) -> None:
    from trueppm_api.apps.integrations.git_automation_services import _is_stale_event
    from trueppm_api.apps.integrations.git_webhook_auth import GIT_EVENT_PR_MERGED

    assert _is_stale_event(tasks[0], GIT_EVENT_PR_MERGED, bad) is False
