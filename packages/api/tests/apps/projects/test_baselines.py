"""Tests for the Baseline and BaselineTask API (issue #9)."""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    ImmutableModelError,
    Project,
    ProjectLifecycle,
    Task,
    TaskStatus,
)

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def viewer(db: object) -> object:
    return User.objects.create_user(username="viewer", password="pw")


@pytest.fixture
def member(db: object) -> object:
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def viewer_client(viewer: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


@pytest.fixture
def member_client(member: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=member)
    return c


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    # A draft: on a committed (ACTIVE) plan the activate route is refused with
    # `use_baseline_decision` and the baseline moves only through
    # `baseline-decisions/` (ADR-1477 §5), pinned in test_baseline_changeset.py.
    return Project.objects.create(
        name="Alpha",
        start_date=date(2026, 3, 2),
        calendar=calendar,
        lifecycle=ProjectLifecycle.DRAFT,
    )


@pytest.fixture
def owner_membership(user: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)


@pytest.fixture
def viewer_membership(viewer: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)


@pytest.fixture
def member_membership(member: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)


@pytest.fixture
def tasks_with_cpm(project: Project) -> list[Task]:
    """Three tasks with CPM dates set — baseline creation can snapshot them."""
    return [
        Task.objects.create(
            project=project,
            name=f"Task {i}",
            duration=5 + i,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6 + i),
        )
        for i in range(3)
    ]


@pytest.fixture
def tasks_without_cpm(project: Project) -> list[Task]:
    """Three tasks with no CPM dates — baseline will have has_cpm_dates=False."""
    return [Task.objects.create(project=project, name=f"NoCpm {i}", duration=3) for i in range(3)]


# ---------------------------------------------------------------------------
# Model: BaselineTask immutability
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineTaskImmutability:
    def test_create_succeeds(self, project: Project, tasks_with_cpm: list[Task]) -> None:
        baseline = Baseline.objects.create(project=project, name="B1")
        bt = BaselineTask(
            baseline=baseline,
            task_id=tasks_with_cpm[0].id,
            task_name="Task 0",
            start=date(2026, 4, 1),
            finish=date(2026, 4, 6),
            duration=5,
        )
        bt.save()  # INSERT — must succeed
        assert BaselineTask.objects.filter(pk=bt.pk).exists()

    def test_update_raises_immutable_error(
        self, project: Project, tasks_with_cpm: list[Task]
    ) -> None:
        baseline = Baseline.objects.create(project=project, name="B1")
        bt = BaselineTask.objects.create(
            baseline=baseline,
            task_id=tasks_with_cpm[0].id,
            task_name="Task 0",
            start=date(2026, 4, 1),
            finish=date(2026, 4, 6),
            duration=5,
        )
        bt.task_name = "Mutated"
        with pytest.raises(ImmutableModelError):
            bt.save()


