"""API tests for the projects app CRUD endpoints."""

from __future__ import annotations

import itertools
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
    format_short_id_display,
)
from trueppm_api.apps.projects.serializers import ExternalTaskCardSerializer


@pytest.fixture
def user(db: object) -> object:
    User = get_user_model()
    return User.objects.create_user(username="testuser", password="pw")


@pytest.fixture
def client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Alpha", start_date=date(2026, 3, 2), calendar=calendar)


@pytest.fixture
def membership(user: object, project: Project) -> ProjectMembership:
    """Grant the test user Owner access to the test project.

    Required for endpoints protected by ProjectScopedViewSet — without a
    ProjectMembership row the queryset is filtered to empty and the test user
    receives 404 on project-scoped resources.
    """
    return ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)


@pytest.fixture
def calendar_writer(user: object, grant_workspace_admin: Any) -> object:
    """Promote the test user to the workspace ADMIN shared-calendar writes need (#3600).

    ``membership`` (project Owner) used to be enough, because the gate was the
    ``IsOrgAdmin`` derivation. It is not a gate test — the tests that request this are
    about recompute fan-out; the gate itself is pinned in ``test_calendar_write_gate.py``.
    """
    return grant_workspace_admin(user)


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="Design", duration=5)


@pytest.mark.django_db
class TestCalendarAPI:
    @pytest.fixture(autouse=True)
    def _calendar_write_gate(self, user: object, grant_workspace_admin: Any) -> None:
        """Shared-calendar writes need a stored ``WorkspaceRole.ADMIN`` (#3600).

        Before that they rode ``IsOrgAdmin`` — ADMIN+ on any one project — which the
        ``membership`` fixture below happened to satisfy. Autouse rather than
        per-test so the class keeps testing calendar CRUD rather than the gate; the
        gate itself is pinned in ``test_calendar_write_gate.py``.
        """
        grant_workspace_admin(user)

    def test_list(self, client: APIClient, calendar: Calendar) -> None:
        r = client.get("/api/v1/calendars/")
        assert r.status_code == 200
        assert len(r.data["results"]) >= 1

    def test_create(self, client: APIClient, membership: ProjectMembership) -> None:
        # Requires IsWorkspaceAdminStrict — granted by the autouse fixture above.
        r = client.post("/api/v1/calendars/", {"name": "Custom", "working_days": 31})
        assert r.status_code == 201
        assert r.data["name"] == "Custom"

    def test_retrieve(self, client: APIClient, calendar: Calendar) -> None:
        r = client.get(f"/api/v1/calendars/{calendar.pk}/")
        assert r.status_code == 200
        assert r.data["name"] == "Standard"

    def test_update(
        self, client: APIClient, calendar: Calendar, membership: ProjectMembership
    ) -> None:
        # Requires IsWorkspaceAdminStrict — granted by the autouse fixture above.
        r = client.patch(f"/api/v1/calendars/{calendar.pk}/", {"hours_per_day": 9.0})
        assert r.status_code == 200
        assert r.data["hours_per_day"] == 9.0

    def test_delete(self, client: APIClient, membership: ProjectMembership) -> None:
        # Requires IsWorkspaceAdminStrict — granted by the autouse fixture above.
        # Use a fresh calendar not referenced by any project to avoid PROTECT errors.
        standalone = Calendar.objects.create(name="ToDelete")
        r = client.delete(f"/api/v1/calendars/{standalone.pk}/")
        assert r.status_code == 204

    # --- timezone (#3398) — the last timezone write path without a validator ----

    def test_create_rejects_a_non_iana_timezone(
        self, client: APIClient, membership: ProjectMembership
    ) -> None:
        """The field validator must actually be reached from the endpoint.

        A unit test on ``CalendarSerializer.validate_timezone`` proves the function
        rejects; it does not prove the write path runs it.
        """
        r = client.post(
            "/api/v1/calendars/",
            {"name": "Bad zone", "working_days": 31, "timezone": "Pacific Time"},
            format="json",
        )
        assert r.status_code == 400, r.content
        assert "timezone" in r.data
        assert not Calendar.objects.filter(name="Bad zone").exists()

    def test_patch_rejects_a_non_iana_timezone(
        self, client: APIClient, calendar: Calendar, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/calendars/{calendar.pk}/",
            {"timezone": "Mars/Olympus"},
            format="json",
        )
        assert r.status_code == 400, r.content
        assert "timezone" in r.data
        calendar.refresh_from_db()
        assert calendar.timezone == "UTC"

    @pytest.mark.parametrize("empty", ["", "   ", None])
    def test_patch_rejects_an_empty_timezone(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        empty: str | None,
    ) -> None:
        """Blank/null is not an inherit sentinel on a calendar (unlike ``Project``).

        The model default is ``"UTC"`` and every reader substitutes UTC for a blank,
        so storing ``""`` would echo back a value that means nothing. Both the
        DRF field (``allow_blank``/``allow_null`` off) and the validator refuse it;
        this pins the endpoint outcome regardless of which layer fires first.
        """
        r = client.patch(
            f"/api/v1/calendars/{calendar.pk}/",
            {"timezone": empty},
            format="json",
        )
        assert r.status_code == 400, r.content
        assert "timezone" in r.data
        calendar.refresh_from_db()
        assert calendar.timezone == "UTC"

    def test_patch_accepts_an_iana_timezone(
        self, client: APIClient, calendar: Calendar, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/calendars/{calendar.pk}/",
            {"timezone": "  Europe/Berlin  "},
            format="json",
        )
        assert r.status_code == 200, r.content
        assert r.data["timezone"] == "Europe/Berlin"
        calendar.refresh_from_db()
        assert calendar.timezone == "Europe/Berlin"


