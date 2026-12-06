"""Tests for the project overview API endpoints (issue #99).

Covers:
  GET /api/v1/projects/<pk>/overview/
  GET /api/v1/projects/<pk>/attention/
  GET /api/v1/projects/<pk>/my-tasks/
"""

from __future__ import annotations

import datetime
from decimal import Decimal

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskStatus, TaskType
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def other_user(db: object) -> object:
    return User.objects.create_user(username="other", password="pw")


@pytest.fixture
def client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def anon_client() -> APIClient:
    return APIClient()


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(
        name="Alpha",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
    )


@pytest.fixture
def membership(user: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)


# ---------------------------------------------------------------------------
# Helper
# ---------------------------------------------------------------------------


def make_task(project: Project, **kwargs: object) -> Task:
    """Create a Task with sane defaults for overview tests."""
    defaults: dict[str, object] = {
        "name": "Task",
        "duration": 5,
    }
    defaults.update(kwargs)
    return Task.objects.create(project=project, **defaults)


# ---------------------------------------------------------------------------
# GET /api/v1/projects/<pk>/overview/
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestProjectOverview:
    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/overview/"

    def test_unauthenticated_returns_401(
        self, anon_client: APIClient, project: Project, membership: object
    ) -> None:
        res = anon_client.get(self.url(project.pk))
        assert res.status_code == 401

    def test_non_member_returns_403(
        self, other_user: object, project: Project, membership: object
    ) -> None:
        c = APIClient()
        c.force_authenticate(user=other_user)
        res = c.get(self.url(project.pk))
        assert res.status_code == 403

    def test_unknown_project_returns_404(self, client: APIClient, membership: object) -> None:
        import uuid

        res = client.get(self.url(uuid.uuid4()))
        assert res.status_code == 404

    def test_empty_project_returns_unknown_health(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        data = res.json()
        assert data["schedule_health"] == "unknown"
        assert data["spi"] is None
        assert data["tasks_late_count"] == 0
        assert data["critical_task_count"] == 0
        assert data["next_milestone"] is None
        # No roster → the ratio is undefined, and the endpoint names the cause so
        # the card can explain the blank instead of showing a bare em-dash (#2428).
        assert data["team_utilization_pct"] is None
        assert data["team_utilization_reason"] == "no_roster"
        # Risk summary fields are always present (zero when no open risks).
        assert data["open_risk_count"] == 0
        assert data["high_risk_count"] == 0

    def test_soft_deleted_risks_are_not_counted(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        from trueppm_api.apps.projects.models import Risk

        Risk.objects.create(project=project, title="kept", probability=1, impact=1)
        Risk.objects.create(project=project, title="gone", probability=5, impact=5).soft_delete()

        data = client.get(self.url(project.pk)).json()
        assert data["open_risk_count"] == 1
        assert data["high_risk_count"] == 0

    def test_owner_name_returned_when_owner_member_exists(
        self, client: APIClient, project: Project, user: object, membership: object
    ) -> None:
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        data = res.json()
        # The user fixture creates user with username="pm"; membership is OWNER
        assert data["owner_name"] is not None
        assert "owner_name" in data

    def test_start_date_returned_in_iso_format(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        data = res.json()
        assert data["start_date"] == project.start_date.isoformat()

    def test_owner_name_is_none_when_no_owner_member(
        self, client: APIClient, project: Project
    ) -> None:
        # membership fixture not injected — project has no member, but the client
        # user is authenticated as a non-member; force-auth to bypass permission check
        # by creating a viewer membership instead
        from django.contrib.auth import get_user_model

        from trueppm_api.apps.access.models import Role

        User = get_user_model()
        viewer = User.objects.create_user(username="viewer_nm", password="pw")
        ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
        c = APIClient()
        c.force_authenticate(user=viewer)
        res = c.get(self.url(project.pk))
        assert res.status_code == 200
        # No owner-role member exists — owner_name should be None
        assert res.json()["owner_name"] is None

    def test_on_track_health_when_all_scheduled_complete(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            early_finish=yesterday,
            status=TaskStatus.COMPLETE,
            percent_complete=100.0,
        )
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        assert res.json()["schedule_health"] == "on_track"
        assert res.json()["spi"] == 1.0

    def test_critical_health_when_overdue_tasks(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        # 3 overdue, 0 complete => spi = 0
        for i in range(3):
            make_task(
                project, name=f"Late {i}", early_finish=yesterday, status=TaskStatus.NOT_STARTED
            )
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        assert res.json()["schedule_health"] == "critical"
        assert res.json()["tasks_late_count"] == 3

    def test_no_baseline_work_completed_outside_the_window_cannot_mask_late_tasks(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4238: numerator and denominator are counted over ONE task set.

        Four tasks are due by today per CPM; three are done and one is late. Two
        more are complete but sit outside the planned-by-today window — one with
        a future ``early_finish`` (CPM not rerun since), one never scheduled. The
        old independently-filtered numerator counted all five completions against
        a denominator of four (SPI 1.25, "on_track") while the same payload
        reported a late task. Scoped to one set it is 3/4 = 0.75.
        """
        today = datetime.date.today()
        yesterday = today - datetime.timedelta(days=1)
        for i in range(3):
            make_task(
                project,
                name=f"Done {i}",
                early_finish=yesterday,
                actual_finish=yesterday,
                status=TaskStatus.COMPLETE,
            )
        make_task(project, name="Late", early_finish=yesterday, status=TaskStatus.IN_PROGRESS)
        make_task(
            project,
            name="Done early, stale CPM date",
            early_finish=today + datetime.timedelta(days=10),
            actual_finish=yesterday,
            status=TaskStatus.COMPLETE,
        )
        make_task(project, name="Done, never scheduled", status=TaskStatus.COMPLETE)

        data = client.get(self.url(project.pk)).json()
        assert data["tasks_late_count"] == 1
        assert data["spi"] == 0.75
        assert data["schedule_health"] == "critical"

    def test_no_baseline_spi_never_exceeds_one(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Without a baseline there is no fixed plan to be ahead of (#4238)."""
        today = datetime.date.today()
        yesterday = today - datetime.timedelta(days=1)
        make_task(project, name="Due", early_finish=yesterday, status=TaskStatus.COMPLETE)
        make_task(
            project,
            name="Early",
            early_finish=today + datetime.timedelta(days=5),
            status=TaskStatus.COMPLETE,
        )
        data = client.get(self.url(project.pk)).json()
        assert data["spi"] == 1.0
        assert data["schedule_health"] == "on_track"

    def test_backlog_row_with_past_early_finish_is_not_counted_late(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#3676: an un-triaged BACKLOG card is not committed delivery, so it is never
        late even if some path left a past early_finish on it."""
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(project, name="Idea", early_finish=yesterday, status=TaskStatus.BACKLOG)
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        assert res.json()["tasks_late_count"] == 0

    def test_total_complete_critical_exclude_backlog_epic_recurring(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#3676: total/complete/critical speak about committed work only — backlog
        cards, epics and recurring templates are not schedule work."""
        make_task(project, name="Real", status=TaskStatus.COMPLETE, is_critical=True)
        make_task(project, name="Idea", status=TaskStatus.BACKLOG, is_critical=True)
        make_task(project, name="Epic", type=TaskType.EPIC, is_critical=True)
        make_task(project, name="Weekly", is_recurring=True, is_critical=True)
        data = client.get(self.url(project.pk)).json()
        assert data["total_tasks"] == 1
        assert data["complete_tasks"] == 1
        assert data["critical_task_count"] == 1

    def test_phase_row_with_stale_status_is_not_counted_late(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4238: a phase's stored status is never maintained (ADR-0293).

        The hosted demo's landing project read "On track · SPI 1.00" beside
        "Late 2" because the two "late" rows were phases sitting at a seeded
        NOT_STARTED over children that were all complete. A leaf that merely
        has drawer subtasks is still real work and still counts.
        """
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Assess",
            wbs_path="1",
            early_finish=yesterday,
            status=TaskStatus.NOT_STARTED,
        )
        for i in (1, 2):
            make_task(
                project,
                name=f"Assess child {i}",
                wbs_path=f"1.{i}",
                early_finish=yesterday,
                actual_finish=yesterday,
                status=TaskStatus.COMPLETE,
            )
        # Leaf-with-subtasks: its only child is a drawer subtask, so it is NOT a
        # phase and its own late status is real.
        make_task(
            project,
            name="Leaf with subtask",
            wbs_path="2",
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
        )
        make_task(project, name="Sub", wbs_path="2.1", is_subtask=True)

        data = client.get(self.url(project.pk)).json()
        assert data["tasks_late_count"] == 1
        # SPI over leaf work only: 2 children done + the late leaf = 2/3.
        assert data["spi"] == round(2 / 3, 3)

    def test_program_rollup_band_agrees_with_the_overview(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """The rollup's per-project band reads the same counts as the card (#4238)."""
        from trueppm_api.apps.projects.program_rollup import _schedule_health_by_project

        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(project, name="Late", early_finish=yesterday, status=TaskStatus.NOT_STARTED)
        make_task(project, name="Done, never scheduled", status=TaskStatus.COMPLETE)

        data = client.get(self.url(project.pk)).json()
        assert data["schedule_health"] == "critical"
        assert _schedule_health_by_project([project.pk], datetime.date.today()) == {
            project.pk: "critical"
        }

    def test_critical_count_reflects_is_critical_tasks(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        make_task(project, name="CP task", is_critical=True)
        make_task(project, name="Non-CP task", is_critical=False)
        res = client.get(self.url(project.pk))
        assert res.json()["critical_task_count"] == 1

    def test_phase_row_excluded_from_total_complete_and_critical_counts(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Same class as the late-count fix, but for total/complete/critical.

        A phase's status and is_critical are rollups of its children (ADR-0293),
        not facts about the phase row itself — counting the phase row on top of
        the children that produced its rollup double-counts their contribution.
        The phase row here is set up the way a real rollup would leave it:
        status=COMPLETE and is_critical=True, both derived from its two
        complete, critical children.
        """
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Phase",
            wbs_path="1",
            early_finish=yesterday,
            actual_finish=yesterday,
            status=TaskStatus.COMPLETE,
            is_critical=True,
        )
        for i in (1, 2):
            make_task(
                project,
                name=f"Phase child {i}",
                wbs_path=f"1.{i}",
                early_finish=yesterday,
                actual_finish=yesterday,
                status=TaskStatus.COMPLETE,
                is_critical=True,
            )

        data = client.get(self.url(project.pk)).json()
        # Two leaf children only — the phase row is excluded from all three counts.
        assert data["total_tasks"] == 2
        assert data["complete_tasks"] == 2
        assert data["critical_task_count"] == 2

    @pytest.mark.parametrize(
        "child",
        [
            {"is_subtask": True, "is_critical": True},
            {"type": TaskType.EPIC},
            {"is_recurring": True},
        ],
        ids=["subtask-child", "epic-child", "recurring-child"],
    )
    def test_critical_count_follows_the_cpm_rollup_set(
        self,
        client: APIClient,
        project: Project,
        membership: object,
        child: dict[str, object],
    ) -> None:
        """One critical chain counts once, in both directions (#4277).

        A drawer subtask's criticality is already rolled into its leaf, and a task
        whose only children are epics or recurring rows is a CPM leaf, not a phase.
        """
        make_task(project, name="Leaf", wbs_path="1", is_critical=True)
        make_task(project, name="Child", wbs_path="1.1", **child)
        assert client.get(self.url(project.pk)).json()["critical_task_count"] == 1

    def test_next_milestone_returned_when_upcoming(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        tomorrow = datetime.date.today() + datetime.timedelta(days=1)
        make_task(
            project,
            name="Phase gate",
            is_milestone=True,
            early_finish=tomorrow,
        )
        res = client.get(self.url(project.pk))
        data = res.json()
        assert data["next_milestone"] is not None
        assert data["next_milestone"]["name"] == "Phase gate"
        assert data["next_milestone"]["date"] == tomorrow.isoformat()

    def test_past_milestone_not_returned(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(project, name="Old gate", is_milestone=True, early_finish=yesterday)
        res = client.get(self.url(project.pk))
        assert res.json()["next_milestone"] is None

    def test_deleted_tasks_excluded(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        t = make_task(project, early_finish=yesterday, status=TaskStatus.NOT_STARTED)
        t.is_deleted = True
        t.save()
        res = client.get(self.url(project.pk))
        assert res.json()["tasks_late_count"] == 0

    def test_method_not_allowed_post(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        res = client.post(self.url(project.pk), {})
        assert res.status_code == 405


# ---------------------------------------------------------------------------
# GET /api/v1/projects/<pk>/attention/
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestProjectAttention:
    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/attention/"

    def test_unauthenticated_returns_401(
        self, anon_client: APIClient, project: Project, membership: object
    ) -> None:
        res = anon_client.get(self.url(project.pk))
        assert res.status_code == 401

    def test_non_member_returns_403(
        self, other_user: object, project: Project, membership: object
    ) -> None:
        c = APIClient()
        c.force_authenticate(user=other_user)
        res = c.get(self.url(project.pk))
        assert res.status_code == 403

    def test_no_items_when_project_is_healthy(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        assert res.json()["items"] == []

    def test_critical_late_task_appears(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Critical late",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
        )
        res = client.get(self.url(project.pk))
        items = res.json()["items"]
        assert len(items) == 1
        assert items[0]["type"] == "critical_task_late"
        assert items[0]["severity"] == "critical"
        assert items[0]["task_name"] == "Critical late"

    def test_backlog_critical_task_with_past_finish_is_not_listed_late(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#3676: a BACKLOG card is not committed delivery, so it is never late."""
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Idea",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.BACKLOG,
        )
        items = client.get(self.url(project.pk)).json()["items"]
        assert [i for i in items if i["type"] == "critical_task_late"] == []

    @pytest.mark.parametrize("kind", ["epic", "recurring"])
    def test_epic_and_recurring_critical_task_not_listed_late(
        self, client: APIClient, project: Project, membership: object, kind: str
    ) -> None:
        """#3676: epics and recurring templates are not committed delivery."""
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        extra: dict[str, object] = (
            {"type": TaskType.EPIC} if kind == "epic" else {"is_recurring": True}
        )
        make_task(
            project,
            name="Not committed",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
            **extra,
        )
        items = client.get(self.url(project.pk)).json()["items"]
        assert [i for i in items if i["type"] == "critical_task_late"] == []

    @pytest.mark.parametrize("kind", ["epic", "recurring"])
    def test_epic_and_recurring_not_unassigned_approaching(
        self, client: APIClient, project: Project, membership: object, kind: str
    ) -> None:
        tomorrow = datetime.date.today() + datetime.timedelta(days=1)
        extra: dict[str, object] = (
            {"type": TaskType.EPIC} if kind == "epic" else {"is_recurring": True}
        )
        make_task(
            project,
            name="Not committed",
            assignee=None,
            early_start=tomorrow,
            status=TaskStatus.NOT_STARTED,
            **extra,
        )
        items = client.get(self.url(project.pk)).json()["items"]
        assert [i for i in items if i["type"] == "unassigned_approaching"] == []

    def test_epic_with_baseline_slip_is_not_baseline_drift(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="B1", is_active=True, has_cpm_dates=True
        )
        today = datetime.date.today()
        epic = make_task(
            project,
            name="Epic",
            type=TaskType.EPIC,
            is_critical=True,
            early_finish=today + datetime.timedelta(days=3),
        )
        BaselineTask.objects.create(
            baseline=baseline, task_id=epic.pk, task_name=epic.name, finish=today, duration=1
        )
        items = client.get(self.url(project.pk)).json()["items"]
        assert [i for i in items if i["type"] == "baseline_drift"] == []

    def test_critical_phase_with_stale_status_is_not_listed_late(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4238: same class as the overview's late count — a phase's stored
        status is never maintained (ADR-0293), so only leaf work can be late."""
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Assess",
            wbs_path="1",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.NOT_STARTED,
        )
        make_task(
            project,
            name="Assess child",
            wbs_path="1.1",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
        )
        items = client.get(self.url(project.pk)).json()["items"]
        late = [i["task_name"] for i in items if i["type"] == "critical_task_late"]
        assert late == ["Assess child"]

    def test_non_critical_late_task_not_in_critical_bucket(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Non-critical late",
            is_critical=False,
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
        )
        res = client.get(self.url(project.pk))
        items = res.json()["items"]
        # Non-critical late tasks don't appear in the critical_task_late bucket
        assert not any(i["type"] == "critical_task_late" for i in items)

    def test_unassigned_approaching_task_appears(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        soon = datetime.date.today() + datetime.timedelta(days=3)
        make_task(
            project,
            name="Unassigned soon",
            assignee=None,
            early_start=soon,
            status=TaskStatus.NOT_STARTED,
        )
        res = client.get(self.url(project.pk))
        items = res.json()["items"]
        assert any(i["type"] == "unassigned_approaching" for i in items)

    def test_complete_task_not_flagged_as_critical_late(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Already done",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.COMPLETE,
            percent_complete=100.0,
        )
        res = client.get(self.url(project.pk))
        assert res.json()["items"] == []

    def test_link_target_field_present_on_all_items(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        yesterday = datetime.date.today() - datetime.timedelta(days=1)
        make_task(
            project,
            name="Late CP",
            is_critical=True,
            early_finish=yesterday,
            status=TaskStatus.IN_PROGRESS,
        )
        res = client.get(self.url(project.pk))
        items = res.json()["items"]
        assert len(items) > 0
        for item in items:
            assert "link_target" in item

    def test_overallocation_item_appears(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        from decimal import Decimal

        from trueppm_api.apps.resources.models import Resource, TaskResource

        resource = Resource.objects.create(
            name="Over Resource",
            max_units=Decimal("1.00"),
        )
        # Create two tasks each assigning 75% — total 150% > max_units
        task1 = make_task(project, name="Task A", status=TaskStatus.IN_PROGRESS)
        task2 = make_task(project, name="Task B", status=TaskStatus.NOT_STARTED)
        TaskResource.objects.create(task=task1, resource=resource, units=Decimal("0.75"))
        TaskResource.objects.create(task=task2, resource=resource, units=Decimal("0.75"))

        res = client.get(self.url(project.pk))
        items = res.json()["items"]
        assert any(i["type"] == "overallocation" for i in items)
        overalloc = next(i for i in items if i["type"] == "overallocation")
        assert overalloc["severity"] == "warning"
        assert overalloc["task_name"] == "Over Resource"


# ---------------------------------------------------------------------------
# GET /api/v1/projects/<pk>/my-tasks/
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestProjectMyTasks:
    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/my-tasks/"

    def test_unauthenticated_returns_401(
        self, anon_client: APIClient, project: Project, membership: object
    ) -> None:
        res = anon_client.get(self.url(project.pk))
        assert res.status_code == 401

    def test_non_member_returns_403(
        self, other_user: object, project: Project, membership: object
    ) -> None:
        c = APIClient()
        c.force_authenticate(user=other_user)
        res = c.get(self.url(project.pk))
        assert res.status_code == 403

    def test_returns_empty_when_no_tasks_assigned(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        assert res.json()["tasks"] == []

    def test_returns_task_due_this_week(
        self, client: APIClient, user: object, project: Project, membership: object
    ) -> None:
        today = datetime.date.today()
        week_start = today - datetime.timedelta(days=today.weekday())
        due = week_start + datetime.timedelta(days=2)
        make_task(
            project,
            name="My task",
            assignee=user,
            early_finish=due,
            status=TaskStatus.IN_PROGRESS,
        )
        res = client.get(self.url(project.pk))
        tasks = res.json()["tasks"]
        assert len(tasks) == 1
        assert tasks[0]["name"] == "My task"

    def test_excludes_task_due_next_week(
        self, client: APIClient, user: object, project: Project, membership: object
    ) -> None:
        today = datetime.date.today()
        next_monday = today - datetime.timedelta(days=today.weekday()) + datetime.timedelta(days=7)
        make_task(
            project,
            name="Next week",
            assignee=user,
            early_finish=next_monday,
            status=TaskStatus.NOT_STARTED,
        )
        res = client.get(self.url(project.pk))
        assert res.json()["tasks"] == []

    def test_excludes_complete_tasks(
        self, client: APIClient, user: object, project: Project, membership: object
    ) -> None:
        today = datetime.date.today()
        week_start = today - datetime.timedelta(days=today.weekday())
        due = week_start + datetime.timedelta(days=1)
        make_task(
            project,
            name="Done task",
            assignee=user,
            early_finish=due,
            status=TaskStatus.COMPLETE,
            percent_complete=100.0,
        )
        res = client.get(self.url(project.pk))
        assert res.json()["tasks"] == []

    def test_excludes_other_users_tasks(
        self, client: APIClient, other_user: object, project: Project, membership: object
    ) -> None:
        today = datetime.date.today()
        week_start = today - datetime.timedelta(days=today.weekday())
        due = week_start + datetime.timedelta(days=1)
        make_task(
            project,
            name="Not mine",
            assignee=other_user,
            early_finish=due,
            status=TaskStatus.IN_PROGRESS,
        )
        res = client.get(self.url(project.pk))
        assert res.json()["tasks"] == []

    def test_tasks_ordered_by_early_finish(
        self, client: APIClient, user: object, project: Project, membership: object
    ) -> None:
        today = datetime.date.today()
        week_start = today - datetime.timedelta(days=today.weekday())
        make_task(
            project,
            name="Later",
            assignee=user,
            early_finish=week_start + datetime.timedelta(days=4),
        )
        make_task(
            project,
            name="Earlier",
            assignee=user,
            early_finish=week_start + datetime.timedelta(days=1),
        )
        res = client.get(self.url(project.pk))
        names = [t["name"] for t in res.json()["tasks"]]
        assert names == ["Earlier", "Later"]


# ---------------------------------------------------------------------------
# Attention — baseline drift sort order (#394)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestAttentionDriftSort:
    """Most-slipped critical tasks must be ordered largest drift first (#394)."""

    def test_baseline_drift_items_ordered_by_largest_slip_first(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="B1", is_active=True, has_cpm_dates=True
        )
        today = datetime.date.today()
        # Five critical tasks with varying drift amounts (1, 3, 7, 2, 5 days).
        slip_days = [1, 3, 7, 2, 5]
        for i, drift in enumerate(slip_days):
            t = make_task(
                project,
                name=f"Task{i}",
                is_critical=True,
                early_finish=today + datetime.timedelta(days=drift),
            )
            BaselineTask.objects.create(
                baseline=baseline,
                task_id=t.pk,
                task_name=t.name,
                finish=today,
                duration=1,
            )

        res = client.get(f"/api/v1/projects/{project.pk}/attention/")
        assert res.status_code == 200
        import re

        drift_items = [i for i in res.json()["items"] if i["type"] == "baseline_drift"]

        # drift_days is encoded in the detail string: "Slipped +Nd vs baseline"
        def _parse_drift(item: dict) -> int:
            m = re.search(r"\+(\d+)d", item["detail"])
            return int(m.group(1)) if m else 0

        # Exactly _MAX_PER_BUCKET (3) items returned; the top 3 of the seeded
        # drifts (1/3/7/2/5) are 7, 5, 3, ordered largest-slip first. A total
        # breakage of drift detection returns zero items — which would satisfy
        # "<= 3" and skip a "len >= 2"-guarded ordering check — so assert the
        # exact count and the exact ordered drifts unconditionally.
        assert len(drift_items) == 3
        drifts = [_parse_drift(i) for i in drift_items]
        assert drifts == [7, 5, 3]

    def test_critical_phase_baseline_drift_not_double_counted(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4276: same bug class as `_critical_late_items`'s phase exclusion
        (test_critical_phase_with_stale_status_is_not_listed_late) — a phase's
        `is_critical` is a rollup of its children (ADR-0024/ADR-0293), so a
        phase would otherwise show up as its own baseline-drift item alongside
        the leaf child whose finish it mirrors.
        """
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="B1", is_active=True, has_cpm_dates=True
        )
        today = datetime.date.today()
        drifted = today + datetime.timedelta(days=5)
        phase = make_task(
            project,
            name="Phase",
            wbs_path="1",
            is_critical=True,
            early_finish=drifted,
        )
        child = make_task(
            project,
            name="Phase child",
            wbs_path="1.1",
            is_critical=True,
            early_finish=drifted,
        )
        for t in (phase, child):
            BaselineTask.objects.create(
                baseline=baseline, task_id=t.pk, task_name=t.name, finish=today, duration=1
            )

        items = client.get(f"/api/v1/projects/{project.pk}/attention/").json()["items"]
        drift_items = [i for i in items if i["type"] == "baseline_drift"]
        # Leaf child only — the phase row would otherwise double-count it.
        assert [i["task_name"] for i in drift_items] == ["Phase child"]


# ---------------------------------------------------------------------------
# Overview — SPI proxy uses baseline, allows SPI > 1.0 (#398)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestOverviewSpiProxy:
    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/overview/"

    def test_spi_above_1_when_ahead_of_schedule(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="B1", is_active=True, has_cpm_dates=True
        )
        today = datetime.date.today()
        # 2 tasks planned to finish by today per baseline; both already complete.
        # A third task also complete but not in the baseline window — ahead of schedule.
        for i in range(3):
            t = make_task(
                project,
                name=f"T{i}",
                status=TaskStatus.COMPLETE,
            )
            if i < 2:
                BaselineTask.objects.create(
                    baseline=baseline,
                    task_id=t.pk,
                    task_name=t.name,
                    finish=today,
                    duration=1,
                )

        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        spi = res.json().get("spi")
        # BCWP=3 (all complete), BCWS=2 (baseline tasks planned by today) → SPI=1.5
        assert spi is not None
        assert spi > 1.0

    def test_spi_no_cap_at_1_after_cpm_rerun(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """SPI must not drift to 1.0 when CPM pushes early_finish past today."""
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="B1", is_active=True, has_cpm_dates=True
        )
        today = datetime.date.today()
        # 1 task planned to finish today (baseline), but CPM shifted it a week out.
        # Task is still complete → SPI = 1.0 (not degraded to 0).
        t = make_task(
            project,
            name="Shifted",
            early_finish=today + datetime.timedelta(days=7),
            status=TaskStatus.COMPLETE,
        )
        BaselineTask.objects.create(
            baseline=baseline,
            task_id=t.pk,
            task_name=t.name,
            finish=today,
            duration=1,
        )

        res = client.get(self.url(project.pk))
        spi = res.json().get("spi")
        assert spi is not None
        # BCWP=1 (complete), BCWS=1 (baseline finish=today) → SPI=1.0, not 0.
        assert spi == 1.0

    def test_has_cpm_dates_false_baseline_falls_through_to_no_baseline_path(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4242: a baseline captured before CPM ran must not open the EVM path.

        Reproduces the hosted demo's "GTM Readiness" symptom: an active baseline
        with ``has_cpm_dates=False`` has mostly-null ``BaselineTask.finish`` rows,
        but one row happened to carry a real date. Under the old code that row
        alone became the EVM denominator (BCWS=1) while the numerator still
        counted every COMPLETE task project-wide (BCWP=3, including two never
        baselined at all) — SPI=3.0, "on_track", next to 3 real late tasks. With
        has_cpm_dates=False excluded, the project instead falls through to the
        no-baseline (#4238) scoped path: planned = the 4 leaf tasks due by today
        (the baselined one + the 3 late ones), complete = 1 → SPI=0.25, critical.
        """
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="Pre-CPM snapshot", is_active=True, has_cpm_dates=False
        )
        today = datetime.date.today()
        yesterday = today - datetime.timedelta(days=1)
        due_and_baselined = make_task(
            project,
            name="Due, baselined",
            early_finish=yesterday,
            actual_finish=yesterday,
            status=TaskStatus.COMPLETE,
        )
        # One real date leaked into an otherwise pre-CPM (mostly-null) baseline.
        BaselineTask.objects.create(
            baseline=baseline,
            task_id=due_and_baselined.pk,
            task_name=due_and_baselined.name,
            finish=yesterday,
            duration=1,
        )
        # Two completions with no baseline row at all — would inflate the old
        # project-wide numerator without widening the EVM denominator.
        for i in range(2):
            make_task(
                project,
                name=f"Done elsewhere {i}",
                status=TaskStatus.COMPLETE,
            )
        for i in range(3):
            make_task(
                project,
                name=f"Late {i}",
                early_finish=yesterday,
                status=TaskStatus.IN_PROGRESS,
            )

        res = client.get(self.url(project.pk))
        assert res.status_code == 200
        data = res.json()
        assert data["tasks_late_count"] == 3
        assert data["spi"] == 0.25
        assert data["schedule_health"] == "critical"

    def test_has_cpm_dates_false_baseline_with_all_null_dates_falls_through(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#4242: the all-null variant (the demo's "Platform Core" symptom).

        When every BaselineTask row is null, the old EVM path matched zero rows
        and dropped the project out of both paths entirely (planned=0 →
        "unknown" health) despite it having real late work. Excluding
        has_cpm_dates=False routes it to the no-baseline path instead, so it
        reads a real band rather than "unknown".
        """
        from trueppm_api.apps.projects.models import Baseline, BaselineTask

        baseline = Baseline.objects.create(
            project=project, name="Pre-CPM snapshot", is_active=True, has_cpm_dates=False
        )
        today = datetime.date.today()
        yesterday = today - datetime.timedelta(days=1)
        for i in range(8):
            t = make_task(
                project, name=f"Late {i}", early_finish=yesterday, status=TaskStatus.NOT_STARTED
            )
            BaselineTask.objects.create(
                baseline=baseline, task_id=t.pk, task_name=t.name, finish=None, duration=1
            )

        data = client.get(self.url(project.pk)).json()
        assert data["tasks_late_count"] == 8
        assert data["schedule_health"] == "critical"
        assert data["schedule_health"] != "unknown"


# ---------------------------------------------------------------------------
# Team utilization on the overview payload (#2428)
# ---------------------------------------------------------------------------


def _this_week() -> tuple[datetime.date, datetime.date]:
    """The Mon–Sun window the overview endpoint measures (its own definition)."""
    today = datetime.date.today()
    monday = today - datetime.timedelta(days=today.weekday())
    return monday, monday + datetime.timedelta(days=6)


@pytest.mark.django_db
class TestTeamUtilization:
    """`team_utilization_pct` / `team_utilization_reason` (rule 119, #2428).

    The card used to render a bare em-dash forever: the endpoint hardcoded `None`
    with a "populated when the resource module extends this" note, long after that
    module landed. These cover the real computation and — the point of the issue —
    that an undefined ratio is distinguishable from a real 0%.
    """

    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/overview/"

    def _roster(
        self,
        project: Project,
        *,
        max_units: str = "1.0",
        units_override: str | None = None,
        name: str = "Dana",
    ) -> Resource:
        resource = Resource.objects.create(name=name, max_units=Decimal(max_units))
        ProjectResource.objects.create(
            project=project,
            resource=resource,
            units_override=Decimal(units_override) if units_override is not None else None,
        )
        return resource

    def _assign_all_week(self, project: Project, resource: Resource, units: str = "1.0") -> Task:
        """Assign `resource` to a task covering the whole measured window."""
        start, end = _this_week()
        task = make_task(project, name="Wiring", early_start=start, early_finish=end)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal(units))
        return task

    def test_no_roster_reports_a_reason_not_a_bare_null(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # The bug: a null percent with nothing to explain it, so the card could not
        # tell "no one is allocated" from "this is broken".
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] is None
        assert data["team_utilization_reason"] == "no_roster"

    def test_idle_roster_is_a_real_zero_not_a_reason(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # Nobody allocated is a *meaningful answer*, so it must render as 0% rather
        # than as an unavailable card — that distinction is the whole issue.
        self._roster(project)
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] == 0.0
        assert data["team_utilization_reason"] is None

    def test_fully_booked_roster_reads_100_percent(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        resource = self._roster(project)
        self._assign_all_week(project, resource)
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] == 100.0
        assert data["team_utilization_reason"] is None

    def test_half_time_assignment_halves_the_ratio(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        resource = self._roster(project)
        self._assign_all_week(project, resource, units="0.5")
        assert client.get(self.url(project.pk)).json()["team_utilization_pct"] == 50.0

    def test_overallocation_exceeds_100_percent(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # Two concurrent full-time tasks on one person — the state the card's
        # critical band exists to surface.
        resource = self._roster(project)
        self._assign_all_week(project, resource)
        self._assign_all_week(project, resource)
        assert client.get(self.url(project.pk)).json()["team_utilization_pct"] == 200.0

    def test_idle_roster_member_dilutes_the_ratio(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # A rostered-but-unassigned person is idle capacity and belongs in the
        # denominator; counting only assignees would peg this team at 100%.
        busy = self._roster(project, name="Dana")
        self._roster(project, name="Ravi")
        self._assign_all_week(project, busy)
        assert client.get(self.url(project.pk)).json()["team_utilization_pct"] == 50.0

    def test_units_override_wins_over_resource_max_units(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # "Half on this project" halves the denominator, so the same assignment
        # reads as fully booked rather than half booked.
        resource = self._roster(project, max_units="1.0", units_override="0.5")
        self._assign_all_week(project, resource, units="0.5")
        assert client.get(self.url(project.pk)).json()["team_utilization_pct"] == 100.0

    def test_off_roster_assignee_brings_its_own_capacity(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # TaskResource does not require a ProjectResource row. Counting only the
        # roster would put these hours in the numerator with no denominator and
        # report a phantom overallocation, so the population is the union.
        stranger = Resource.objects.create(name="Contractor", max_units=Decimal("1.0"))
        self._assign_all_week(project, stranger)
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] == 100.0
        assert data["team_utilization_reason"] is None

    def test_zero_capacity_roster_reports_no_capacity(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # A ratio over zero capacity is undefined, not zero — so this is a reason.
        self._roster(project, max_units="0.0")
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] is None
        assert data["team_utilization_reason"] == "no_capacity"

    def test_work_outside_the_window_is_not_counted(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # The card answers "how loaded is this team *now*", so next month's crunch
        # must not inflate this week's reading.
        resource = self._roster(project)
        _, end = _this_week()
        future = make_task(
            project,
            name="Later",
            early_start=end + datetime.timedelta(days=14),
            early_finish=end + datetime.timedelta(days=18),
        )
        TaskResource.objects.create(task=future, resource=resource, units=Decimal("1.0"))
        assert client.get(self.url(project.pk)).json()["team_utilization_pct"] == 0.0

    def test_idle_roster_members_capacity_uses_the_real_project_calendar(
        self, client: APIClient, user: object, membership: object
    ) -> None:
        """#4266 mutation baseline: an idle roster member's capacity is resolved
        via a SEPARATE ``_resolve_resource_calendar`` call than a loaded member's
        (whose hours come straight off the daily engine's own row) — so a bug
        that drops ``project_cal`` only on that idle path is invisible to every
        other test here, which all use the 8h/day calendar default and so can't
        tell "real project hours" apart from "silently fell back to the 8h
        default". Resource A is idle on a 4h/day, Monday-only calendar — if the
        idle path's project_cal were ignored, A's capacity would double (the
        8h/5-working-day default) and dilute the ratio to 33.3%, not 50%.
        """
        cal = Calendar.objects.create(name="ShortWeek", working_days=31, hours_per_day=4.0)
        p = Project.objects.create(name="Short", start_date=datetime.date(2026, 1, 1), calendar=cal)
        ProjectMembership.objects.create(project=p, user=user, role=Role.OWNER)
        idle = Resource.objects.create(name="Idle", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=p, resource=idle)
        busy = Resource.objects.create(name="Busy", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=p, resource=busy)
        start, end = _this_week()
        task = Task.objects.create(
            project=p, name="Wiring", duration=5, early_start=start, early_finish=end
        )
        TaskResource.objects.create(task=task, resource=busy, units=Decimal("1.0"))

        data = client.get(self.url(p.pk)).json()
        # busy: 4h/day x 5 days = 20h load, 20h capacity. idle (correct): 4h/day x
        # 5 days = 20h capacity, 0 load. Total 20/40 = 50%. If idle's capacity
        # instead fell back to the 8h default it would be 40h, giving 20/60 = 33.3%.
        assert data["team_utilization_pct"] == 50.0

    def test_idle_roster_members_capacity_uses_the_real_project_working_days(
        self, client: APIClient, user: object, membership: object
    ) -> None:
        """#4266 mutation baseline: the idle-member branch resolves its working-
        day MASK from a local ``_resolve_project_calendar(project_cal)`` call —
        separate from the daily engine's own (correct) resolution that a loaded
        member's row already carries. A bug that drops ``project_cal`` on just
        this call falls back to the Mon-Fri default mask, which the sibling test
        above cannot see because its calendar's mask (31, Mon-Fri) IS the
        default — only hours_per_day differs there. Here the real calendar is
        Mon-Wed only (3 working days, not 5), so a fallback to the 5-day default
        changes idle's capacity and therefore the ratio.
        """
        cal = Calendar.objects.create(name="MonWed", working_days=7, hours_per_day=8.0)
        p = Project.objects.create(
            name="Short3Day", start_date=datetime.date(2026, 1, 1), calendar=cal
        )
        ProjectMembership.objects.create(project=p, user=user, role=Role.OWNER)
        idle = Resource.objects.create(name="Idle", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=p, resource=idle)
        busy = Resource.objects.create(name="Busy", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=p, resource=busy)
        start, end = _this_week()
        task = Task.objects.create(
            project=p, name="Wiring", duration=5, early_start=start, early_finish=end
        )
        TaskResource.objects.create(task=task, resource=busy, units=Decimal("1.0"))

        data = client.get(self.url(p.pk)).json()
        # busy (via the engine, correctly Mon-Wed): 8h/day x 3 days = 24h load,
        # 24h capacity -> 100% on its own. idle (correct, same real mask): 8h/day
        # x 3 days = 24h capacity, 0 load. Total 24/48 = 50%. If idle's mask fell
        # back to the 5-day Mon-Fri default, idle capacity would be 40h, giving
        # 24/64 = 37.5%.
        assert data["team_utilization_pct"] == 50.0

    def test_two_loaded_resources_sum_their_load_not_overwrite_it(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Both resources carry real load — if the accumulator overwrote instead
        of summing, the ratio would reflect only whichever resource's row was
        processed last, not their combined load."""
        a = self._roster(project, name="A")
        b = self._roster(project, name="B")
        self._assign_all_week(project, a, units="1.0")
        self._assign_all_week(project, b, units="0.5")
        data = client.get(self.url(project.pk)).json()
        # (1.0 + 0.5) / 2 members x 1.0 capacity each = 75%, not either resource's
        # own 100% or 50% alone.
        assert data["team_utilization_pct"] == 75.0

    def test_fractional_capacity_between_zero_and_one_is_a_real_zero_not_no_capacity(
        self, client: APIClient, user: object, membership: object
    ) -> None:
        """Capacity strictly between 0 and 1 (0.2h here) must still be treated as
        *real* capacity — the undefined-ratio guard checks `<= 0`, not `<= 1`."""
        cal = Calendar.objects.create(
            name="OneDayTiny", working_days=1, hours_per_day=0.2
        )  # Monday only
        p = Project.objects.create(name="Tiny", start_date=datetime.date(2026, 1, 1), calendar=cal)
        ProjectMembership.objects.create(project=p, user=user, role=Role.OWNER)
        Resource.objects.create(name="Idle")
        resource = Resource.objects.create(name="Idle2", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=p, resource=resource)

        data = client.get(self.url(p.pk)).json()
        assert data["team_utilization_pct"] == 0.0
        assert data["team_utilization_reason"] is None

    def test_pct_rounds_to_one_decimal_not_an_integer(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """One of three equally-capacitied roster members is fully booked: a
        repeating-decimal ratio (33.333...%) that an int-returning `round` or a
        2-decimal `round` would both render differently from the documented
        1-decimal contract."""
        busy = self._roster(project, name="Busy")
        self._roster(project, name="Idle1")
        self._roster(project, name="Idle2")
        self._assign_all_week(project, busy, units="1.0")
        data = client.get(self.url(project.pk)).json()
        assert data["team_utilization_pct"] == 33.3


# ---------------------------------------------------------------------------
# Added time — the schedule risk premium on the overview payload (#2483)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestOverviewAddedTime:
    """The premium travels with project health, not only with a forecast run.

    Promoting it onto this payload is the whole point of #2483: every consumer of
    project health — cards, MCP health reads, rollups — can now answer "how much
    time is risk adding here" without running a simulation of its own.
    """

    @staticmethod
    def url(pk: object) -> str:
        return f"/api/v1/projects/{pk}/overview/"

    @staticmethod
    def make_run(project: Project, **kwargs: object) -> object:
        from trueppm_api.apps.scheduling.models import MonteCarloRun

        defaults: dict[str, object] = {
            "p50": datetime.date(2026, 10, 26),
            "p80": datetime.date(2026, 11, 4),
            "p95": datetime.date(2026, 11, 20),
            "cpm_finish": datetime.date(2026, 10, 24),
            "n_simulations": 2000,
        }
        defaults.update(kwargs)
        return MonteCarloRun.objects.create(project=project, **defaults)

    def test_reports_not_run_when_no_simulation_exists(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        data = client.get(self.url(project.pk)).json()

        assert data["risk_premium_state"] == "not_run"
        assert data["risk_premium_days"] is None

    def test_carries_the_premium_and_both_dates_it_spans(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        self.make_run(project)

        data = client.get(self.url(project.pk)).json()

        assert data["risk_premium_days"] == 11
        assert data["risk_premium_cpm_finish"] == "2026-10-24"
        assert data["risk_premium_p80"] == "2026-11-04"
        assert data["risk_premium_state"] in {"premium", "stale"}

    def test_reads_the_most_recent_run(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        self.make_run(project, p80=datetime.date(2026, 12, 25))
        newest = self.make_run(project, p80=datetime.date(2026, 11, 4))

        data = client.get(self.url(project.pk)).json()

        assert data["risk_premium_days"] == 11
        assert data["risk_premium_as_of"] == newest.taken_at.isoformat()  # type: ignore[attr-defined]

    def test_an_unestimated_project_is_unmeasurable_not_a_zero_premium(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """The safety property, end to end.

        A flat run on a project with no three-point estimates must not reach the
        client as a premium of 0 days — that would present the least-understood
        project as the safest one.
        """
        self.make_run(
            project,
            p80=datetime.date(2026, 10, 24),
            diagnostic={
                "deterministic": True,
                "reason": "no_estimates",
                "tasks_total": 8,
                "tasks_with_variance": 0,
            },
        )

        data = client.get(self.url(project.pk)).json()

        assert data["risk_premium_state"] == "unmeasurable"
        assert data["risk_premium_reason"] == "no_estimates"
        # No commitment date is offered: a flat run's "P80" is the CPM date under
        # another name, and acting on it would mean acting on an uncomputed forecast.
        assert data["risk_premium_p80"] is None

    def test_requires_project_membership(self, project: Project, other_user: object) -> None:
        c = APIClient()
        c.force_authenticate(user=other_user)
        assert c.get(self.url(project.pk)).status_code == 403

    # -- plan-version drift beside the age-only premium (#5063, ADR-0954 amendment) --

    def test_a_run_behind_the_plan_version_reads_project_changed(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Acceptance (1): run at N, project at N+1 reads stale on the Overview."""
        Project.objects.filter(pk=project.pk).update(last_sync_version=7)
        self.make_run(project, plan_version=7)
        Project.objects.filter(pk=project.pk).update(last_sync_version=8)

        data = client.get(self.url(project.pk)).json()

        assert data["forecast_staleness"] == "project_changed"
        assert data["plan_version"] == 7
        assert data["plan_version_current"] == 8

    def test_a_run_at_the_current_plan_version_reads_current(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        Project.objects.filter(pk=project.pk).update(last_sync_version=7)
        self.make_run(project, plan_version=7)

        data = client.get(self.url(project.pk)).json()

        assert data["forecast_staleness"] == "current"

    def test_a_null_plan_version_run_falls_back_to_age_never_current(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Acceptance (2): a pre-#3140 run has no version to compare, so a young one is
        `unknown` (not `current`) and an old one is `aged`."""
        from django.utils import timezone

        from trueppm_api.apps.scheduling.models import MonteCarloRun

        run = self.make_run(project, plan_version=None)
        assert client.get(self.url(project.pk)).json()["forecast_staleness"] == "unknown"

        MonteCarloRun.objects.filter(pk=run.pk).update(  # type: ignore[attr-defined]
            taken_at=timezone.now() - datetime.timedelta(days=30)
        )
        assert client.get(self.url(project.pk)).json()["forecast_staleness"] == "aged"

    def test_a_no_op_save_DOES_move_the_plan_version_so_the_card_flips(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """Documents actual behavior, not the issue's hoped-for one (#5063 acc. 2).

        `VersionedModel.save()` advances `server_version` and draws a new `sync_seq`
        on EVERY save, changed or not, so `Project.last_sync_version` moves on a
        no-op `save()` and the forecast reads `project_changed`. This is the
        over-approximation ADR-0954 §2 accepts (false-stale, never false-fresh); the
        precise schedule-only counter is the upgrade path. A CPM `bulk_update` does
        not move it (pinned in test_forecast_staleness.py).
        """
        task = make_task(project)
        project.refresh_from_db()
        self.make_run(project, plan_version=project.last_sync_version)
        assert client.get(self.url(project.pk)).json()["forecast_staleness"] == "current"

        task.refresh_from_db()
        task.save()

        data = client.get(self.url(project.pk)).json()
        assert data["forecast_staleness"] == "project_changed"

    def test_plan_drift_never_changes_the_age_only_risk_premium_state(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """ADR-0954 §6 pin: drift is a separate key and must not fold into
        `risk_premium_state`, which would read stale after any synced write and lose
        the premium/zero/negative classification."""
        Project.objects.filter(pk=project.pk).update(last_sync_version=7)
        self.make_run(project, plan_version=7)
        before = client.get(self.url(project.pk)).json()

        Project.objects.filter(pk=project.pk).update(last_sync_version=99)
        after = client.get(self.url(project.pk)).json()

        assert after["forecast_staleness"] == "project_changed"
        assert before["forecast_staleness"] == "current"
        for key in (
            "risk_premium_state",
            "risk_premium_band",
            "risk_premium_days",
            "risk_premium_as_of",
        ):
            assert after[key] == before[key], key
        assert after["risk_premium_state"] != "stale"

    def test_the_forecast_payload_reports_the_same_premium_for_the_same_run(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        """#2531 — two payloads, one derivation.

        Added time now rides the forecast payload as well, so the shell can render it
        on Schedule, Board and Table without fetching project health. The two must be
        the same eight keys with the same values off the same run: if they could
        disagree, the user would meet two different answers to "how much time is risk
        adding" depending on which screen they were standing on.
        """
        self.make_run(project)

        overview = client.get(self.url(project.pk)).json()
        forecast = client.get(f"/api/v1/projects/{project.pk}/monte-carlo/latest/").json()

        premium_keys = [k for k in overview if k.startswith("risk_premium_")]
        assert len(premium_keys) == 8
        assert {k: forecast[k] for k in premium_keys} == {k: overview[k] for k in premium_keys}


# ---------------------------------------------------------------------------
# #5103: Overview facts the redesigned page needs, each defined (ADR-1314)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_overview_serves_new_facts_with_definitions(
    client: APIClient, project: Project, membership: ProjectMembership
) -> None:
    from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
    from trueppm_api.apps.projects.models import Baseline, BaselineTask

    tomorrow = datetime.date.today() + datetime.timedelta(days=1)
    base_day = tomorrow - datetime.timedelta(days=3)
    ms = make_task(
        project, name="Gate", duration=0, is_milestone=True, early_finish=tomorrow, total_float=4
    )
    make_task(project, name="Planned", duration=3)
    baseline = Baseline.objects.create(
        project=project, name="B", is_active=True, has_cpm_dates=True
    )
    BaselineTask.objects.create(
        baseline=baseline, task_id=ms.pk, task_name="Gate", finish=base_day, duration=0
    )

    data = client.get(f"/api/v1/projects/{project.pk}/overview/").json()

    assert data["total_tasks"] == 2
    assert data["tasks_with_duration_count"] == 1
    assert data["next_milestone"]["baseline_date"] == base_day.isoformat()
    assert data["next_milestone"]["total_float"] == 4
    for key in (
        "critical_task_count",
        "complete_tasks",
        "tasks_with_duration_count",
        "next_milestone_baseline_date",
        "next_milestone_total_float",
    ):
        assert data["definitions"][key] == METRIC_DEFINITIONS[key]


@pytest.mark.django_db
def test_next_milestone_without_baseline_has_null_baseline_date(
    client: APIClient, project: Project, membership: ProjectMembership
) -> None:
    tomorrow = datetime.date.today() + datetime.timedelta(days=1)
    make_task(project, name="Gate", duration=0, is_milestone=True, early_finish=tomorrow)
    data = client.get(f"/api/v1/projects/{project.pk}/overview/").json()
    assert data["next_milestone"]["baseline_date"] is None


@pytest.mark.django_db
class TestOverviewSupportingFacts:
    """Over-allocated people (next 8 weeks) and the changes-feed boundary (#5103)."""

    def url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/overview/"

    def _overbook(self, project: Project, name: str = "Dana") -> None:
        resource = Resource.objects.create(name=name, max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=project, resource=resource)
        start, end = _this_week()
        task = make_task(project, name="Crunch", early_start=start, early_finish=end)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.5"))

    def test_counts_people_over_100_percent_with_window_and_definition(
        self, project: Project, other_user: object
    ) -> None:
        # A Scheduler is in the TEAM band, which reads the capacity signal by default.
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.SCHEDULER)
        client = APIClient()
        client.force_authenticate(user=other_user)
        self._overbook(project)
        resource = Resource.objects.create(name="Lee", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=project, resource=resource)
        data = client.get(self.url(project.pk)).json()
        assert data["over_allocated_count"] == 1
        assert data["over_allocated_reason"] is None
        monday, _ = _this_week()
        assert data["over_allocated_window"]["start"] == monday.isoformat()
        assert (
            data["over_allocated_window"]["end"]
            == (monday + datetime.timedelta(weeks=8, days=-1)).isoformat()
        )
        assert "time off removed" in data["definitions"]["over_allocated_count"]

    def test_member_below_scheduler_is_withheld_not_zero(
        self, project: Project, other_user: object
    ) -> None:
        # Per-person capacity: a Member must not read it through an aggregate tile,
        # the same gate as /me/people-load/ (a one-person team's count IS their load).
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.MEMBER)
        self._overbook(project)
        c = APIClient()
        c.force_authenticate(user=other_user)
        data = c.get(self.url(project.pk)).json()
        assert data["over_allocated_count"] is None
        assert data["over_allocated_reason"] == "withheld"
        assert data["over_allocated_window"] is None

    def test_owner_is_withheld_until_the_team_shares_capacity_upward(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # ADR-0104: the PM band does not read per-person capacity by default, so the
        # tile follows the same policy as the sprint panel and /me/people-load/.
        self._overbook(project)
        data = client.get(self.url(project.pk)).json()
        assert data["over_allocated_reason"] == "withheld"

    def test_changes_since_is_this_monday_midnight(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        data = client.get(self.url(project.pk)).json()
        monday, _ = _this_week()
        assert data["changes_since"].startswith(monday.isoformat() + "T00:00:00")
        assert "Monday" in data["definitions"]["changes_since"]

    def test_owner_is_counted_once_the_team_shares_capacity_upward(
        self, client: APIClient, project: Project, membership: object
    ) -> None:
        # Positive control for the withheld case above: the gate is the policy, not the
        # role, so raising the ceiling and audience to the PM band opens the tile.
        from trueppm_api.apps.projects import signal_privacy_services as svc
        from trueppm_api.apps.projects.models import SignalAudience

        self._overbook(project)
        policy = svc.get_or_create_policy(project)
        svc.raise_signal_ceiling(policy, "capacity", SignalAudience.TEAM_SM_PM)
        svc.set_signal_audience(policy, "capacity", SignalAudience.TEAM_SM_PM)
        data = client.get(self.url(project.pk)).json()
        assert data["over_allocated_reason"] is None
        assert data["over_allocated_count"] == 1

    def test_bookings_on_another_project_are_not_counted(
        self, project: Project, calendar: Calendar, other_user: object
    ) -> None:
        # Dana is at 60% here and 100% on "Elsewhere": over 100% in total. The caller
        # is a Scheduler on BOTH, so a count over the caller's readable projects would
        # read 1; this project's figure counts this project's bookings only.
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.SCHEDULER)
        other = Project.objects.create(
            name="Elsewhere", start_date=datetime.date(2026, 1, 1), calendar=calendar
        )
        ProjectMembership.objects.create(project=other, user=other_user, role=Role.SCHEDULER)
        dana = Resource.objects.create(name="Dana", max_units=Decimal("1.0"))
        start, end = _this_week()
        for proj, units in ((project, "0.6"), (other, "1.0")):
            ProjectResource.objects.create(project=proj, resource=dana)
            task = make_task(proj, name="Work", early_start=start, early_finish=end)
            TaskResource.objects.create(task=task, resource=dana, units=Decimal(units))
        c = APIClient()
        c.force_authenticate(user=other_user)
        data = c.get(self.url(project.pk)).json()
        assert data["over_allocated_reason"] is None
        assert data["over_allocated_count"] == 0

    def test_admin_is_counted_once_the_team_shares_capacity_upward(
        self, project: Project, other_user: object
    ) -> None:
        # Admin sits in the PM band with the Owner: the shared policy opens it too.
        from trueppm_api.apps.projects import signal_privacy_services as svc
        from trueppm_api.apps.projects.models import SignalAudience

        ProjectMembership.objects.create(project=project, user=other_user, role=Role.ADMIN)
        self._overbook(project)
        policy = svc.get_or_create_policy(project)
        svc.raise_signal_ceiling(policy, "capacity", SignalAudience.TEAM_SM_PM)
        svc.set_signal_audience(policy, "capacity", SignalAudience.TEAM_SM_PM)
        c = APIClient()
        c.force_authenticate(user=other_user)
        data = c.get(self.url(project.pk)).json()
        assert data["over_allocated_reason"] is None
        assert data["over_allocated_count"] == 1

    def test_viewer_is_withheld(self, project: Project, other_user: object) -> None:
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.VIEWER)
        self._overbook(project)
        c = APIClient()
        c.force_authenticate(user=other_user)
        data = c.get(self.url(project.pk)).json()
        assert data["over_allocated_count"] is None
        assert data["over_allocated_reason"] == "withheld"
        assert data["over_allocated_window"] is None

    def test_archived_project_still_serves_the_count(
        self, project: Project, other_user: object
    ) -> None:
        # Archived is read-only, not unreadable: /me/people-load/ keeps archived
        # projects in scope, so the project's own echo must agree.
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.SCHEDULER)
        self._overbook(project)
        Project.objects.filter(pk=project.pk).update(is_archived=True)
        c = APIClient()
        c.force_authenticate(user=other_user)
        resp = c.get(self.url(project.pk))
        assert resp.status_code == 200
        assert resp.json()["over_allocated_count"] == 1

    def _agent(self, owner: object, grant: dict[str, str] | None) -> APIClient:
        import secrets

        from trueppm_api.apps.agents.models import AgentActionChainHead
        from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
        from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken

        AgentActionChainHead.objects.get_or_create(pk=1)
        raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
        ApiToken.objects.create(
            owner=owner,
            name="Claude",
            token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
            token_hash=sha256_hex(raw),
            created_by=owner,
            scopes=[SCOPE_MCP_READ],
            agent_scope=grant,
        )
        c = APIClient()
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        return c

    @pytest.mark.parametrize(("resources", "expected"), [("none", None), ("read", 1)])
    def test_agent_needs_the_resources_area(
        self, project: Project, other_user: object, resources: str, expected: int | None
    ) -> None:
        # The Overview is a `schedule` read, but this figure is per-person capacity,
        # which /utilization/ and /resources/summary/ refuse a resources=none agent.
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.SCHEDULER)
        self._overbook(project)
        grant = {
            "schedule": "read",
            "dependencies": "read",
            "resources": resources,
            "baselines": "read",
        }
        resp = self._agent(other_user, grant).get(self.url(project.pk))
        assert resp.status_code == 200, resp.content
        data = resp.json()
        assert data["over_allocated_count"] == expected
        assert data["over_allocated_reason"] == ("withheld" if expected is None else None)


# ---------------------------------------------------------------------------
# #4936: the Overview reads a bare assignee the way the heat map and the digest
# do, with both sources counted once each.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_team_utilization_counts_a_bare_assignee_once_beside_a_tracked_row(
    client: APIClient, project: Project, membership: ProjectMembership, other_user: object
) -> None:
    """A tracked row (0.5) on one task, a bare assignee on another (+1.0 estimate),
    and a third task carrying both a 0.25 row and the same assignee, where the row
    suppresses the estimate: 175%, not 275%."""
    start, end = _this_week()
    dana = Resource.objects.create(name="Dana", max_units=Decimal("1.0"), user=other_user)
    ProjectResource.objects.create(project=project, resource=dana)
    tracked = make_task(project, name="Tracked", early_start=start, early_finish=end)
    TaskResource.objects.create(task=tracked, resource=dana, units=Decimal("0.5"))
    # NOT_STARTED: the estimate covers open work, and a bare Task defaults to BACKLOG.
    open_work = {"early_start": start, "early_finish": end, "status": TaskStatus.NOT_STARTED}
    make_task(project, name="Bare", assignee=other_user, **open_work)
    both = make_task(project, name="Both", assignee=other_user, **open_work)
    TaskResource.objects.create(task=both, resource=dana, units=Decimal("0.25"))

    data = client.get(f"/api/v1/projects/{project.pk}/overview/").json()

    assert data["team_utilization_pct"] == 175.0


# ---------------------------------------------------------------------------
# #5206: the Resources KPI and the Overview tile are two metrics, and these are the
# three places they differ (ADR-1314, amendment of 2026-12-06). Each case asserts
# both sides so a silent reconciliation of either shows up here.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestResourcesSummaryVsOverviewOverAllocation:
    def _scheduler(self, project: Project, other_user: object) -> APIClient:
        ProjectMembership.objects.create(project=project, user=other_user, role=Role.SCHEDULER)
        c = APIClient()
        c.force_authenticate(user=other_user)
        return c

    def _counts(self, c: APIClient, project: Project) -> tuple[object, object]:
        summary = c.get(f"/api/v1/projects/{project.pk}/resources/summary/")
        overview = c.get(f"/api/v1/projects/{project.pk}/overview/").json()
        return (
            summary.json()["over_allocated_count"] if summary.status_code == 200 else 409,
            overview["over_allocated_count"],
        )

    def test_part_time_roster_override(self, project: Project, other_user: object) -> None:
        """0.6 on a 0.5 roster slot: over on Resources (the slot), not on the
        Overview (default units across projects)."""
        c = self._scheduler(project, other_user)
        start, end = _this_week()
        jo = Resource.objects.create(name="Jo", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=project, resource=jo, units_override=Decimal("0.5"))
        task = make_task(project, name="Work", early_start=start, early_finish=end)
        TaskResource.objects.create(task=task, resource=jo, units=Decimal("0.6"))

        assert self._counts(c, project) == (1, 0)

    def test_project_holiday_week(
        self, project: Project, calendar: Calendar, other_user: object
    ) -> None:
        """A person with no calendar of their own, 1.1 units through a week with a
        project holiday: the project calendar gives 4 days of capacity (110%), the
        person's Monday-to-Friday default gives 5 (88%)."""
        from trueppm_api.apps.projects.models import CalendarException

        c = self._scheduler(project, other_user)
        start, end = _this_week()
        wednesday = start + datetime.timedelta(days=2)
        CalendarException.objects.create(calendar=calendar, exc_start=wednesday, exc_end=wednesday)
        kim = Resource.objects.create(name="Kim", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=project, resource=kim)
        task = make_task(project, name="Work", early_start=start, early_finish=end)
        TaskResource.objects.create(task=task, resource=kim, units=Decimal("1.1"))

        assert self._counts(c, project) == (1, 0)

    def test_no_cpm_result(self, project: Project, other_user: object) -> None:
        """No computed dates: Resources refuses (409); the Overview reads 0."""
        c = self._scheduler(project, other_user)
        lee = Resource.objects.create(name="Lee", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=project, resource=lee)
        task = make_task(project, name="Unscheduled", early_start=None, early_finish=None)
        TaskResource.objects.create(task=task, resource=lee, units=Decimal("1.5"))

        assert self._counts(c, project) == (409, 0)