# ---------------------------------------------------------------------------
# API: create baseline
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineCreate:
    def test_create_snapshots_all_tasks(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        baseline_id = r.data["id"]
        assert BaselineTask.objects.filter(baseline_id=baseline_id).count() == 3
        assert r.data["task_count"] == 3
        assert r.data["has_cpm_dates"] is True

    def test_auto_name_increments(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r1 = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            r2 = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r1.data["name"] == "Baseline 1"
        assert r2.data["name"] == "Baseline 2"

    def test_custom_name_accepted(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(
                f"/api/v1/projects/{project.pk}/baselines/",
                {"name": "Pre-concrete pour"},
                format="json",
            )
        assert r.status_code == 201
        assert r.data["name"] == "Pre-concrete pour"

    def test_duplicate_name_rejected(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            client.post(
                f"/api/v1/projects/{project.pk}/baselines/",
                {"name": "Sprint 1"},
                format="json",
            )
            r = client.post(
                f"/api/v1/projects/{project.pk}/baselines/",
                {"name": "Sprint 1"},
                format="json",
            )
        assert r.status_code == 400

    def test_has_cpm_dates_false_when_no_cpm(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_without_cpm: list[Task],
    ) -> None:
        """Option C: baseline creation succeeds even without CPM dates; flag is set."""
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        assert r.data["has_cpm_dates"] is False

    def test_member_cannot_create(
        self,
        member_client: APIClient,
        project: Project,
        member_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        r = member_client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 403

    def test_viewer_cannot_create(
        self,
        viewer_client: APIClient,
        project: Project,
        viewer_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        r = viewer_client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 403

    @pytest.mark.django_db(transaction=True)
    def test_broadcasts_baseline_created(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast:
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        event_types = [call.args[1] for call in mock_broadcast.call_args_list]
        assert "baseline_created" in event_types


# ---------------------------------------------------------------------------
# API: list / retrieve
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineRead:
    def test_list_returns_project_baselines(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            client.post(f"/api/v1/projects/{project.pk}/baselines/")
            client.post(f"/api/v1/projects/{project.pk}/baselines/")
        r = client.get(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 200
        assert len(r.data.get("results", r.data)) == 2

    def test_retrieve_includes_task_snapshot(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            create_r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        baseline_id = create_r.data["id"]
        r = client.get(f"/api/v1/projects/{project.pk}/baselines/{baseline_id}/")
        assert r.status_code == 200
        assert len(r.data["tasks"]) == 3
        task_data = r.data["tasks"][0]
        assert "task_id" in task_data
        assert "start" in task_data
        assert "finish" in task_data

    def test_viewer_can_read(
        self,
        viewer_client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        viewer_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            Baseline.objects.create(project=project, name="B1")
        r = viewer_client.get(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 200


# ---------------------------------------------------------------------------
# API: delete
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineDelete:
    def test_owner_can_delete(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            create_r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            baseline_id = create_r.data["id"]
            r = client.delete(f"/api/v1/projects/{project.pk}/baselines/{baseline_id}/")
        assert r.status_code == 204
        assert not Baseline.objects.filter(pk=baseline_id, is_deleted=False).exists()

    def test_project_manager_cannot_delete(
        self,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        pm_user = User.objects.create_user(username="pm2", password="pw")
        ProjectMembership.objects.create(project=project, user=pm_user, role=Role.ADMIN)
        pm_client = APIClient()
        pm_client.force_authenticate(user=pm_user)
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            b = Baseline.objects.create(project=project, name="B1")
        r = pm_client.delete(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/")
        assert r.status_code == 403


# ---------------------------------------------------------------------------
# API: activate
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineActivate:
    def test_activate_sets_is_active(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            b = Baseline.objects.create(project=project, name="B1")
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/activate/")
        assert r.status_code == 200
        assert r.data["is_active"] is True

    def test_activate_deactivates_others(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            b1 = Baseline.objects.create(project=project, name="B1", is_active=True)
            b2 = Baseline.objects.create(project=project, name="B2")
            client.post(f"/api/v1/projects/{project.pk}/baselines/{b2.pk}/activate/")
        b1.refresh_from_db()
        b2.refresh_from_db()
        assert b1.is_active is False
        assert b2.is_active is True

    @pytest.mark.django_db(transaction=True)
    def test_activate_broadcasts_event(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        b = Baseline.objects.create(project=project, name="B1")
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast:
            client.post(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/activate/")
        event_types = [call.args[1] for call in mock_broadcast.call_args_list]
        assert "baseline_activated" in event_types

    def test_member_cannot_activate(
        self,
        member_client: APIClient,
        project: Project,
        member_membership: ProjectMembership,
    ) -> None:
        b = Baseline.objects.create(project=project, name="B1")
        r = member_client.post(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/activate/")
        assert r.status_code == 403


# ---------------------------------------------------------------------------
# API: is_active is read-only — activation is owned solely by the activate
# endpoint, never a direct serializer write (#1349). The detail route exposes
# only retrieve + destroy (no update), so the create path is the only write
# vector for is_active.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineIsActiveReadOnly:
    def test_create_with_is_active_is_ignored(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        """POST {is_active: true} cannot create a pre-activated baseline."""
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(
                f"/api/v1/projects/{project.pk}/baselines/",
                {"name": "Sneaky", "is_active": True},
                format="json",
            )
        assert r.status_code == 201
        assert r.data["is_active"] is False
        assert Baseline.objects.get(pk=r.data["id"]).is_active is False

    def test_create_second_active_does_not_500(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """The read-only field blocks the bypass that previously raised a 500.

        With one active baseline, a create that tried to set is_active=true used
        to hit the partial-unique constraint → unhandled IntegrityError → 500.
        Now the field is dropped: 201, the new baseline stays inactive, and the
        existing active baseline is untouched.
        """
        active = Baseline.objects.create(project=project, name="Active", is_active=True)
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(
                f"/api/v1/projects/{project.pk}/baselines/",
                {"name": "Second", "is_active": True},
                format="json",
            )
        assert r.status_code == 201
        assert r.data["is_active"] is False
        active.refresh_from_db()
        assert active.is_active is True
        assert Baseline.objects.filter(project=project, is_active=True).count() == 1

    def test_activate_endpoint_still_works(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """The dedicated endpoint remains the one path that activates a baseline."""
        b = Baseline.objects.create(project=project, name="B1", is_active=False)
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/activate/")
        assert r.status_code == 200
        assert r.data["is_active"] is True

    def test_double_activate_does_not_500(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """Re-activating the already-active baseline is idempotent, not a 500."""
        b = Baseline.objects.create(project=project, name="B1", is_active=True)
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/{b.pk}/activate/")
        assert r.status_code == 200
        assert r.data["is_active"] is True

    def test_patch_cannot_flip_is_active(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """PATCH exists now (rename, #1906) but is_active is not a writable field.

        The rename serializer exposes ``name`` only, so a body carrying is_active
        is dropped: the baseline stays inactive (the #1349 bypass stays closed).
        """
        b = Baseline.objects.create(project=project, name="B1", is_active=False)
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.patch(
                f"/api/v1/projects/{project.pk}/baselines/{b.pk}/",
                {"name": "B1", "is_active": True},
                format="json",
            )
        assert r.status_code == 200
        assert r.data["is_active"] is False
        b.refresh_from_db()
        assert b.is_active is False

    def test_put_is_still_405(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """Only PATCH is wired; a full PUT replace is not a verb of this route."""
        b = Baseline.objects.create(project=project, name="B1")
        r = client.put(
            f"/api/v1/projects/{project.pk}/baselines/{b.pk}/",
            {"name": "X"},
            format="json",
        )
        assert r.status_code == 405


@pytest.mark.django_db
class TestBaselineRename:
    def _url(self, project: Project, b: Baseline) -> str:
        return f"/api/v1/projects/{project.pk}/baselines/{b.pk}/"

    def test_owner_renames_and_broadcasts(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
        django_capture_on_commit_callbacks: Any,
    ) -> None:
        b = Baseline.objects.create(project=project, name="Baseline 1")
        with (
            patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
            django_capture_on_commit_callbacks(execute=True),
        ):
            r = client.patch(self._url(project, b), {"name": "  Phase 1 commit  "}, format="json")
        assert r.status_code == 200
        assert r.data["name"] == "Phase 1 commit"
        assert r.data["id"] == str(b.pk)
        assert "task_count" in r.data
        b.refresh_from_db()
        assert b.name == "Phase 1 commit"
        events = [c.args[1] for c in mock_broadcast.call_args_list]
        assert events == ["baseline_updated"]

    def test_rename_leaves_snapshot_and_activation_untouched(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            created = client.post(
                f"/api/v1/projects/{project.pk}/baselines/", {"name": "B"}, format="json"
            )
        b = Baseline.objects.get(pk=created.data["id"])
        rows_before = list(b.tasks.values_list("pk", flat=True))
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.patch(
                self._url(project, b),
                {"name": "Renamed", "is_active": True, "created_by": 999, "project": "x"},
                format="json",
            )
        assert r.status_code == 200
        b.refresh_from_db()
        assert b.name == "Renamed"
        assert b.is_active is False
        assert b.project_id == project.pk
        assert list(b.tasks.values_list("pk", flat=True)) == rows_before

    @pytest.mark.parametrize("body", [{}, {"name": ""}, {"name": "   "}, {"name": "x" * 256}])
    def test_invalid_name_is_400(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        body: dict[str, str],
    ) -> None:
        b = Baseline.objects.create(project=project, name="Keep")
        r = client.patch(self._url(project, b), body, format="json")
        assert r.status_code == 400
        b.refresh_from_db()
        assert b.name == "Keep"

    def test_duplicate_name_is_400_but_own_name_is_fine(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        a = Baseline.objects.create(project=project, name="A")
        b = Baseline.objects.create(project=project, name="B")
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            dup = client.patch(self._url(project, b), {"name": "A"}, format="json")
            same = client.patch(self._url(project, a), {"name": "A"}, format="json")
        assert dup.status_code == 400
        assert "name" in dup.data
        assert same.status_code == 200

    def test_viewer_and_member_refused(
        self,
        viewer_client: APIClient,
        member_client: APIClient,
        project: Project,
        viewer_membership: ProjectMembership,
        member_membership: ProjectMembership,
    ) -> None:
        b = Baseline.objects.create(project=project, name="B1")
        for c in (viewer_client, member_client):
            r = c.patch(self._url(project, b), {"name": "Nope"}, format="json")
            assert r.status_code == 403
        b.refresh_from_db()
        assert b.name == "B1"

    def test_scheduler_refused_admin_allowed(self, project: Project) -> None:
        b = Baseline.objects.create(project=project, name="B1")
        for role, expected in ((Role.SCHEDULER, 403), (Role.ADMIN, 200)):
            u = User.objects.create_user(username=f"u-{role}", password="pw")
            ProjectMembership.objects.create(user=u, project=project, role=role)
            c = APIClient()
            c.force_authenticate(user=u)
            with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
                r = c.patch(self._url(project, b), {"name": f"By {role}"}, format="json")
            assert r.status_code == expected

    def test_cross_project_id_is_404(
        self,
        client: APIClient,
        project: Project,
        calendar: Calendar,
        owner_membership: ProjectMembership,
    ) -> None:
        other = Project.objects.create(name="Other", start_date=date(2026, 3, 2), calendar=calendar)
        foreign = Baseline.objects.create(project=other, name="Foreign")
        r = client.patch(self._url(project, foreign), {"name": "Hijack"}, format="json")
        assert r.status_code == 404
        foreign.refresh_from_db()
        assert foreign.name == "Foreign"


# ---------------------------------------------------------------------------
# API: task list with baseline overlay
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestTaskListBaselineOverlay:
    def test_active_baseline_annotates_tasks(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            create_r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            baseline_id = create_r.data["id"]
            client.post(f"/api/v1/projects/{project.pk}/baselines/{baseline_id}/activate/")
        r = client.get(f"/api/v1/tasks/?project={project.pk}")
        assert r.status_code == 200
        tasks = r.data.get("results", r.data)
        assert any(t["baseline_start"] is not None for t in tasks)

    def test_detail_route_resolves_active_baseline_only_with_project_param(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            create_r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            baseline_id = create_r.data["id"]
            client.post(f"/api/v1/projects/{project.pk}/baselines/{baseline_id}/activate/")
        task_id = tasks_with_cpm[0].pk
        with_project = client.get(f"/api/v1/tasks/{task_id}/?project={project.pk}")
        assert with_project.status_code == 200
        assert with_project.data["baseline_start"] is not None
        assert with_project.data["baseline_finish"] is not None
        without_project = client.get(f"/api/v1/tasks/{task_id}/")
        assert without_project.status_code == 200
        assert without_project.data["baseline_start"] is None
        assert without_project.data["baseline_finish"] is None

    def test_explicit_baseline_param_overrides_active(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r1 = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            b1_id = r1.data["id"]
            # Change task dates so a second baseline captures different values
            for t in tasks_with_cpm:
                t.early_start = date(2026, 5, 1)
                t.early_finish = date(2026, 5, 10)
                t.save(update_fields=["early_start", "early_finish"])
            r2 = client.post(f"/api/v1/projects/{project.pk}/baselines/")
            b2_id = r2.data["id"]
            # Activate b2
            client.post(f"/api/v1/projects/{project.pk}/baselines/{b2_id}/activate/")
        # Explicit ?baseline=b1 should return b1 dates (April), not b2 dates (May)
        r = client.get(f"/api/v1/tasks/?project={project.pk}&baseline={b1_id}")
        tasks = r.data.get("results", r.data)
        starts = [t["baseline_start"] for t in tasks if t["baseline_start"]]
        assert all(s.startswith("2026-04") for s in starts)

    def test_no_baseline_returns_null_overlay(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
        tasks_with_cpm: list[Task],
    ) -> None:
        r = client.get(f"/api/v1/tasks/?project={project.pk}")
        assert r.status_code == 200
        tasks = r.data.get("results", r.data)
        assert all(t["baseline_start"] is None for t in tasks)

    def test_readiness_flips_to_baselined_only_after_activation(
        self,
        client: APIClient,
        project: Project,
        user: object,
        owner_membership: ProjectMembership,
    ) -> None:
        """Board-card readiness flips estimated→baselined only under the ACTIVE
        baseline (#2215).

        Capture saves ``is_active=False``, so a captured-but-inactive baseline
        must leave readiness at ``estimated`` — this is the bug the auto-activate
        client fix targets. Activating the baseline is what applies the overlay
        (``baseline_start`` annotation) and flips the card to ``baselined``.
        """
        task = Task.objects.create(
            project=project,
            name="Design Login",
            duration=5,
            assignee=user,
            status=TaskStatus.IN_PROGRESS,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6),
        )

        def readiness_for(task_id: str) -> str:
            resp = client.get(f"/api/v1/tasks/?project={project.pk}")
            assert resp.status_code == 200
            rows = resp.data.get("results", resp.data)
            return next(t for t in rows if t["id"] == str(task_id))["readiness"]

        # Capture a baseline — it lands INACTIVE, so the card must stay estimated.
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            create_r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert create_r.status_code == 201
        assert create_r.data["is_active"] is False
        assert readiness_for(task.pk) == "estimated"

        # Activate it — now the overlay applies and the card reads baselined.
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            activate_r = client.post(
                f"/api/v1/projects/{project.pk}/baselines/{create_r.data['id']}/activate/"
            )
        assert activate_r.status_code == 200
        assert readiness_for(task.pk) == "baselined"


# ---------------------------------------------------------------------------
# #2678 / ADR-0752 — baseline capture and the task drift comparison read the
# task's SPAN (scheduled_start), not early_start. Since ADR-0132, early_start
# on an in-progress task is the *remaining-work* window and narrows toward
# early_finish as percent_complete rises. Reading it here would make
# start_delta_days grow purely from progress being reported — the same class
# of bug #2623 fixed for resource utilization.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBaselineCaptureUsesSpanNotRemainingWindow:
    def test_capture_snapshots_span_not_remaining_window(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """A task captured while in progress must snapshot scheduled_start (the
        real span start), not early_start's already-narrowed remaining window.
        """
        task = Task.objects.create(
            project=project,
            name="InProgress",
            duration=5,
            early_start=date(2026, 4, 4),  # remaining window: narrowed by progress
            early_finish=date(2026, 4, 6),
            scheduled_start=date(2026, 4, 1),  # real span start == actual_start
            actual_start=date(2026, 4, 1),
            percent_complete=60,
            status=TaskStatus.IN_PROGRESS,
        )
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        bt = BaselineTask.objects.get(baseline_id=r.data["id"], task_id=task.pk)
        assert bt.start == date(2026, 4, 1)
        assert bt.start != task.early_start

    def test_capture_falls_back_to_early_start_when_scheduled_start_missing(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """A task with no scheduled_start (e.g. not yet recalculated since the
        ADR-0752 migration) still snapshots correctly, falling back to
        early_start rather than capturing a null start."""
        task = Task.objects.create(
            project=project,
            name="NotYetRecalculated",
            duration=5,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6),
            scheduled_start=None,
            percent_complete=0,
            status=TaskStatus.NOT_STARTED,
        )
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        bt = BaselineTask.objects.get(baseline_id=r.data["id"], task_id=task.pk)
        assert bt.start == date(2026, 4, 1)


@pytest.mark.django_db
class TestTaskBaselineDriftUsesSpanNotRemainingWindow:
    def _capture_baseline(self, client: APIClient, project: Project, task: Task) -> str:
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            r = client.post(f"/api/v1/projects/{project.pk}/baselines/")
        assert r.status_code == 201
        baseline_id = r.data["id"]
        with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
            client.post(f"/api/v1/projects/{project.pk}/baselines/{baseline_id}/activate/")
        return baseline_id

    def test_progress_alone_does_not_manufacture_drift(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """Baseline captured at 0% (scheduled_start == early_start == planned
        start). Progressing the task narrows early_start toward early_finish,
        but scheduled_start (the span) is unchanged, so start_delta_days must
        stay 0 — reporting progress alone must not manufacture apparent slip.
        """
        task = Task.objects.create(
            project=project,
            name="Steady",
            duration=5,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6),
            scheduled_start=date(2026, 4, 1),
            percent_complete=0,
            status=TaskStatus.NOT_STARTED,
        )
        self._capture_baseline(client, project, task)

        # Progress the task: early_start narrows (remaining-work window), but
        # the real span start (scheduled_start/actual_start) does not move.
        task.status = TaskStatus.IN_PROGRESS
        task.percent_complete = 60
        task.actual_start = date(2026, 4, 1)
        task.early_start = date(2026, 4, 4)  # narrowed remaining window
        task.save(
            update_fields=[
                "status",
                "percent_complete",
                "actual_start",
                "early_start",
            ]
        )

        r = client.get(f"/api/v1/projects/{project.pk}/tasks/{task.pk}/baseline/")
        assert r.status_code == 200
        assert r.data["current_start"] == "2026-04-01"
        assert r.data["start_delta_days"] == 0

    def test_real_slip_still_detected_regardless_of_progress(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """A task that actually started late (scheduled_start after the
        baseline's planned start) must still report the real slip, whatever
        percent_complete happens to be."""
        task = Task.objects.create(
            project=project,
            name="Late",
            duration=5,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6),
            scheduled_start=date(2026, 4, 1),
            percent_complete=0,
            status=TaskStatus.NOT_STARTED,
        )
        self._capture_baseline(client, project, task)

        # Started 3 days late, now 60% complete; early_start narrows toward
        # early_finish as part of the remaining-work window, but the real
        # slip is scheduled_start (4/4) vs the baseline's planned start (4/1).
        task.status = TaskStatus.IN_PROGRESS
        task.percent_complete = 60
        task.scheduled_start = date(2026, 4, 4)
        task.actual_start = date(2026, 4, 4)
        task.early_start = date(2026, 4, 6)  # narrowed remaining window
        task.save(
            update_fields=[
                "status",
                "percent_complete",
                "scheduled_start",
                "actual_start",
                "early_start",
            ]
        )

        r = client.get(f"/api/v1/projects/{project.pk}/tasks/{task.pk}/baseline/")
        assert r.status_code == 200
        assert r.data["current_start"] == "2026-04-04"
        assert r.data["start_delta_days"] == 3

    def test_drift_falls_back_to_early_start_when_scheduled_start_missing(
        self,
        client: APIClient,
        project: Project,
        owner_membership: ProjectMembership,
    ) -> None:
        """A task with no scheduled_start (not yet recalculated since the
        ADR-0752 migration) still compares correctly, falling back to
        early_start."""
        task = Task.objects.create(
            project=project,
            name="NotYetRecalculated",
            duration=5,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 6),
            scheduled_start=date(2026, 4, 1),
            percent_complete=0,
            status=TaskStatus.NOT_STARTED,
        )
        self._capture_baseline(client, project, task)

        task.scheduled_start = None
        task.save(update_fields=["scheduled_start"])

        r = client.get(f"/api/v1/projects/{project.pk}/tasks/{task.pk}/baseline/")
        assert r.status_code == 200
        assert r.data["current_start"] == "2026-04-01"
        assert r.data["start_delta_days"] == 0