@pytest.mark.django_db
class TestProjectAPI:
    def test_list(self, client: APIClient, project: Project, membership: ProjectMembership) -> None:
        r = client.get("/api/v1/projects/")
        assert r.status_code == 200
        assert any(p["name"] == "Alpha" for p in r.data["results"])

    def test_create(self, client: APIClient, calendar: Calendar) -> None:
        r = client.post(
            "/api/v1/projects/",
            {"name": "Beta", "start_date": "2026-04-01", "calendar": str(calendar.pk)},
        )
        assert r.status_code == 201
        assert r.data["name"] == "Beta"

    def test_retrieve(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.get(f"/api/v1/projects/{project.pk}/")
        assert r.status_code == 200
        assert r.data["name"] == "Alpha"

    def test_search(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.get("/api/v1/projects/?search=Alpha")
        assert r.status_code == 200
        assert len(r.data["results"]) >= 1

    def test_server_version_read_only(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.patch(f"/api/v1/projects/{project.pk}/", {"server_version": 999})
        assert r.status_code == 200
        # server_version must not be overwritten by the client
        assert r.data["server_version"] != 999


@pytest.mark.django_db
class TestProjectGeneralFields:
    """PATCH coverage for the extended General-page fields (#520).

    Validates the six fields exposed on the General settings page —
    ``code``, ``health``, ``visibility``, ``timezone``, ``default_view``,
    and the existing ``calendar`` FK. Each field has its own happy-path and
    invalid-input case so a regression in validation surfaces as a single
    failing assertion.
    """

    def test_get_returns_all_extended_fields_with_defaults(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.get(f"/api/v1/projects/{project.pk}/")
        assert r.status_code == 200
        # Defaults: code empty, AUTO health, PRIVATE visibility (ADR-1434), SCHEDULE.
        assert r.data["code"] == ""
        assert r.data["health"] == "AUTO"
        assert r.data["visibility"] == "PRIVATE"
        assert r.data["timezone"] == ""
        assert r.data["default_view"] == "SCHEDULE"

    def test_patch_persists_every_extended_field(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {
                "code": "ATLAS1",
                "health": "AT_RISK",
                "visibility": "PRIVATE",
                "timezone": "Europe/London",
                "default_view": "BOARD",
            },
            format="json",
        )
        assert r.status_code == 200, r.content
        project.refresh_from_db()
        assert project.code == "ATLAS1"
        assert project.health == "AT_RISK"
        assert project.visibility == "PRIVATE"
        assert project.timezone == "Europe/London"
        assert project.default_view == "BOARD"

    def test_patch_rejects_a_non_iana_timezone(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        """The field validator must actually be reached from the endpoint (#3377).

        A unit test on ``ProjectSerializer.validate_timezone`` proves the function
        rejects; it does not prove the write path runs it. Since #3377 this field is
        tier 1 of the quiet-hours chain, and the resolver cannot raise inside a
        dispatch path — so a value that saves must be a value that works.
        """
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"timezone": "Pacific Time"},
            format="json",
        )
        assert r.status_code == 400, r.content
        assert "timezone" in r.data
        project.refresh_from_db()
        assert project.timezone == ""

    @pytest.mark.parametrize(
        ("code", "stored"),
        [
            ("AT", "AT"),
            ("ATLAS", "ATLAS"),
            ("ENG2026", "ENG2026"),
            ("AB1CD2EF3X", "AB1CD2EF3X"),
            # Case-insensitive; stored uppercased (ADR-1237 §2).
            ("atlas", "ATLAS"),
        ],
    )
    def test_patch_code_accepts_valid_formats(
        self,
        client: APIClient,
        project: Project,
        membership: ProjectMembership,
        code: str,
        stored: str,
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"code": code},
            format="json",
        )
        assert r.status_code == 200, r.content
        project.refresh_from_db()
        assert project.code == stored

    def test_patch_blank_code_heals_a_keyless_project(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        """A blank ``code`` on a project that has none derives one (ADR-1237 §4)."""
        assert project.code == ""
        r = client.patch(f"/api/v1/projects/{project.pk}/", {"code": ""}, format="json")
        assert r.status_code == 200, r.content
        project.refresh_from_db()
        assert project.code != ""

    @pytest.mark.parametrize(
        "code",
        [
            "ATLAS-2026-Q1",  # 13 chars — overlong
            "ABCDEFGHIJK",  # 11 chars — new keys are 2-10
            "ENG-2026",  # hyphens are grandfathered only, never new
            "A",  # one character
            "0",  # digit-led
            "-ATLAS",  # leading hyphen
            "ATLAS-",  # trailing hyphen
            "ATLAS!",  # disallowed punctuation
            "ATLAS 2",  # whitespace
            "-",  # hyphen-only
        ],
    )
    def test_patch_code_rejects_invalid_format(
        self, client: APIClient, project: Project, membership: ProjectMembership, code: str
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"code": code},
            format="json",
        )
        assert r.status_code == 400
        assert "code" in r.data

    def test_patch_health_rejects_invalid_choice(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"health": "PURPLE"},
            format="json",
        )
        assert r.status_code == 400
        assert "health" in r.data

    def test_patch_visibility_rejects_invalid_choice(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"visibility": "EVERYWHERE"},
            format="json",
        )
        assert r.status_code == 400
        assert "visibility" in r.data

    def test_patch_default_view_rejects_invalid_choice(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"default_view": "PORTFOLIO"},
            format="json",
        )
        assert r.status_code == 400
        assert "default_view" in r.data

    def test_patch_clears_calendar_to_null(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        assert project.calendar_id is not None
        r = client.patch(
            f"/api/v1/projects/{project.pk}/",
            {"calendar": None},
            format="json",
        )
        assert r.status_code == 200, r.content
        project.refresh_from_db()
        assert project.calendar_id is None


@pytest.mark.django_db
class TestTaskAPI:
    def test_list_by_project(
        self,
        client: APIClient,
        task: Task,
        project: Project,
        membership: ProjectMembership,
    ) -> None:
        r = client.get(f"/api/v1/tasks/?project={project.pk}")
        assert r.status_code == 200
        assert any(t["name"] == "Design" for t in r.data["results"])

    def test_create(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        r = client.post(
            "/api/v1/tasks/",
            {"project": str(project.pk), "name": "Build", "duration": 3},
        )
        assert r.status_code == 201
        assert r.data["duration"] == 3

    def test_cpm_fields_read_only(
        self, client: APIClient, task: Task, membership: ProjectMembership
    ) -> None:
        r = client.patch(f"/api/v1/tasks/{task.pk}/", {"early_start": "2026-01-01"})
        assert r.status_code == 200
        # CPM fields are read-only; early_start should stay None
        assert r.data["early_start"] is None

    def test_filter_is_critical(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        Task.objects.create(project=project, name="Critical T", duration=1, is_critical=True)
        r = client.get(f"/api/v1/tasks/?project={project.pk}&is_critical=true")
        assert r.status_code == 200
        assert all(t["is_critical"] is True for t in r.data["results"])

    def test_filter_is_phase_true_returns_only_phase_rows(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        """``?is_phase=true`` — a row with >=1 direct structural (non-subtask) child (#4250)."""
        Task.objects.create(project=project, name="Phase", wbs_path="1", duration=5)
        Task.objects.create(project=project, name="Phase child", wbs_path="1.1", duration=5)
        Task.objects.create(project=project, name="Leaf", wbs_path="2", duration=5)

        r = client.get(f"/api/v1/tasks/?project={project.pk}&is_phase=true")

        assert r.status_code == 200
        names = {t["name"] for t in r.data["results"]}
        assert names == {"Phase"}

    def test_filter_is_phase_false_excludes_phase_rows(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        Task.objects.create(project=project, name="Phase", wbs_path="1", duration=5)
        Task.objects.create(project=project, name="Phase child", wbs_path="1.1", duration=5)
        Task.objects.create(project=project, name="Leaf", wbs_path="2", duration=5)

        r = client.get(f"/api/v1/tasks/?project={project.pk}&is_phase=false")

        assert r.status_code == 200
        names = {t["name"] for t in r.data["results"]}
        assert names == {"Phase child", "Leaf"}
        # Pins the count field too — it comes from a separate queryset
        # (_task_count_base_queryset) than `results`, so a change that moves the
        # is_phase filter after the count is built would silently reinflate it
        # without this assertion catching it.
        assert r.data["count"] == 2

    def test_filter_is_phase_leaf_with_only_subtask_children_is_not_a_phase(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        """A row whose only children are drawer subtasks is not a phase (ADR-0293)."""
        Task.objects.create(project=project, name="Leaf with subtask", wbs_path="1", duration=5)
        Task.objects.create(
            project=project, name="Sub", wbs_path="1.1", duration=1, is_subtask=True
        )

        r = client.get(f"/api/v1/tasks/?project={project.pk}&is_phase=true")

        assert r.status_code == 200
        assert r.data["results"] == []


@pytest.mark.django_db
class TestDependencyAPI:
    def test_create_fs(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        t2 = Task.objects.create(project=project, name="Build", duration=3)
        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(t2.pk), "dep_type": "FS"},
        )
        assert r.status_code == 201
        assert r.data["dep_type"] == "FS"

    def test_filter_by_project(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        t2 = Task.objects.create(project=project, name="B", duration=2)
        Dependency.objects.create(predecessor=task, successor=t2)
        r = client.get(f"/api/v1/dependencies/?project={project.pk}")
        assert r.status_code == 200
        assert len(r.data["results"]) >= 1

    def test_cross_project_dependency_rejected(
        self,
        client: APIClient,
        user: object,
        project: Project,
        calendar: Calendar,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        # User is a member of both projects so both membership checks pass.
        # The same-project check then fires and returns 400.
        other_project = Project.objects.create(
            name="Other", start_date=date(2026, 4, 1), calendar=calendar
        )
        ProjectMembership.objects.create(project=other_project, user=user, role=Role.OWNER)
        other_task = Task.objects.create(project=other_project, name="X", duration=1)
        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(other_task.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400

    # ------------------------------------------------------------------
    # Cycle detection at create / update — see ADR-0055 and issue #356.
    # ------------------------------------------------------------------

    def test_create_rejects_self_loop(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(task.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        # #3800: `code`/`offending` are the stable contract; `detail`/`cycle`
        # stay on the wire as deprecated legacy aliases for one minor.
        assert r.data["code"] == "cyclic_dependency"
        assert r.data["detail"] == "cyclic_dependency"
        assert isinstance(r.data["cycle"], list)
        assert len(r.data["cycle"]) >= 2
        # Every node carries the rich shape the frontend renders.
        for node in r.data["cycle"]:
            assert set(node.keys()) == {"id", "name", "hex_id"}
        assert all(node["id"] == str(task.pk) for node in r.data["cycle"])
        assert r.data["offending"] == [node["id"] for node in r.data["cycle"]]
        assert all(node_id == str(task.pk) for node_id in r.data["offending"])

    def test_create_rejects_2_cycle(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        t2 = Task.objects.create(project=project, name="Build", duration=3)
        Dependency.objects.create(predecessor=task, successor=t2)

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(t2.pk), "successor": str(task.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        assert r.data["code"] == "cyclic_dependency"
        assert r.data["detail"] == "cyclic_dependency"
        cycle_ids = {node["id"] for node in r.data["cycle"]}
        assert cycle_ids == {str(task.pk), str(t2.pk)}
        # Cycle path closes on its first node so the client can render
        # "A → B → A" unambiguously.
        assert r.data["cycle"][0]["id"] == r.data["cycle"][-1]["id"]
        # `offending` is the plain-id mirror of `cycle`, same order.
        assert r.data["offending"] == [node["id"] for node in r.data["cycle"]]
        assert r.data["offending"][0] == r.data["offending"][-1]

    def test_create_rejects_3_cycle(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        b = Task.objects.create(project=project, name="Build", duration=2)
        c = Task.objects.create(project=project, name="Verify", duration=1)
        Dependency.objects.create(predecessor=task, successor=b)
        Dependency.objects.create(predecessor=b, successor=c)

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(c.pk), "successor": str(task.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        assert r.data["code"] == "cyclic_dependency"
        cycle_ids = {node["id"] for node in r.data["cycle"]}
        assert cycle_ids == {str(task.pk), str(b.pk), str(c.pk)}
        assert set(r.data["offending"]) == cycle_ids

    def test_create_rejects_summary_logical_cycle(
        self,
        client: APIClient,
        project: Project,
        membership: ProjectMembership,
    ) -> None:
        # Summary "Eng" with a child leaf "Validate". A dep Validate → Eng is
        # an edge-level acyclic graph but a logical cycle on the leaf graph
        # because Eng waits for its leaves (Validate is one).
        eng = Task.objects.create(project=project, name="Eng", duration=0, wbs_path="1")
        validate = Task.objects.create(project=project, name="Validate", duration=2, wbs_path="1.1")

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(validate.pk), "successor": str(eng.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        assert r.data["code"] == "cyclic_dependency"
        assert r.data["detail"] == "cyclic_dependency"

    def test_create_succeeds_on_diamond(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        # A → B → D and A → C → D: classic diamond, acyclic.
        b = Task.objects.create(project=project, name="B", duration=1)
        c = Task.objects.create(project=project, name="C", duration=1)
        d = Task.objects.create(project=project, name="D", duration=1)
        Dependency.objects.create(predecessor=task, successor=b)
        Dependency.objects.create(predecessor=b, successor=d)
        Dependency.objects.create(predecessor=task, successor=c)

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(c.pk), "successor": str(d.pk), "dep_type": "FS"},
        )
        assert r.status_code == 201

    def test_update_rejects_when_change_would_cycle(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        b = Task.objects.create(project=project, name="B", duration=1)
        c = Task.objects.create(project=project, name="C", duration=1)
        Dependency.objects.create(predecessor=task, successor=b)
        Dependency.objects.create(predecessor=b, successor=c)
        # Existing edge that we are mutating to point in a way that closes
        # a cycle: pre-existing C → (new task) becomes C → A.
        d = Task.objects.create(project=project, name="D", duration=1)
        edge = Dependency.objects.create(predecessor=c, successor=d)

        r = client.patch(
            f"/api/v1/dependencies/{edge.pk}/",
            {"successor": str(task.pk)},
        )
        assert r.status_code == 400
        assert r.data["code"] == "cyclic_dependency"
        assert r.data["detail"] == "cyclic_dependency"
        # PATCH emits the same shape as POST — same helper, same bug class.
        assert r.data["offending"] == [node["id"] for node in r.data["cycle"]]

    def test_create_does_not_persist_when_cycle_detected(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        t2 = Task.objects.create(project=project, name="Build", duration=3)
        Dependency.objects.create(predecessor=task, successor=t2)
        existing_count = Dependency.objects.filter(is_deleted=False).count()

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(t2.pk), "successor": str(task.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        # Validation runs before save; row count must be unchanged.
        assert Dependency.objects.filter(is_deleted=False).count() == existing_count

    def test_create_with_foreign_predecessor_returns_403_not_cycle_leak(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
        calendar: Calendar,
    ) -> None:
        """RBAC guard: a Scheduler in project A cannot trigger cycle detection
        on project B (where they have no membership) and learn task names /
        short_ids via the structured 400 response. Validate-time membership
        check must short-circuit with 403 before any cycle query runs.
        """
        other_project = Project.objects.create(
            name="Other Project",
            start_date=date(2026, 4, 1),
            calendar=calendar,
        )
        foreign_a = Task.objects.create(project=other_project, name="Secret A", duration=1)
        foreign_b = Task.objects.create(project=other_project, name="Secret B", duration=1)
        # Plant a 2-cycle that WOULD fire cycle detection if it ran.
        Dependency.objects.create(predecessor=foreign_a, successor=foreign_b)

        r = client.post(
            "/api/v1/dependencies/",
            {
                "predecessor": str(foreign_b.pk),
                "successor": str(foreign_a.pk),
                "dep_type": "FS",
            },
        )
        assert r.status_code == 403
        # Crucially: the response must NOT include `cycle` or task names.
        assert "cycle" not in r.data
        body = str(r.data).lower()
        assert "secret a" not in body
        assert "secret b" not in body

    def test_create_surfaces_dense_graph_rejection_as_400(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """A summary→summary edge dense enough to trip the scheduler's
        MAX_EXPANDED_EDGES cap must surface as a clean 400, not a 500 (#357).

        The real cap (100k expanded edges) needs thousands of leaves to fire,
        which is too slow for a unit test, so we patch ``find_cycle`` to raise
        the engine's ``InvalidScheduleInput`` directly. The contract under test
        is the serializer's try/except → ValidationError translation, not the
        engine's counting logic (covered in the scheduler package's tests).
        """
        from trueppm_scheduler import InvalidScheduleInput

        t2 = Task.objects.create(project=project, name="Build", duration=3)

        def _raise(*_args: object, **_kwargs: object) -> None:
            raise InvalidScheduleInput(
                "Dependency graph is too dense to validate; simplify the structure."
            )

        monkeypatch.setattr("trueppm_api.apps.projects.serializers.find_cycle", _raise)

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(t2.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400
        # Pathological-structure guard, not the cycle path: it's a plain
        # ValidationError, so there is no structured `cycle` payload.
        assert "cycle" not in r.data
        body = str(r.data).lower()
        assert "too dense" in body or "simplify" in body

    def test_update_to_same_endpoints_does_not_self_reject(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        # Editing a row to its own current values must not be flagged as a
        # cycle: the existing row is excluded from the proposed graph so the
        # only edge added back is the unchanged one.
        t2 = Task.objects.create(project=project, name="Build", duration=3)
        edge = Dependency.objects.create(predecessor=task, successor=t2)

        r = client.patch(
            f"/api/v1/dependencies/{edge.pk}/",
            {"lag": 1},
        )
        assert r.status_code == 200
        assert r.data["lag"] == 1

    # ------------------------------------------------------------------
    # Soft-deleted FK guard — #358
    # ------------------------------------------------------------------

    def test_create_with_soft_deleted_predecessor_returns_400(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        """DependencySerializer rejects a predecessor that has been soft-deleted."""
        t2 = Task.objects.create(project=project, name="Live", duration=2)
        task.is_deleted = True
        task.save(update_fields=["is_deleted"])

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(t2.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400

    def test_create_with_soft_deleted_successor_returns_400(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        """DependencySerializer rejects a successor that has been soft-deleted."""
        t2 = Task.objects.create(project=project, name="Live", duration=2)
        t2.is_deleted = True
        t2.save(update_fields=["is_deleted"])

        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(task.pk), "successor": str(t2.pk), "dep_type": "FS"},
        )
        assert r.status_code == 400

    def test_patch_to_soft_deleted_task_returns_400(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
    ) -> None:
        """PATCHing a dep to point at a soft-deleted task returns 400."""
        t2 = Task.objects.create(project=project, name="Live", duration=2)
        t3 = Task.objects.create(project=project, name="Deleted", duration=1)
        edge = Dependency.objects.create(predecessor=task, successor=t2)
        t3.is_deleted = True
        t3.save(update_fields=["is_deleted"])

        r = client.patch(
            f"/api/v1/dependencies/{edge.pk}/",
            {"successor": str(t3.pk)},
        )
        assert r.status_code == 400

    # ------------------------------------------------------------------
    # Membership check order — #359
    # ------------------------------------------------------------------

    def test_non_member_gets_403_regardless_of_project_pairing(
        self,
        client: APIClient,
        project: Project,
        task: Task,
        membership: ProjectMembership,
        calendar: Calendar,
    ) -> None:
        """Non-member submitting any foreign task UUID gets 403, not 400.

        Both same-project and cross-project foreign pairs must return 403 so
        callers cannot infer shared project membership from the error code.
        """
        other = Project.objects.create(name="Other", start_date=date(2026, 4, 1), calendar=calendar)
        foreign_a = Task.objects.create(project=other, name="FA", duration=1)
        foreign_b = Task.objects.create(project=other, name="FB", duration=1)

        # Both tasks in the same foreign project → must still return 403.
        r = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(foreign_a.pk), "successor": str(foreign_b.pk), "dep_type": "FS"},
        )
        assert r.status_code == 403

        # Cross-project pair: one foreign, one from member project → must return 403.
        r2 = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(foreign_a.pk), "successor": str(task.pk), "dep_type": "FS"},
        )
        assert r2.status_code == 403


@pytest.mark.django_db
class TestDependencyTypeCollision:
    """A write whose summary expansion the CPM pass would refuse is a 400 at the door.

    Two links of different types that expand onto one leaf pair make every later
    recalculation raise, so the API must not answer 201 for the second one.
    """

    @pytest.fixture
    def tree(self, project: Project, membership: ProjectMembership) -> dict[str, Task]:
        # S(A, B) -> C: A and B are leaves under summary S.
        s = Task.objects.create(project=project, name="Phase", duration=0, wbs_path="1")
        a = Task.objects.create(project=project, name="Design", duration=2, wbs_path="1.1")
        b = Task.objects.create(project=project, name="Build", duration=2, wbs_path="1.2")
        c = Task.objects.create(project=project, name="Ship", duration=1, wbs_path="2")
        return {"s": s, "a": a, "b": b, "c": c}

    @staticmethod
    def _post(client: APIClient, pred: Task, succ: Task, dep_type: str, lag: int = 0) -> Any:
        return client.post(
            "/api/v1/dependencies/",
            {
                "predecessor": str(pred.pk),
                "successor": str(succ.pk),
                "dep_type": dep_type,
                "lag": lag,
            },
        )

    def test_leaf_link_of_a_different_type_beside_a_summary_link_is_rejected(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")

        r = self._post(client, tree["a"], tree["c"], "FF")

        assert r.status_code == 400
        # Field-keyed, so the form can mark the type control; named, not id-shaped.
        message = " ".join(r.data["dep_type"])
        assert "different types" in message
        assert "Design" in message
        assert "Ship" in message
        assert str(tree["a"].pk) not in message
        assert Dependency.objects.filter(predecessor=tree["a"]).count() == 0

    def test_summary_link_of_a_different_type_beside_a_leaf_link_is_rejected(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        # Reverse creation order: the leaf link exists, the summary link arrives.
        Dependency.objects.create(predecessor=tree["a"], successor=tree["c"], dep_type="FF")

        r = self._post(client, tree["s"], tree["c"], "FS")

        assert r.status_code == 400
        assert "different types" in " ".join(r.data["dep_type"])

    def test_same_type_overlap_is_accepted_and_schedulable(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        from datetime import timedelta

        from trueppm_scheduler import Dependency as SchedDep
        from trueppm_scheduler import DependencyType, expand_summary_dependencies

        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")

        r = self._post(client, tree["a"], tree["c"], "FS", lag=3)

        assert r.status_code == 201
        # The engine merges same-type overlap (largest lag wins), so the state the
        # API accepted is one a recalculation can still expand.
        from trueppm_api.apps.scheduling.services import build_children_map

        db_tasks = list(Task.objects.filter(project=tree["a"].project))
        sched_deps = [
            SchedDep(
                predecessor_id=str(d.predecessor_id),
                successor_id=str(d.successor_id),
                dep_type=DependencyType(d.dep_type),
                lag=timedelta(days=d.lag),
            )
            for d in Dependency.objects.filter(is_deleted=False)
        ]
        expanded = expand_summary_dependencies([], sched_deps, build_children_map(db_tasks))
        a_to_c = [
            e
            for e in expanded.dependencies
            if (e.predecessor_id, e.successor_id) == (str(tree["a"].pk), str(tree["c"].pk))
        ]
        assert len(a_to_c) == 1 and a_to_c[0].lag.days == 3

    def test_leaf_only_pair_with_no_summary_overlap_is_accepted(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        # A and B are under a summary but the links do not meet on one leaf pair.
        Dependency.objects.create(predecessor=tree["a"], successor=tree["c"], dep_type="FS")

        assert self._post(client, tree["b"], tree["c"], "FF").status_code == 201

    def test_flat_project_never_collides(
        self, client: APIClient, project: Project, membership: ProjectMembership
    ) -> None:
        x = Task.objects.create(project=project, name="X", duration=1)
        y = Task.objects.create(project=project, name="Y", duration=1)
        z = Task.objects.create(project=project, name="Z", duration=1)
        Dependency.objects.create(predecessor=x, successor=z, dep_type="FS")

        assert self._post(client, y, z, "FF").status_code == 201

    def test_patch_into_a_collision_is_rejected(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")
        edge = Dependency.objects.create(
            predecessor=tree["a"], successor=tree["c"], dep_type="FS", lag=2
        )

        r = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"dep_type": "FF"})

        assert r.status_code == 400
        assert "different types" in " ".join(r.data["dep_type"])
        edge.refresh_from_db()
        assert edge.dep_type == "FS"

    def test_patch_repointing_into_a_collision_is_rejected(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")
        other = Task.objects.create(project=tree["a"].project, name="Other", duration=1)
        edge = Dependency.objects.create(predecessor=other, successor=tree["c"], dep_type="FF")

        r = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"predecessor": str(tree["a"].pk)})

        assert r.status_code == 400
        assert "dep_type" in r.data

    def test_noop_and_lag_only_patch_do_not_collide_with_themselves(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        summary_edge = Dependency.objects.create(
            predecessor=tree["s"], successor=tree["c"], dep_type="FS"
        )
        leaf_edge = Dependency.objects.create(
            predecessor=tree["a"], successor=tree["c"], dep_type="FS"
        )

        for edge in (summary_edge, leaf_edge):
            same = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"dep_type": "FS"})
            assert same.status_code == 200, same.data
            lag = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"lag": 4})
            assert lag.status_code == 200, lag.data

    def test_a_project_already_in_collision_does_not_block_unrelated_edges(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        # Pre-existing bad state (e.g. from before this check): the recalculation is
        # already failing, and refusing every later write would block the repair.
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")
        Dependency.objects.create(predecessor=tree["a"], successor=tree["c"], dep_type="FF")
        d = Task.objects.create(project=tree["a"].project, name="D", duration=1, wbs_path="3")
        e = Task.objects.create(project=tree["a"].project, name="E", duration=1, wbs_path="4")

        assert self._post(client, d, e, "FS").status_code == 201

    def test_start_link_from_a_summary_is_refused_by_the_engines_own_rule(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        # Not this check's rule: the engine's expansion refuses an SS from a summary
        # (ADR-0370), so it surfaces here too. Pinned so a change is deliberate.
        r = self._post(client, tree["s"], tree["c"], "SS")

        assert r.status_code == 400
        assert "dep_type" in r.data

    @pytest.mark.parametrize("dep_type", ["SS", "SF"])
    def test_start_link_from_a_summary_is_refused_with_the_leaf_guidance(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        r = self._post(client, tree["s"], tree["c"], dep_type)

        assert r.status_code == 400
        assert "link to a specific leaf task instead" in " ".join(r.data["dep_type"])
        assert not Dependency.objects.filter(predecessor=tree["s"]).exists()

    @pytest.mark.parametrize("dep_type", ["FS", "FF"])
    def test_finish_link_from_a_summary_is_accepted(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        assert self._post(client, tree["s"], tree["c"], dep_type).status_code == 201

    @pytest.mark.parametrize("dep_type", ["FS", "FF", "SS", "SF"])
    def test_every_link_type_from_a_leaf_is_accepted(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        assert self._post(client, tree["a"], tree["c"], dep_type).status_code == 201

    @pytest.mark.parametrize("dep_type", ["SS", "SF"])
    def test_patch_retyping_a_summary_edge_to_a_start_link_is_rejected(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        edge = Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="FS")

        r = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"dep_type": dep_type})

        assert r.status_code == 400
        assert "link to a specific leaf task instead" in " ".join(r.data["dep_type"])
        edge.refresh_from_db()
        assert edge.dep_type == "FS"

    def test_patch_repointing_a_start_link_onto_a_summary_is_rejected(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        edge = Dependency.objects.create(predecessor=tree["a"], successor=tree["c"], dep_type="SS")

        r = client.patch(f"/api/v1/dependencies/{edge.pk}/", {"predecessor": str(tree["s"].pk)})

        assert r.status_code == 400
        edge.refresh_from_db()
        assert edge.predecessor_id == tree["a"].pk

    @pytest.mark.parametrize("dep_type", ["SS", "SF"])
    def test_a_new_start_link_from_a_summary_is_refused_on_an_already_broken_project(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="SS")
        other = Task.objects.create(project=tree["a"].project, name="Other", duration=1)

        r = self._post(client, tree["s"], other, dep_type)

        assert r.status_code == 400
        assert "link to a specific leaf task instead" in " ".join(r.data["dep_type"])

    def test_retyping_a_good_edge_into_a_start_link_is_refused_on_a_broken_project(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="SS")
        other = Task.objects.create(project=tree["a"].project, name="Other", duration=1)
        good = Dependency.objects.create(predecessor=tree["s"], successor=other, dep_type="FS")

        r = client.patch(f"/api/v1/dependencies/{good.pk}/", {"dep_type": "SS"})

        assert r.status_code == 400
        good.refresh_from_db()
        assert good.dep_type == "FS"

    @pytest.mark.parametrize("dep_type", ["FS", "FF"])
    def test_retyping_the_bad_edge_to_a_finish_link_repairs_the_project(
        self, client: APIClient, tree: dict[str, Task], dep_type: str
    ) -> None:
        bad = Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="SS")

        r = client.patch(f"/api/v1/dependencies/{bad.pk}/", {"dep_type": dep_type})

        assert r.status_code == 200, r.data

    def test_deleting_the_bad_edge_repairs_the_project(
        self, client: APIClient, tree: dict[str, Task]
    ) -> None:
        bad = Dependency.objects.create(predecessor=tree["s"], successor=tree["c"], dep_type="SS")

        assert client.delete(f"/api/v1/dependencies/{bad.pk}/").status_code == 204

    def test_query_count_does_not_grow_with_the_number_of_dependencies(
        self,
        client: APIClient,
        tree: dict[str, Task],
    ) -> None:
        project = tree["a"].project
        extra = [
            Task.objects.create(project=project, name=f"T{i}", duration=1, wbs_path=str(10 + i))
            for i in range(12)
        ]

        def _count(pred: Task, succ: Task) -> int:
            from django.db import connection
            from django.test.utils import CaptureQueriesContext

            with CaptureQueriesContext(connection) as ctx:
                assert self._post(client, pred, succ, "FS").status_code == 201
            return len(ctx)

        # The first write inserts the project's pending recompute request; every later
        # write coalesces onto that row (a rejected insert, then a read of the existing
        # one), which costs a few queries more. Warm up so both measured writes take the
        # coalescing path and the comparison isolates growth with the dependency count.
        _count(extra[0], extra[1])
        baseline = _count(extra[2], extra[3])
        for i in range(4, 10):
            Dependency.objects.create(predecessor=extra[i], successor=extra[i + 1], dep_type="FS")
        assert _count(extra[10], extra[11]) == baseline

    def _cross_project_collision_setup(
        self, user: object, calendar: Calendar, *, readable_summary_project: bool
    ) -> tuple[Task, Task, Task]:
        """Program with P1 (summary S containing leaf A) and P2 (task C); S -FS-> C exists.

        The caller always holds Scheduler on P2. On P1 they hold Scheduler only when
        ``readable_summary_project``; otherwise just a program role, which lets them
        reference A but does not make P1's other tasks readable.
        """
        program = Program.objects.create(name="Launch")
        p1 = Project.objects.create(
            name="P1", start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        p2 = Project.objects.create(
            name="P2", start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        ProjectMembership.objects.create(project=p2, user=user, role=Role.SCHEDULER)
        if readable_summary_project:
            ProjectMembership.objects.create(project=p1, user=user, role=Role.SCHEDULER)
        else:
            ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
        summary = Task.objects.create(
            project=p1, name="Secret Phase Title", duration=0, wbs_path="1"
        )
        leaf = Task.objects.create(project=p1, name="Design", duration=2, wbs_path="1.1")
        target = Task.objects.create(project=p2, name="Ship", duration=1, wbs_path="1")
        Dependency.objects.create(predecessor=summary, successor=target, dep_type="FS")
        return summary, leaf, target

    def test_cross_project_collision_is_rejected_over_the_program_graph(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        _summary, leaf, target = self._cross_project_collision_setup(
            user, calendar, readable_summary_project=True
        )

        r = self._post(client, leaf, target, "FF")

        assert r.status_code == 400, r.data
        message = " ".join(r.data["dep_type"])
        assert "different types" in message
        # Readable in P1, so the summary is named rather than redacted.
        assert "Secret Phase Title" in message
        assert Dependency.objects.filter(predecessor=leaf).count() == 0

    def test_collision_message_redacts_tasks_in_projects_the_caller_cannot_read(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        summary, leaf, target = self._cross_project_collision_setup(
            user, calendar, readable_summary_project=False
        )

        r = self._post(client, leaf, target, "FF")

        assert r.status_code == 400, r.data
        message = " ".join(r.data["dep_type"])
        assert "another task" in message
        assert "Secret Phase Title" not in message
        for task in (summary, leaf, target):
            assert str(task.pk) not in message
        # The two tasks being linked are always named; they are the caller's own input.
        assert "Design" in message
        assert "Ship" in message


@pytest.mark.django_db
class TestCrossProjectDependency:
    """ADR-0120 D1/D2/D5 — same-program cross-project dependency edges.

    D1: cross-project edges are valid when the two projects share a program;
    cross-PROGRAM (and program-less) edges stay 400. D2: consent gate —
    auto-accepted when the creator can schedule the successor, else pending +
    inert until a downstream Scheduler accepts. D5: a minimal card names the
    counterpart task across a project boundary.
    """

    def _program_pair(
        self,
        calendar: Calendar,
        user: object,
        *,
        pred_role: int | None,
        succ_role: int | None,
        same_program: bool = True,
    ) -> tuple[Task, Task, Program]:
        """Two projects (each with one task) in one program (unless
        ``same_program=False``), with ``user`` granted the given role on each."""
        program = Program.objects.create(name="GA Launch")
        succ_program = program if same_program else Program.objects.create(name="Other Program")
        p_pred = Project.objects.create(
            name="Security", start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        p_succ = Project.objects.create(
            name="Marketing", start_date=date(2026, 3, 2), calendar=calendar, program=succ_program
        )
        if pred_role is not None:
            ProjectMembership.objects.create(project=p_pred, user=user, role=pred_role)
        if succ_role is not None:
            ProjectMembership.objects.create(project=p_succ, user=user, role=succ_role)
        pred_task = Task.objects.create(project=p_pred, name="Sign-off", duration=3)
        succ_task = Task.objects.create(project=p_succ, name="Go-live", duration=2)
        return pred_task, succ_task, program

    @staticmethod
    def _scheduler_client_on(project: Project, *, username: str) -> APIClient:
        user = get_user_model().objects.create_user(username=username, password="pw")
        ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
        c = APIClient()
        c.force_authenticate(user=user)
        return c

    def _post_edge(self, client: APIClient, pred: Task, succ: Task) -> object:
        return client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(pred.pk), "successor": str(succ.pk), "dep_type": "FS"},
        )

    # -- D1: validity -------------------------------------------------------

    def test_same_program_edge_auto_accepted_when_scheduler_both(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 201, r.data
        assert r.data["pending_acceptance"] is False
        assert r.data["accepted_by"] is not None
        assert r.data["accepted_at"] is not None
        dep = Dependency.objects.get(pk=r.data["id"])
        assert dep.predecessor_id == pred.pk and dep.successor_id == succ.pk
        assert dep.accepted_by == user

    def test_cross_program_edge_rejected_400(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.OWNER, succ_role=Role.OWNER, same_program=False
        )
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 400
        assert "same program" in str(r.data).lower()

    # -- D2: consent --------------------------------------------------------

    def test_pending_when_scheduler_on_predecessor_only(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 201, r.data
        assert r.data["pending_acceptance"] is True
        assert r.data["accepted_by"] is None

    def test_program_viewer_without_schedule_authority_403(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # Read access via program membership, but no Scheduler+ anywhere → 403.
        pred, succ, program = self._program_pair(calendar, user, pred_role=None, succ_role=None)
        ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 403

    def test_accept_by_successor_scheduler(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        dep_id = self._post_edge(client, pred, succ).data["id"]
        downstream = self._scheduler_client_on(succ.project, username="downstream")
        r = downstream.post(f"/api/v1/dependencies/{dep_id}/accept/")
        assert r.status_code == 200, r.data
        assert r.data["pending_acceptance"] is False
        assert r.data["accepted_by"] is not None
        assert Dependency.objects.get(pk=dep_id).pending_acceptance is False

    def test_accept_forbidden_without_successor_authority(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        dep_id = self._post_edge(client, pred, succ).data["id"]
        # Creator holds Scheduler on the predecessor, only Member on the
        # successor → cannot self-accept their own pending edge.
        r = client.post(f"/api/v1/dependencies/{dep_id}/accept/")
        assert r.status_code == 403
        assert Dependency.objects.get(pk=dep_id).pending_acceptance is True

    def test_accept_non_pending_returns_400(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        r = self._post_edge(client, pred, succ)
        assert r.data["pending_acceptance"] is False
        r2 = client.post(f"/api/v1/dependencies/{r.data['id']}/accept/")
        assert r2.status_code == 400

    def test_reject_soft_deletes_edge(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        dep_id = self._post_edge(client, pred, succ).data["id"]
        downstream = self._scheduler_client_on(succ.project, username="downstream2")
        r = downstream.post(f"/api/v1/dependencies/{dep_id}/reject/")
        assert r.status_code == 200, r.data
        assert Dependency.objects.get(pk=dep_id).is_deleted is True

    # -- D1: program-scoped cycle detection ---------------------------------

    def test_cross_project_cycle_detected(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        assert self._post_edge(client, pred, succ).status_code == 201
        # The reverse cross edge would close a program-spanning cycle.
        r = self._post_edge(client, succ, pred)
        assert r.status_code == 400
        assert r.data["code"] == "cyclic_dependency"
        assert r.data["detail"] == "cyclic_dependency"

    def _three_project_cycle(
        self,
        client: APIClient,
        user: object,
        calendar: Calendar,
        *,
        member_of_third: bool,
        two_hop: bool = False,
    ) -> tuple[Any, Task, Task, list[Task]]:
        """A1 → C1 → B1 accepted, then the caller proposes B1 → A1 (#4588).

        With ``two_hop`` the path through C is A1 → C1 → C2 → B1, so C2 has no
        edge to any task in A or B. The caller is Admin on A and B; C sits in the
        same program and the caller is a member of it only when
        ``member_of_third``. The edges through C are created by a separate
        Scheduler on all three projects. Returns the response, A1, B1 and the
        C tasks on the path in order.
        """
        program = Program.objects.create(name="GA Launch")
        projects = [
            Project.objects.create(
                name=name, start_date=date(2026, 3, 2), calendar=calendar, program=program
            )
            for name in ("Alpha", "Bravo", "Charlie")
        ]
        p_a, p_b, p_c = projects
        ProjectMembership.objects.create(project=p_a, user=user, role=Role.ADMIN)
        ProjectMembership.objects.create(project=p_b, user=user, role=Role.ADMIN)
        if member_of_third:
            ProjectMembership.objects.create(project=p_c, user=user, role=Role.VIEWER)
        a1 = Task.objects.create(project=p_a, name="Alpha task", duration=2)
        b1 = Task.objects.create(project=p_b, name="Bravo task", duration=2)
        c_tasks = [Task.objects.create(project=p_c, name="Charlie secret title", duration=2)]
        if two_hop:
            c_tasks.append(Task.objects.create(project=p_c, name="Charlie inner title", duration=2))
        other = get_user_model().objects.create_user(username="tri-scheduler", password="pw")
        for p in projects:
            ProjectMembership.objects.create(project=p, user=other, role=Role.SCHEDULER)
        other_client = APIClient()
        other_client.force_authenticate(user=other)
        path = [a1, *c_tasks, b1]
        for pred, succ in itertools.pairwise(path):
            assert self._post_edge(other_client, pred, succ).status_code == 201
        r = self._post_edge(client, b1, a1)
        assert r.status_code == 400, r.data
        assert r.data["code"] == "cyclic_dependency"
        return r, a1, b1, c_tasks

    def _assert_only_endpoints_labeled(
        self, r: Any, a1: Task, b1: Task, hidden: list[Task]
    ) -> None:
        cycle = r.data["cycle"]
        names = [node["name"] for node in cycle]
        ids = [node["id"] for node in cycle]
        for t in hidden:
            assert t.name not in names
            assert str(t.pk) not in ids
            assert str(t.pk) not in r.data["offending"]
        # short_ids are per-project sequences (C1's can equal A1's), so prove the
        # hex_id is withheld by checking every labeled node is an endpoint and
        # every other node is an all-blank placeholder.
        labeled = [node for node in cycle if node["id"]]
        assert {node["id"] for node in labeled} == {str(a1.pk), str(b1.pk)}
        # The engine's cycle is closed (first id repeated at the end) and starts at
        # the smallest task id, which is arbitrary here — so a hidden node can be
        # the one that repeats. Count distinct nodes (len - 1), not blank entries.
        assert len(cycle) == len(hidden) + 3
        blanks = [node for node in cycle if not node["id"]]
        assert blanks == [{"id": "", "name": "", "hex_id": ""}] * (len(cycle) - len(labeled))
        assert cycle[0] == cycle[-1]
        assert len(r.data["offending"]) == len(cycle)

    def test_cycle_error_redacts_nodes_in_projects_caller_cannot_read(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4588: C1 is blanked for a caller with no role on project C.

        Premise, stated honestly: C1 is *adjacent* to A1 and B1, so the edges
        A1 → C1 and C1 → B1 already show it on the dependency counterpart card to
        anyone who can read A or B. The refusal is deliberately stricter than that
        card (see ``_cycle_readable_project_ids``); the two-hop test below is the
        one where the blanked node is unreadable by every other route.
        """
        r, a1, b1, c_tasks = self._three_project_cycle(
            client, user, calendar, member_of_third=False
        )
        self._assert_only_endpoints_labeled(r, a1, b1, c_tasks)

    def test_cycle_error_redacts_two_hop_node_with_no_edge_to_caller_projects(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4588: A1 → C1 → C2 → B1 — C2 has no edge to A or B, so nothing else
        the caller can read discloses it; the refusal must not either."""
        r, a1, b1, c_tasks = self._three_project_cycle(
            client, user, calendar, member_of_third=False, two_hop=True
        )
        assert len(c_tasks) == 2
        self._assert_only_endpoints_labeled(r, a1, b1, c_tasks)

    def test_cycle_error_names_nodes_in_projects_caller_can_read(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4588 over-redaction guard: a member of the third project sees it named."""
        r, _a1, _b1, c_tasks = self._three_project_cycle(
            client, user, calendar, member_of_third=True
        )
        c1 = c_tasks[0]
        cycle = r.data["cycle"]
        assert {"id": str(c1.pk), "name": "Charlie secret title", "hex_id": c1.short_id} in cycle
        assert all(node["name"] for node in cycle)

    def test_cycle_readable_set_has_trashed_project_floor(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4577 floor: a membership on a trashed project confers no read here either.

        The program cycle scope already drops trashed projects, so no API request
        can put one on the path; assert the floor at the readable-set helper.
        """
        from trueppm_api.apps.projects.serializers import _cycle_readable_project_ids

        program = Program.objects.create(name="GA Launch")
        p_c = Project.objects.create(
            name="Charlie", start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        ProjectMembership.objects.create(project=p_c, user=user, role=Role.ADMIN)

        class _Req:
            auth = None

        req = _Req()
        req.user = user  # type: ignore[attr-defined]
        assert _cycle_readable_project_ids(req, {p_c.pk}) == {p_c.pk}
        p_c.is_deleted = True
        p_c.save(update_fields=["is_deleted"])
        assert _cycle_readable_project_ids(req, {p_c.pk}) == set()

    def test_cycle_readable_set_honors_agent_opt_out(
        self, user: object, calendar: Calendar, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """ADR-0678: a project withheld from an agent token is not readable here,
        even with a live membership. No agent token reaches this write path today
        (see the helper's docstring), so this pins the defense-in-depth branch."""
        from trueppm_api.apps.projects import mcp_settings
        from trueppm_api.apps.projects.serializers import _cycle_readable_project_ids

        program = Program.objects.create(name="GA Launch")
        p_open, p_closed = (
            Project.objects.create(
                name=name, start_date=date(2026, 3, 2), calendar=calendar, program=program
            )
            for name in ("Open", "Closed")
        )
        for p in (p_open, p_closed):
            ProjectMembership.objects.create(project=p, user=user, role=Role.ADMIN)

        class _Req:
            auth = None

        req = _Req()
        req.user = user  # type: ignore[attr-defined]
        both = {p_open.pk, p_closed.pk}
        # Human caller: the opt-out helper answers None and filters nothing.
        assert _cycle_readable_project_ids(req, both) == both
        monkeypatch.setattr(
            mcp_settings,
            "mcp_visible_project_ids",
            lambda _request: Project.objects.exclude(pk=p_closed.pk).values_list("pk", flat=True),
        )
        assert _cycle_readable_project_ids(req, both) == {p_open.pk}

    def test_cycle_error_redacts_interior_nodes_of_endpoint_project_reached_by_program_role(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4588 round 2: the endpoint *project* is not a whitelist.

        The caller is Scheduler on A and a program Viewer with no role on B, so the
        D5 consent gate lets them link to B1 — but GET /tasks/?project=B shows them
        nothing. Existing edges B1 → B2 → B3 → A1; the caller proposes A1 → B1.
        Only the two linked tasks may be named; B2 and B3 must arrive blank.
        """
        program = Program.objects.create(name="GA Launch")
        p_a, p_b = (
            Project.objects.create(
                name=name, start_date=date(2026, 3, 2), calendar=calendar, program=program
            )
            for name in ("Alpha", "Bravo")
        )
        ProjectMembership.objects.create(project=p_a, user=user, role=Role.SCHEDULER)
        ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
        a1 = Task.objects.create(project=p_a, name="Alpha task", duration=2)
        b_tasks = [
            Task.objects.create(project=p_b, name=f"B interior secret {i}", duration=2)
            for i in (1, 2, 3)
        ]
        b1, b2, b3 = b_tasks
        other = get_user_model().objects.create_user(username="ab-scheduler", password="pw")
        for p in (p_a, p_b):
            ProjectMembership.objects.create(project=p, user=other, role=Role.SCHEDULER)
        other_client = APIClient()
        other_client.force_authenticate(user=other)
        for pred, succ in itertools.pairwise([b1, b2, b3, a1]):
            assert self._post_edge(other_client, pred, succ).status_code == 201

        listed = client.get("/api/v1/tasks/", {"project": str(p_b.pk)})
        assert listed.status_code == 200
        assert listed.data["count"] == 0  # B's tasks are not readable to this caller

        r = self._post_edge(client, a1, b1)
        assert r.status_code == 400, r.data
        assert r.data["code"] == "cyclic_dependency"
        self._assert_only_endpoints_labeled(r, a1, b1, [b2, b3])
        # #4788: the closed path starts and ends at the proposed edge's predecessor,
        # whatever order the DB returned the edges in (it used to start at an
        # arbitrary node, so a hidden interior node could be blanked twice).
        assert r.data["cycle"][0]["id"] == r.data["cycle"][-1]["id"] == str(a1.pk)

    @pytest.mark.parametrize("reverse", [False, True])
    def test_cycle_path_is_anchored_at_proposed_edge_regardless_of_edge_order(
        self, client: APIClient, user: object, calendar: Calendar, reverse: bool
    ) -> None:
        """#4788: same-project ring A1 → A2 → A3, proposing A3 → A1 reports
        [A3, A1, A2, A3] however the existing edges were created."""
        project = Project.objects.create(
            name="Ring", start_date=date(2026, 3, 2), calendar=calendar
        )
        ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
        t = [Task.objects.create(project=project, name=f"R{i}", duration=1) for i in (1, 2, 3)]
        pairs = list(itertools.pairwise(t))
        for pred, succ in reversed(pairs) if reverse else pairs:
            assert self._post_edge(client, pred, succ).status_code == 201
        r = self._post_edge(client, t[2], t[0])
        assert r.status_code == 400, r.data
        assert [n["id"] for n in r.data["cycle"]] == [str(x.pk) for x in (t[2], t[0], t[1], t[2])]

    @pytest.mark.parametrize("reverse", [False, True])
    def test_cycle_choice_is_stable_when_several_cycles_pass_through_the_edge(
        self, client: APIClient, user: object, calendar: Calendar, reverse: bool
    ) -> None:
        """#4788: proposed P → Q closes two cycles (via R and via S); the reported
        one must not depend on edge creation / DB row order. Edges are sorted, so
        the middle node is the lower-id of R and S."""
        project = Project.objects.create(name="Two", start_date=date(2026, 3, 2), calendar=calendar)
        ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
        p, q, r_, s_ = (
            Task.objects.create(project=project, name=n, duration=1) for n in ("P", "Q", "R", "S")
        )
        edges = [(q, r_), (r_, p), (q, s_), (s_, p)]
        for pred, succ in reversed(edges) if reverse else edges:
            assert self._post_edge(client, pred, succ).status_code == 201
        r = self._post_edge(client, p, q)
        assert r.status_code == 400, r.data
        mid = min(r_, s_, key=lambda t: str(t.pk))
        assert [n["id"] for n in r.data["cycle"]] == [str(x.pk) for x in (p, q, mid, p)]

    def test_cycle_path_anchors_on_leaf_when_predecessor_is_a_summary(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4788: a summary predecessor is expanded to leaves and never appears in
        the path, so the path is anchored on its leaf descendant instead."""
        project = Project.objects.create(name="Sum", start_date=date(2026, 3, 2), calendar=calendar)
        ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
        phase = Task.objects.create(project=project, name="Phase", wbs_path="1", duration=1)
        leaf = Task.objects.create(project=project, name="Leaf", wbs_path="1.1", duration=1)
        other = Task.objects.create(project=project, name="Other", wbs_path="2", duration=1)
        assert self._post_edge(client, other, leaf).status_code == 201
        r = self._post_edge(client, phase, other)
        assert r.status_code == 400, r.data
        ids = [n["id"] for n in r.data["cycle"]]
        assert ids == [str(leaf.pk), str(other.pk), str(leaf.pk)]

    def test_cycle_path_avoids_redacted_anchor_when_predecessor_summary_is_unreadable(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        """#4788: summary predecessor in a project reached only by program role.

        Its leaf is the only predecessor-side node on the path and is redacted, so
        anchoring there would blank it twice; the path anchors on the successor
        endpoint instead, and nothing about the leaf is named.
        """
        program = Program.objects.create(name="GA Launch")
        p_x, p_y = (
            Project.objects.create(
                name=name, start_date=date(2026, 3, 2), calendar=calendar, program=program
            )
            for name in ("Xray", "Yankee")
        )
        ProjectMembership.objects.create(project=p_y, user=user, role=Role.SCHEDULER)
        ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
        phase = Task.objects.create(project=p_x, name="X phase", wbs_path="1", duration=1)
        leaf = Task.objects.create(project=p_x, name="X leaf secret", wbs_path="1.1", duration=1)
        o = Task.objects.create(project=p_y, name="Y task", duration=1)
        other = get_user_model().objects.create_user(username="xy-scheduler", password="pw")
        for p in (p_x, p_y):
            ProjectMembership.objects.create(project=p, user=other, role=Role.SCHEDULER)
        other_client = APIClient()
        other_client.force_authenticate(user=other)
        assert self._post_edge(other_client, o, leaf).status_code == 201

        r = self._post_edge(client, phase, o)
        assert r.status_code == 400, r.data
        cycle = r.data["cycle"]
        assert [n["id"] for n in cycle] == [str(o.pk), "", str(o.pk)]
        assert "X leaf secret" not in str(r.data) and str(leaf.pk) not in str(r.data)

    # -- D5: minimal visibility card ----------------------------------------

    def test_cross_project_edge_exposes_minimal_card(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        card = self._post_edge(client, pred, succ).data["predecessor_card"]
        assert card is not None
        assert set(card.keys()) >= {
            "id",
            "title",
            "hex_id",
            "project_id",
            "project_name",
            "is_milestone",
            "early_start",
            "early_finish",
            "is_critical",
        }
        # Only scheduling facts — never description/assignee/points/status.
        assert "description" not in card and "assignee" not in card
        assert card["title"] == "Sign-off"
        assert card["project_name"] == "Security"
        # #4079: the card says which edge of its (disclosed) day a milestone is on.
        assert card["milestone_at_day_end"] is False
        pred.milestone_at_day_end = True
        pred.save(update_fields=["milestone_at_day_end"])
        assert ExternalTaskCardSerializer(pred).data["milestone_at_day_end"] is True

    def test_same_project_edge_has_no_card(
        self,
        client: APIClient,
        user: object,
        project: Project,
        membership: ProjectMembership,
    ) -> None:
        t1 = Task.objects.create(project=project, name="T1", duration=2)
        t2 = Task.objects.create(project=project, name="T2", duration=2)
        r = self._post_edge(client, t1, t2)
        assert r.status_code == 201, r.data
        assert r.data["predecessor_card"] is None
        assert r.data["successor_card"] is None
        assert r.data["pending_acceptance"] is False

    def test_edge_names_both_ends_by_qualified_id(
        self,
        client: APIClient,
        user: object,
        project: Project,
        membership: ProjectMembership,
    ) -> None:
        # #3888: a dependency row cites both ends as PLAT-T-10, not only by UUID.
        Project.objects.filter(pk=project.pk).update(code="PLAT")
        t1 = Task.objects.create(project=project, name="T1", duration=2)
        t2 = Task.objects.create(project=project, name="T2", duration=2)
        r = self._post_edge(client, t1, t2)
        assert r.status_code == 201, r.data
        t1.refresh_from_db()
        t2.refresh_from_db()
        assert r.data["predecessor_qualified_id"] == "PLAT-" + format_short_id_display(
            t1.short_id, "T"
        )
        assert r.data["successor_qualified_id"] == "PLAT-" + format_short_id_display(
            t2.short_id, "T"
        )
        listed = client.get("/api/v1/dependencies/", {"project": str(project.pk)})
        row = next(d for d in listed.data["results"] if d["id"] == r.data["id"])
        assert row["predecessor_qualified_id"] == r.data["predecessor_qualified_id"]

    def test_cross_project_edge_qualifies_each_end_by_its_own_key(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # #3888: the successor end carries its own project's key, not the predecessor's.
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        Project.objects.filter(pk=pred.project_id).update(code="PLAT")
        Project.objects.filter(pk=succ.project_id).update(code="OPS")
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 201, r.data
        pred.refresh_from_db()
        succ.refresh_from_db()
        assert r.data["predecessor_qualified_id"] == "PLAT-" + format_short_id_display(
            pred.short_id, "T"
        )
        assert r.data["successor_qualified_id"] == "OPS-" + format_short_id_display(
            succ.short_id, "T"
        )
        assert r.data["successor_qualified_id"].startswith("OPS-T-")

    # -- D2: update-path consent (repoint cannot bypass the gate) ------------

    def test_repoint_into_cross_project_requires_consent(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # Scheduler on the predecessor project, only Member on the successor.
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        # Start with an accepted same-project edge in the predecessor's project.
        sibling = Task.objects.create(project=pred.project, name="Sibling", duration=1)
        create = self._post_edge(client, pred, sibling)
        assert create.status_code == 201, create.data
        assert create.data["pending_acceptance"] is False
        dep_id = create.data["id"]
        # Repointing the successor cross-project must re-earn consent — it lands
        # pending (inert), never live, even though the patcher is the predecessor
        # scheduler. This is the update-path consent-bypass guard.
        r = client.patch(f"/api/v1/dependencies/{dep_id}/", {"successor": str(succ.pk)})
        assert r.status_code == 200, r.data
        assert r.data["pending_acceptance"] is True
        assert Dependency.objects.get(pk=dep_id).pending_acceptance is True

    def test_create_on_archived_project_rejected(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        pred.project.is_archived = True
        pred.project.save(update_fields=["is_archived"])
        r = self._post_edge(client, pred, succ)
        assert r.status_code == 403

    # -- D2: incoming-pending review list (#1480) ---------------------------

    def test_pending_for_project_lists_incoming_inert_edges(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # A cross-project edge proposed against the successor's project lands
        # pending; the downstream team lists it via ?pending_for_project to
        # populate the schedule review banner (successor-scoped, inert-only).
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.MEMBER
        )
        dep_id = self._post_edge(client, pred, succ).data["id"]
        downstream = self._scheduler_client_on(succ.project, username="rev1")
        r = downstream.get(f"/api/v1/dependencies/?pending_for_project={succ.project_id}")
        assert r.status_code == 200, r.data
        rows = r.data["results"]
        assert [row["id"] for row in rows] == [dep_id]
        # The D5 card names the blocking upstream task across the boundary.
        assert rows[0]["predecessor_card"]["title"] == "Sign-off"

    def test_pending_acceptance_shows_the_proposer_their_own_outgoing_link(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # The proposer belongs to the upstream project only, so the incoming-only
        # ?pending_for_project read can never show them the link they created.
        pred, succ, program = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=None
        )
        # Program membership is what lets them name the downstream task at all.
        ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
        dep_id = self._post_edge(client, pred, succ).data["id"]
        live = Task.objects.create(project=pred.project, name="Sibling", duration=1)
        accepted_id = self._post_edge(client, pred, live).data["id"]
        url = f"/api/v1/dependencies/?involves_project={pred.project_id}"

        def ids(query: str) -> set[str]:
            return {row["id"] for row in client.get(url + query).data["results"]}

        assert ids("&pending_acceptance=true") == {dep_id}
        assert ids("&pending_acceptance=false") == {accepted_id}
        # Seeing it grants no say over it.
        assert client.post(f"/api/v1/dependencies/{dep_id}/accept/").status_code == 403

    def test_pending_for_project_excludes_accepted_edges(
        self, client: APIClient, user: object, calendar: Calendar
    ) -> None:
        # An auto-accepted edge (Scheduler on both) is live, not pending, so it
        # must never appear in the downstream review list.
        pred, succ, _ = self._program_pair(
            calendar, user, pred_role=Role.SCHEDULER, succ_role=Role.SCHEDULER
        )
        assert self._post_edge(client, pred, succ).data["pending_acceptance"] is False
        r = client.get(f"/api/v1/dependencies/?pending_for_project={succ.project_id}")
        assert r.status_code == 200, r.data
        assert r.data["results"] == []


def _exc_list_url(calendar: Calendar) -> str:
    return f"/api/v1/calendars/{calendar.pk}/exceptions/"


def _exc_detail_url(calendar: Calendar, exc: object) -> str:
    return f"/api/v1/calendars/{calendar.pk}/exceptions/{exc.pk}/"  # type: ignore[attr-defined]


@pytest.mark.django_db
class TestCalendarExceptionAPI:
    """Nested CRUD for /calendars/{id}/exceptions/ (#1079, ADR-0194).

    Reads are open to any authenticated user; writes require the workspace Admin role
    (#3600), mirroring CalendarViewSet. Tests that expect a write to succeed request
    ``calendar_writer``, which grants it; the ``requires_workspace_admin`` tests below
    deliberately do not, and a project role no longer substitutes for it.
    """

    def _make_exc(
        self, calendar: Calendar, start: date, end: date, description: str = ""
    ) -> object:
        from trueppm_api.apps.projects.models import CalendarException

        return CalendarException.objects.create(
            calendar=calendar, exc_start=start, exc_end=end, description=description
        )

    def test_list_empty(self, client: APIClient, calendar: Calendar) -> None:
        r = client.get(_exc_list_url(calendar))
        assert r.status_code == 200
        assert r.data["results"] == []

    def test_list_is_scoped_to_the_url_calendar(
        self, client: APIClient, calendar: Calendar
    ) -> None:
        other = Calendar.objects.create(name="Other")
        self._make_exc(calendar, date(2026, 12, 25), date(2026, 12, 25), "Mine")
        self._make_exc(other, date(2026, 1, 1), date(2026, 1, 1), "Theirs")
        r = client.get(_exc_list_url(calendar))
        assert r.status_code == 200
        descriptions = [e["description"] for e in r.data["results"]]
        assert descriptions == ["Mine"]

    def test_retrieve(self, client: APIClient, calendar: Calendar) -> None:
        exc = self._make_exc(calendar, date(2026, 7, 1), date(2026, 7, 3), "Shutdown")
        r = client.get(_exc_detail_url(calendar, exc))
        assert r.status_code == 200
        assert r.data["description"] == "Shutdown"
        assert r.data["exc_start"] == "2026-07-01"
        assert r.data["exc_end"] == "2026-07-03"

    def test_create_requires_workspace_admin(self, client: APIClient, calendar: Calendar) -> None:
        # Authenticated, but with no stored workspace ADMIN role → the gate denies
        # (#3600). A project role, including Owner, does not substitute for it.
        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-25", "exc_end": "2026-12-26", "description": "Xmas"},
        )
        assert r.status_code == 403

    def test_create_as_workspace_admin(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        from trueppm_api.apps.projects.models import CalendarException

        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-25", "exc_end": "2026-12-26", "description": "Xmas"},
        )
        assert r.status_code == 201, r.data
        assert r.data["description"] == "Xmas"
        assert CalendarException.objects.filter(calendar=calendar).count() == 1

    def test_create_binds_calendar_from_url_not_body(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        """A ``calendar`` in the body is ignored — the URL calendar always wins."""
        from trueppm_api.apps.projects.models import CalendarException

        other = Calendar.objects.create(name="Decoy")
        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-25", "exc_end": "2026-12-25", "calendar": str(other.pk)},
        )
        assert r.status_code == 201, r.data
        exc = CalendarException.objects.get(pk=r.data["id"])
        assert exc.calendar_id == calendar.pk

    def test_create_rejects_end_before_start(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-26", "exc_end": "2026-12-25"},
        )
        assert r.status_code == 400
        assert "exc_end" in r.data

    def test_create_allows_single_day_range(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-25", "exc_end": "2026-12-25"},
        )
        assert r.status_code == 201, r.data

    def test_create_on_missing_calendar_404(
        self, client: APIClient, membership: ProjectMembership, calendar_writer: object
    ) -> None:
        import uuid

        url = f"/api/v1/calendars/{uuid.uuid4()}/exceptions/"
        r = client.post(url, {"exc_start": "2026-12-25", "exc_end": "2026-12-26"})
        assert r.status_code == 404

    def test_update(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        exc = self._make_exc(calendar, date(2026, 7, 1), date(2026, 7, 3), "Old")
        r = client.patch(_exc_detail_url(calendar, exc), {"description": "New"})
        assert r.status_code == 200
        exc.refresh_from_db()
        assert exc.description == "New"

    def test_update_rejects_end_before_start(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        exc = self._make_exc(calendar, date(2026, 6, 1), date(2026, 6, 5))
        r = client.patch(_exc_detail_url(calendar, exc), {"exc_end": "2026-05-30"})
        assert r.status_code == 400
        assert "exc_end" in r.data

    def test_update_requires_workspace_admin(self, client: APIClient, calendar: Calendar) -> None:
        exc = self._make_exc(calendar, date(2026, 7, 1), date(2026, 7, 3), "Old")
        r = client.patch(_exc_detail_url(calendar, exc), {"description": "Hacked"})
        assert r.status_code == 403

    def test_delete(
        self,
        client: APIClient,
        calendar: Calendar,
        membership: ProjectMembership,
        calendar_writer: object,
    ) -> None:
        from trueppm_api.apps.projects.models import CalendarException

        exc = self._make_exc(calendar, date(2026, 7, 1), date(2026, 7, 3))
        r = client.delete(_exc_detail_url(calendar, exc))
        assert r.status_code == 204
        assert CalendarException.objects.filter(calendar=calendar).count() == 0

    def test_delete_requires_workspace_admin(self, client: APIClient, calendar: Calendar) -> None:
        exc = self._make_exc(calendar, date(2026, 7, 1), date(2026, 7, 3))
        r = client.delete(_exc_detail_url(calendar, exc))
        assert r.status_code == 403


@pytest.mark.django_db(transaction=True)
def test_calendar_exception_create_enqueues_recalc_and_bumps_calendar(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """Creating an exception bumps the calendar and recalcs dependent projects."""
    from unittest.mock import patch

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason

    ScheduleRequest.objects.all().delete()
    before = calendar.server_version
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        r = client.post(
            _exc_list_url(calendar),
            {"exc_start": "2026-12-25", "exc_end": "2026-12-26", "description": "Xmas"},
        )
    assert r.status_code == 201, r.data
    calendar.refresh_from_db()
    assert calendar.server_version > before
    sr = ScheduleRequest.objects.get(project=project)
    assert sr.reason == ScheduleRequestReason.CALENDAR_CHANGE


@pytest.mark.django_db(transaction=True)
def test_calendar_exception_delete_enqueues_recalc(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """Deleting an exception also bumps the calendar and recalcs dependent projects."""
    from unittest.mock import patch

    from trueppm_api.apps.projects.models import CalendarException
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason

    exc = CalendarException.objects.create(
        calendar=calendar, exc_start=date(2026, 12, 25), exc_end=date(2026, 12, 26)
    )
    ScheduleRequest.objects.all().delete()
    before = calendar.server_version
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        r = client.delete(_exc_detail_url(calendar, exc))
    assert r.status_code == 204
    calendar.refresh_from_db()
    assert calendar.server_version > before
    sr = ScheduleRequest.objects.get(project=project)
    assert sr.reason == ScheduleRequestReason.CALENDAR_CHANGE


@pytest.mark.django_db(transaction=True)
def test_calendar_exception_update_enqueues_recalc(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """Updating an existing exception (e.g. widening its date range) also recalcs
    dependent projects — a PATCH is as much a schedule-input change as create/delete
    (#1492)."""
    from unittest.mock import patch

    from trueppm_api.apps.projects.models import CalendarException
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason

    exc = CalendarException.objects.create(
        calendar=calendar, exc_start=date(2026, 7, 1), exc_end=date(2026, 7, 3)
    )
    ScheduleRequest.objects.all().delete()
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        r = client.patch(_exc_detail_url(calendar, exc), {"exc_end": "2026-07-05"})
    assert r.status_code == 200, r.data
    sr = ScheduleRequest.objects.get(project=project)
    assert sr.reason == ScheduleRequestReason.CALENDAR_CHANGE


@pytest.mark.django_db(transaction=True)
def test_calendar_update_enqueues_recalc_for_all_referencing_projects(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """Editing a shared calendar's working_days recalcs every project bound to it,
    not just one (#1492) — calendars are org-shared resources, so a single edit can
    fan out to N>1 projects."""
    from unittest.mock import patch

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason

    other_project = Project.objects.create(
        name="Beta", start_date=date(2026, 4, 1), calendar=calendar
    )
    ScheduleRequest.objects.all().delete()
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        # Mon-Fri (31) -> Sat-Sun only (96): a real working-day-mask change.
        r = client.patch(f"/api/v1/calendars/{calendar.pk}/", {"working_days": 96})
    assert r.status_code == 200, r.data
    reasons = {
        sr.project_id: sr.reason
        for sr in ScheduleRequest.objects.filter(project_id__in=[project.pk, other_project.pk])
    }
    assert reasons == {
        project.pk: ScheduleRequestReason.CALENDAR_CHANGE,
        other_project.pk: ScheduleRequestReason.CALENDAR_CHANGE,
    }


@pytest.mark.django_db(transaction=True)
def test_calendar_update_of_hours_per_day_enqueues_recalc(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """hours_per_day is a CPM input alongside working_days — changing it alone must
    also trigger a recalc (#1492)."""
    from unittest.mock import patch

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason

    ScheduleRequest.objects.all().delete()
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        r = client.patch(f"/api/v1/calendars/{calendar.pk}/", {"hours_per_day": 6.0})
    assert r.status_code == 200, r.data
    sr = ScheduleRequest.objects.get(project=project)
    assert sr.reason == ScheduleRequestReason.CALENDAR_CHANGE


@pytest.mark.django_db(transaction=True)
def test_calendar_update_of_unrelated_field_does_not_enqueue_recalc(
    client: APIClient,
    calendar: Calendar,
    project: Project,
    membership: ProjectMembership,
    calendar_writer: object,
) -> None:
    """Renaming a calendar (or any non-CPM field) must NOT enqueue a recalc — over-
    triggering would waste a recompute pass on every project bound to the calendar
    for a change that can never move a schedule date (#1492)."""
    from unittest.mock import patch

    from trueppm_api.apps.scheduling.models import ScheduleRequest

    ScheduleRequest.objects.all().delete()
    with patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule") as mock_task:
        mock_task.delay.return_value.id = "test-celery-task-id"
        r = client.patch(f"/api/v1/calendars/{calendar.pk}/", {"name": "Renamed"})
    assert r.status_code == 200, r.data
    assert not ScheduleRequest.objects.filter(project=project).exists()
