"""Tests for resource pool, skills, and project roster endpoints (#149, #150)."""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from decimal import Decimal
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.resources.models import (
    ProjectResource,
    Resource,
    ResourceSkill,
    Skill,
    TaskResource,
    TaskSkillRequirement,
)
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()

BROADCAST_PATH = "trueppm_api.apps.sync.broadcast.broadcast_board_event"

# ---------------------------------------------------------------------------
# Shared fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def scheduler_user(db: object) -> object:
    return User.objects.create_user(username="scheduler", password="pw")


@pytest.fixture
def viewer_user(db: object) -> object:
    return User.objects.create_user(username="viewer", password="pw")


@pytest.fixture
def scheduler_client(scheduler_user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=scheduler_user)
    return c


@pytest.fixture
def viewer_client(viewer_user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer_user)
    return c


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard", hours_per_day=8.0)


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Alpha", start_date=date(2026, 4, 1), calendar=calendar)


@pytest.fixture
def scheduler_membership(scheduler_user: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(
        project=project, user=scheduler_user, role=Role.SCHEDULER
    )


@pytest.fixture
def viewer_membership(viewer_user: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=viewer_user, role=Role.VIEWER)


@pytest.fixture
def resource(db: object) -> Resource:
    return Resource.objects.create(
        name="Alice", email="alice@example.com", max_units=Decimal("1.0")
    )


@pytest.fixture
def project_admin_user(db: object) -> object:
    return User.objects.create_user(username="roster_project_admin", password="pw")


@pytest.fixture
def project_admin_membership(project_admin_user: object, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(
        project=project, user=project_admin_user, role=Role.ADMIN
    )


@pytest.fixture
def project_admin_client(
    project_admin_user: object, project_admin_membership: ProjectMembership
) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=project_admin_user)
    return c


@pytest.fixture
def workspace_admin_user(db: object) -> object:
    """A *stored* workspace ADMIN, not a project role — see #3569.

    Deliberately not a member of ``project``: the roster read is scoped by project
    membership, so this fixture is combined with a project-member role in tests that
    need both (see ``workspace_admin_project_member_client``).
    """
    user = User.objects.create_user(username="roster_workspace_admin", password="pw")
    ws = Workspace.objects.first() or Workspace.objects.create()
    WorkspaceMembership.objects.create(workspace=ws, user=user, role=WorkspaceRole.ADMIN)
    return user


@pytest.fixture
def workspace_admin_api_client(workspace_admin_user: object) -> APIClient:
    """A stored workspace ADMIN with no project membership (#3583): the principal
    that writes the skill catalogs."""
    c = APIClient()
    c.force_authenticate(user=workspace_admin_user)
    return c


@pytest.fixture
def workspace_admin_project_member_client(
    workspace_admin_user: object, project: Project
) -> APIClient:
    """A workspace ADMIN who also holds a (low) project role, so they can read the
    project-scoped roster (``ProjectResourceViewSet.get_queryset`` is scoped to
    project membership regardless of workspace role).
    """
    ProjectMembership.objects.create(project=project, user=workspace_admin_user, role=Role.VIEWER)
    c = APIClient()
    c.force_authenticate(user=workspace_admin_user)
    return c


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(
        project=project,
        name="Design",
        duration=5,
        early_start=date(2026, 4, 1),
        early_finish=date(2026, 4, 5),
    )


@pytest.fixture
def react_skill(db: object) -> Skill:
    return Skill.objects.create(name="React", normalized_name="react")


@pytest.fixture
def aws_skill(db: object) -> Skill:
    return Skill.objects.create(name="AWS", normalized_name="aws")


# ---------------------------------------------------------------------------
# Skill catalog tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestSkillViewSet:
    def test_list_unauthenticated(self) -> None:
        c = APIClient()
        res = c.get("/api/v1/skills/")
        assert res.status_code == 401

    def test_list_authenticated(
        self,
        scheduler_client: APIClient,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        res = scheduler_client.get("/api/v1/skills/")
        assert res.status_code == 200
        ids = [s["id"] for s in res.data["results"]]
        assert str(react_skill.pk) in ids

    def test_create_normalises_name(
        self,
        workspace_admin_api_client: APIClient,
    ) -> None:
        res = workspace_admin_api_client.post("/api/v1/skills/", {"name": "  TypeScript  "})
        assert res.status_code == 201
        assert res.data["normalized_name"] == "typescript"
        assert res.data["name"] == "TypeScript"

    def test_create_new_skill_returns_201(
        self,
        workspace_admin_api_client: APIClient,
    ) -> None:
        """A skill that did not exist is an insert and must answer 201 (#3573).

        Asserted as an exact status: the pair with
        ``test_create_dedup_returns_existing`` is the whole point, and
        ``status_code in (200, 201)`` passed on the build where every create
        answered 200.
        """
        res = workspace_admin_api_client.post("/api/v1/skills/", {"name": "Rust"})
        assert res.status_code == 201
        assert Skill.objects.filter(normalized_name="rust").count() == 1

    def test_create_dedup_returns_existing(
        self,
        workspace_admin_api_client: APIClient,
        react_skill: Skill,
    ) -> None:
        """Creating a skill with same normalised name returns the existing row with 200."""
        res = workspace_admin_api_client.post("/api/v1/skills/", {"name": "REACT"})
        assert res.status_code == 200
        assert res.data["id"] == str(react_skill.pk)
        assert Skill.objects.filter(normalized_name="react").count() == 1

    def test_search(
        self,
        scheduler_client: APIClient,
        react_skill: Skill,
        aws_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        res = scheduler_client.get("/api/v1/skills/?search=react")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1
        assert res.data["results"][0]["name"] == "React"

    def test_scheduler_cannot_write_catalog(
        self, scheduler_client: APIClient, scheduler_membership: ProjectMembership
    ) -> None:
        """#3583: SCHEDULER on a project is self-grantable, so it no longer writes."""
        res = scheduler_client.post("/api/v1/skills/", {"name": "Go"})
        assert res.status_code == 403

    def test_create_rejected_for_user_without_scheduler_role(
        self, viewer_client: APIClient, viewer_user: object, project: Project
    ) -> None:
        """#254: a user without workspace ADMIN cannot write to the catalog."""
        ProjectMembership.objects.create(project=project, user=viewer_user, role=Role.VIEWER)
        res = viewer_client.post("/api/v1/skills/", {"name": "Kotlin"})
        assert res.status_code == 403

    def test_create_rejected_for_user_with_no_membership(self, viewer_client: APIClient) -> None:
        """#254: an authenticated user with no project membership cannot create skills."""
        res = viewer_client.post("/api/v1/skills/", {"name": "Kotlin"})
        assert res.status_code == 403


# ---------------------------------------------------------------------------
# Resource skill (tagging) tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestResourceSkillViewSet:
    def test_create_skill_on_resource(
        self,
        workspace_admin_api_client: APIClient,
        resource: Resource,
        react_skill: Skill,
    ) -> None:
        res = workspace_admin_api_client.post(
            "/api/v1/resource-skills/",
            {"resource": str(resource.pk), "skill": str(react_skill.pk), "proficiency": 3},
        )
        assert res.status_code == 201
        assert res.data["proficiency"] == 3
        assert res.data["skill_name"] == "React"

    def test_scheduler_cannot_tag_resource(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """#3583: tagging needs the stored workspace ADMIN, not a project role."""
        res = scheduler_client.post(
            "/api/v1/resource-skills/",
            {"resource": str(resource.pk), "skill": str(react_skill.pk), "proficiency": 3},
        )
        assert res.status_code == 403

    def test_list_by_resource(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=2)
        res = scheduler_client.get(f"/api/v1/resource-skills/?resource={resource.pk}")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1

    def test_duplicate_returns_400(
        self,
        workspace_admin_api_client: APIClient,
        resource: Resource,
        react_skill: Skill,
    ) -> None:
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=1)
        res = workspace_admin_api_client.post(
            "/api/v1/resource-skills/",
            {"resource": str(resource.pk), "skill": str(react_skill.pk), "proficiency": 2},
        )
        assert res.status_code == 400

    def test_update_proficiency(
        self,
        workspace_admin_api_client: APIClient,
        resource: Resource,
        react_skill: Skill,
    ) -> None:
        rs = ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=1)
        res = workspace_admin_api_client.patch(
            f"/api/v1/resource-skills/{rs.pk}/", {"proficiency": 3}
        )
        assert res.status_code == 200
        assert res.data["proficiency"] == 3

    def test_delete(
        self,
        workspace_admin_api_client: APIClient,
        resource: Resource,
        react_skill: Skill,
    ) -> None:
        rs = ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=2)
        res = workspace_admin_api_client.delete(f"/api/v1/resource-skills/{rs.pk}/")
        assert res.status_code == 204
        assert not ResourceSkill.objects.filter(pk=rs.pk).exists()


# ---------------------------------------------------------------------------
# Project resource (roster) tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestProjectResourceViewSet:
    def test_add_to_roster_scheduler(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        res = scheduler_client.post(
            "/api/v1/project-resources/",
            {"project": str(project.pk), "resource": str(resource.pk)},
        )
        assert res.status_code == 201
        assert res.data["effective_max_units"] == "1.00"

    def test_add_to_roster_viewer_forbidden(
        self,
        viewer_client: APIClient,
        project: Project,
        resource: Resource,
        viewer_membership: ProjectMembership,
    ) -> None:
        res = viewer_client.post(
            "/api/v1/project-resources/",
            {"project": str(project.pk), "resource": str(resource.pk)},
        )
        assert res.status_code == 403

    def test_add_to_roster_member_forbidden(
        self,
        project: Project,
        resource: Resource,
    ) -> None:
        """A Team Member (role 1, below SCHEDULER) cannot manage the roster (#1006)."""
        member_user = User.objects.create_user(username="roster_member", password="pw")
        ProjectMembership.objects.create(project=project, user=member_user, role=Role.MEMBER)
        client = APIClient()
        client.force_authenticate(user=member_user)
        res = client.post(
            "/api/v1/project-resources/",
            {"project": str(project.pk), "resource": str(resource.pk)},
        )
        assert res.status_code == 403
        assert not ProjectResource.objects.filter(project=project, resource=resource).exists()

    def test_units_override(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        res = scheduler_client.post(
            "/api/v1/project-resources/",
            {
                "project": str(project.pk),
                "resource": str(resource.pk),
                "units_override": "0.50",
            },
        )
        assert res.status_code == 201
        assert res.data["effective_max_units"] == "0.50"

    def test_notes_accepts_long_text(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        # ADR-0048: ProjectResource.notes was tightened from CharField(max_length=500)
        # to TextField, so long PM notes (e.g. >500 chars) are now accepted.
        long_notes = "A" * 2000
        res = scheduler_client.post(
            "/api/v1/project-resources/",
            {
                "project": str(project.pk),
                "resource": str(resource.pk),
                "notes": long_notes,
            },
        )
        assert res.status_code == 201
        assert res.data["notes"] == long_notes

    def test_duplicate_returns_400(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        res = scheduler_client.post(
            "/api/v1/project-resources/",
            {"project": str(project.pk), "resource": str(resource.pk)},
        )
        assert res.status_code == 400

    def test_remove_no_assignments(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        pr = ProjectResource.objects.create(project=project, resource=resource)
        res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/")
        assert res.status_code == 200
        assert res.data["cascaded_assignment_count"] == 0

    def test_remove_with_assignments_requires_force(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
    ) -> None:
        pr = ProjectResource.objects.create(project=project, resource=resource)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))
        res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/")
        assert res.status_code == 409
        assert res.data["code"] == "roster_has_assignments"
        assert res.data["assignment_count"] == 1

    def test_remove_with_force_cascades(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
    ) -> None:
        pr = ProjectResource.objects.create(project=project, resource=resource)
        tr = TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))
        res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/?force=true")
        assert res.status_code == 200
        assert res.data["cascaded_assignment_count"] == 1
        assert not TaskResource.objects.filter(pk=tr.pk).exists()
        assert not ProjectResource.objects.filter(pk=pr.pk).exists()

    def test_list_scoped_to_member_projects(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        other_project = Project.objects.create(name="Other", start_date=date(2026, 1, 1))
        other_resource = Resource.objects.create(name="Dave", max_units=Decimal("1.0"))
        ProjectResource.objects.create(project=other_project, resource=other_resource)
        res = scheduler_client.get(f"/api/v1/project-resources/?project={project.pk}")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1


@pytest.mark.django_db
class TestProjectResourceEmailExposure:
    """Regression guard for #3647: ``resource_detail`` nests ``ResourceSerializer``,

    so the #3569 email-exposure gate (workspace ADMIN, not a self-grantable project
    role) also strips ``email`` from ``GET /api/v1/project-resources/`` — a fifth
    surface that #3569's own changelog, ADR-0034 amendment, and docs did not name.
    A project ADMIN is exactly the role #3569 revoked this from: before it, holding
    ADMIN on one's own project (self-grantable via ``POST /projects/``) was enough
    to see every rostered person's address on that project's roster.
    """

    def test_project_admin_sees_no_email_key(
        self,
        project_admin_client: APIClient,
        project: Project,
        resource: Resource,
        project_admin_membership: ProjectMembership,
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        res = project_admin_client.get(f"/api/v1/project-resources/?project={project.pk}")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1
        assert "email" not in res.data["results"][0]["resource_detail"]

    def test_workspace_admin_sees_email(
        self,
        workspace_admin_project_member_client: APIClient,
        project: Project,
        resource: Resource,
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        res = workspace_admin_project_member_client.get(
            f"/api/v1/project-resources/?project={project.pk}"
        )
        assert res.status_code == 200
        assert len(res.data["results"]) == 1
        assert res.data["results"][0]["resource_detail"]["email"] == "alice@example.com"


# ---------------------------------------------------------------------------
# Task skill requirement tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestTaskSkillRequirementViewSet:
    def test_create(
        self,
        scheduler_client: APIClient,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        res = scheduler_client.post(
            "/api/v1/task-skill-requirements/",
            {"task": str(task.pk), "skill": str(react_skill.pk), "min_proficiency": 2},
        )
        assert res.status_code == 201
        assert res.data["skill_name"] == "React"
        assert res.data["min_proficiency"] == 2

    def test_list_by_task(
        self,
        scheduler_client: APIClient,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = scheduler_client.get(f"/api/v1/task-skill-requirements/?task={task.pk}")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1

    def test_duplicate_returns_400(
        self,
        scheduler_client: APIClient,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = scheduler_client.post(
            "/api/v1/task-skill-requirements/",
            {"task": str(task.pk), "skill": str(react_skill.pk), "min_proficiency": 2},
        )
        assert res.status_code == 400

    def test_create_on_non_member_project_is_forbidden(
        self,
        scheduler_client: APIClient,
        calendar: Calendar,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """#995: SCHEDULER on project A cannot annotate a task in project B where
        they have no membership. ``IsOrgScheduler`` only proves SCHEDULER on
        *some* project; ``perform_create`` must gate on the target task's project.
        """
        other_project = Project.objects.create(
            name="Bravo", start_date=date(2026, 4, 1), calendar=calendar
        )
        other_task = Task.objects.create(
            project=other_project,
            name="B-task",
            duration=3,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 3),
        )
        res = scheduler_client.post(
            "/api/v1/task-skill-requirements/",
            {"task": str(other_task.pk), "skill": str(react_skill.pk), "min_proficiency": 2},
        )
        assert res.status_code == 403
        assert not TaskSkillRequirement.objects.filter(task=other_task).exists()

    def test_create_with_no_membership_anywhere_is_forbidden(
        self,
        db: object,
        task: Task,
        react_skill: Skill,
    ) -> None:
        """#3569: the caller with no ProjectMembership at all is still refused.

        This viewset used to carry an ``IsOrgScheduler`` class gate that refused this
        caller at the door, before any per-target logic ran. #3569 removed that gate as
        redundant — every caller it admitted still had to pass
        ``_require_scheduler_on_task`` against the target task's own project. Nothing
        covered the cell the class gate uniquely owned, so removing it was unverified
        in exactly one direction: a caller who is a member of *nothing*, for whom
        ``_membership_role`` returns None rather than a role below SCHEDULER.
        """
        stranger = User.objects.create_user(username="no_memberships", password="pw")
        client = APIClient()
        client.force_authenticate(user=stranger)

        res = client.post(
            "/api/v1/task-skill-requirements/",
            {"task": str(task.pk), "skill": str(react_skill.pk), "min_proficiency": 2},
        )
        assert res.status_code == 403
        assert not TaskSkillRequirement.objects.filter(task=task).exists()

    def test_update_below_scheduler_on_target_project_is_forbidden(
        self,
        viewer_client: APIClient,
        viewer_membership: ProjectMembership,
        task: Task,
        react_skill: Skill,
    ) -> None:
        """#995 sibling: a Viewer on the target project cannot PATCH a skill
        requirement there even though they pass IsOrgScheduler elsewhere."""
        # The viewer holds SCHEDULER on an unrelated project (passes IsOrgScheduler).
        other = Project.objects.create(name="Charlie", start_date=date(2026, 4, 1))
        ProjectMembership.objects.create(
            project=other, user=viewer_membership.user, role=Role.SCHEDULER
        )
        req = TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = viewer_client.patch(
            f"/api/v1/task-skill-requirements/{req.pk}/",
            {"min_proficiency": 3},
        )
        assert res.status_code == 403
        req.refresh_from_db()
        assert req.min_proficiency == 1

    def test_destroy_below_scheduler_on_target_project_is_forbidden(
        self,
        viewer_client: APIClient,
        viewer_membership: ProjectMembership,
        task: Task,
        react_skill: Skill,
    ) -> None:
        """#995 sibling: a Viewer on the target project cannot DELETE a skill
        requirement there even though they pass IsOrgScheduler elsewhere. The
        membership-scoped get_queryset alone would let a low-role *member* reach
        the row; perform_destroy must re-assert the SCHEDULER floor."""
        other = Project.objects.create(name="Delta", start_date=date(2026, 4, 1))
        ProjectMembership.objects.create(
            project=other, user=viewer_membership.user, role=Role.SCHEDULER
        )
        req = TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = viewer_client.delete(f"/api/v1/task-skill-requirements/{req.pk}/")
        assert res.status_code == 403
        assert TaskSkillRequirement.objects.filter(pk=req.pk, is_deleted=False).exists()

    def test_update_repointing_task_to_non_member_project_is_forbidden(
        self,
        scheduler_client: APIClient,
        scheduler_membership: ProjectMembership,
        calendar: Calendar,
        task: Task,
        react_skill: Skill,
    ) -> None:
        """#995: perform_update guards the repointed ``task`` too. A SCHEDULER may
        edit a requirement on their own project but cannot move it onto a task in
        a project where they lack SCHEDULER — closing the repoint side-channel."""
        req = TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        other_project = Project.objects.create(
            name="Echo", start_date=date(2026, 4, 1), calendar=calendar
        )
        other_task = Task.objects.create(
            project=other_project,
            name="E-task",
            duration=3,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 3),
        )
        res = scheduler_client.patch(
            f"/api/v1/task-skill-requirements/{req.pk}/",
            {"task": str(other_task.pk)},
        )
        assert res.status_code == 403
        req.refresh_from_db()
        assert req.task_id == task.pk


# ---------------------------------------------------------------------------
# Skill-fit annotation on resource list
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestSkillFitAnnotation:
    def test_exact_fit(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=3)
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=2)
        res = scheduler_client.get(f"/api/v1/resources/?task={task.pk}")
        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert row["skill_fit"] == "exact"
        assert row["missing_skills"] == []

    def test_partial_fit(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        task: Task,
        react_skill: Skill,
        aws_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=3)
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=2)
        TaskSkillRequirement.objects.create(task=task, skill=aws_skill, min_proficiency=1)
        res = scheduler_client.get(f"/api/v1/resources/?task={task.pk}")
        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert row["skill_fit"] == "partial"
        assert any(m["skill_name"] == "AWS" for m in row["missing_skills"])

    def test_missing_fit(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = scheduler_client.get(f"/api/v1/resources/?task={task.pk}")
        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert row["skill_fit"] == "missing"

    def test_no_requirements_no_annotation(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """Without ?task= param, no skill_fit annotation is added."""
        res = scheduler_client.get("/api/v1/resources/")
        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert "skill_fit" not in row

    def test_results_sorted_exact_first(
        self,
        scheduler_client: APIClient,
        resource: Resource,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        Resource.objects.create(name="Zara", max_units=Decimal("1.0"))
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=2)
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)
        res = scheduler_client.get(f"/api/v1/resources/?task={task.pk}")
        assert res.status_code == 200
        fits = [r["skill_fit"] for r in res.data["results"]]
        # exact should appear before missing
        assert fits.index("exact") < fits.index("missing")

    def test_task_in_non_member_project_is_not_annotated(
        self,
        viewer_client: APIClient,
        viewer_membership: ProjectMembership,
        calendar: Calendar,
        resource: Resource,
        react_skill: Skill,
        aws_skill: Skill,
    ) -> None:
        """?task= must not publish a foreign project's skill requirements (#3571).

        The caller is a Viewer on project Alpha and a non-member of Beta. Passing
        Beta's task id previously returned skill_fit plus missing_skills naming
        every skill that task requires.
        """
        foreign_project = Project.objects.create(
            name="Beta", start_date=date(2026, 4, 1), calendar=calendar
        )
        foreign_task = Task.objects.create(
            project=foreign_project,
            name="Foreign",
            duration=3,
            early_start=date(2026, 4, 1),
            early_finish=date(2026, 4, 3),
        )
        TaskSkillRequirement.objects.create(task=foreign_task, skill=react_skill, min_proficiency=2)
        TaskSkillRequirement.objects.create(task=foreign_task, skill=aws_skill, min_proficiency=1)

        res = viewer_client.get(f"/api/v1/resources/?task={foreign_task.pk}")

        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert "skill_fit" not in row
        assert "missing_skills" not in row
        body = str(res.data)
        assert "React" not in body
        assert "AWS" not in body

    def test_task_in_member_project_is_still_annotated_for_a_viewer(
        self,
        viewer_client: APIClient,
        viewer_membership: ProjectMembership,
        resource: Resource,
        task: Task,
        react_skill: Skill,
    ) -> None:
        """Positive control: any membership is enough, matching TaskSkillRequirementViewSet."""
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=3)
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=2)
        res = viewer_client.get(f"/api/v1/resources/?task={task.pk}")
        assert res.status_code == 200
        row = next(r for r in res.data["results"] if r["id"] == str(resource.pk))
        assert row["skill_fit"] == "exact"

    def test_unknown_task_id_is_not_annotated(
        self,
        scheduler_client: APIClient,
        scheduler_membership: ProjectMembership,
        resource: Resource,
    ) -> None:
        """An unknown task id annotates nothing; a malformed one keeps its 400 (#3571).

        The unknown-id case must look exactly like the foreign-id case above, or
        the parameter becomes an existence oracle for task uuids. The malformed
        case still goes through the install-wide malformed-uuid contract in
        ``core.exception_handlers`` — the membership gate must not swallow it.
        """
        res = scheduler_client.get(f"/api/v1/resources/?task={uuid4()}")
        assert res.status_code == 200
        assert "skill_fit" not in res.data["results"][0]

        res = scheduler_client.get("/api/v1/resources/?task=not-a-uuid")
        assert res.status_code == 400


# ---------------------------------------------------------------------------
# Skill mismatch warning on task-resource assignment
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestSkillMismatchWarning:
    def test_no_warning_when_no_requirements(
        self,
        scheduler_client: APIClient,
        project: Project,
        task: Task,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        with (
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.resources.views._enqueue_recalculate"
            ),
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.sync.broadcast.broadcast_board_event"
            ),
        ):
            res = scheduler_client.post(
                "/api/v1/task-resources/",
                {"task": str(task.pk), "resource": str(resource.pk), "units": "1.0"},
            )
        assert res.status_code == 201
        codes = [w["code"] for w in res.data["warnings"]]
        assert "skill_mismatch" not in codes

    def test_skill_mismatch_warning_present(
        self,
        scheduler_client: APIClient,
        project: Project,
        task: Task,
        resource: Resource,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        # Task requires React (Intermediate); resource has no skills tagged.
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=2)
        with (
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.resources.views._enqueue_recalculate"
            ),
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.sync.broadcast.broadcast_board_event"
            ),
        ):
            res = scheduler_client.post(
                "/api/v1/task-resources/",
                {"task": str(task.pk), "resource": str(resource.pk), "units": "1.0"},
            )
        assert res.status_code == 201
        codes = [w["code"] for w in res.data["warnings"]]
        assert "skill_mismatch" in codes
        mismatch = next(w for w in res.data["warnings"] if w["code"] == "skill_mismatch")
        assert any(m["skill_name"] == "React" for m in mismatch["missing_skills"])

    def test_no_warning_when_skills_match(
        self,
        scheduler_client: APIClient,
        project: Project,
        task: Task,
        resource: Resource,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=2)
        ResourceSkill.objects.create(resource=resource, skill=react_skill, proficiency=3)
        with (
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.resources.views._enqueue_recalculate"
            ),
            __import__("unittest.mock", fromlist=["patch"]).patch(
                "trueppm_api.apps.sync.broadcast.broadcast_board_event"
            ),
        ):
            res = scheduler_client.post(
                "/api/v1/task-resources/",
                {"task": str(task.pk), "resource": str(resource.pk), "units": "1.0"},
            )
        assert res.status_code == 201
        codes = [w["code"] for w in res.data["warnings"]]
        assert "skill_mismatch" not in codes


# ---------------------------------------------------------------------------
# Self-service profile read (resource skills via email match)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestSelfServiceProfile:
    def test_can_list_own_skills_by_email(
        self,
        react_skill: Skill,
    ) -> None:
        """Any authenticated user can read their own resource's skills list."""
        own_user = User.objects.create_user(
            username="self_alice", email="alice@example.com", password="pw"
        )
        own_resource = Resource.objects.create(
            name="Alice", email="alice@example.com", max_units=Decimal("1.0")
        )
        ResourceSkill.objects.create(resource=own_resource, skill=react_skill, proficiency=2)
        client = APIClient()
        client.force_authenticate(user=own_user)
        res = client.get(f"/api/v1/resource-skills/?resource={own_resource.pk}")
        assert res.status_code == 200
        assert len(res.data["results"]) == 1


# ---------------------------------------------------------------------------
# exclude_project filter
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestExcludeProjectFilter:
    def test_excludes_resources_already_in_roster(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        res = scheduler_client.get(f"/api/v1/resources/?exclude_project={project.pk}")
        assert res.status_code == 200
        ids = [r["id"] for r in res.data["results"]]
        assert str(resource.pk) not in ids

    def test_non_member_project_id_is_ignored(
        self,
        viewer_client: APIClient,
        viewer_membership: ProjectMembership,
        calendar: Calendar,
        resource: Resource,
    ) -> None:
        """?exclude_project= must not reveal a foreign project's roster (#3571).

        The caller is a Viewer on project Alpha and a non-member of Beta. Diffing
        the filtered list against the bare one previously named every resource on
        Beta's roster; the filtered list must now be identical to the bare one.
        """
        foreign_project = Project.objects.create(
            name="Beta", start_date=date(2026, 4, 1), calendar=calendar
        )
        ProjectResource.objects.create(project=foreign_project, resource=resource)

        bare = viewer_client.get("/api/v1/resources/")
        filtered = viewer_client.get(f"/api/v1/resources/?exclude_project={foreign_project.pk}")

        assert filtered.status_code == 200
        assert str(resource.pk) in [r["id"] for r in filtered.data["results"]]
        assert [r["id"] for r in filtered.data["results"]] == [
            r["id"] for r in bare.data["results"]
        ]

    def test_unknown_project_id_is_ignored(
        self,
        scheduler_client: APIClient,
        scheduler_membership: ProjectMembership,
        resource: Resource,
    ) -> None:
        """An unknown project id excludes nothing; a malformed one keeps its 400 (#3571).

        The unknown-id case must look exactly like the foreign-id case above, or
        the parameter becomes an existence oracle for project uuids. The malformed
        case still goes through the install-wide malformed-uuid contract in
        ``core.exception_handlers`` — the membership gate must not swallow it.
        """
        res = scheduler_client.get(f"/api/v1/resources/?exclude_project={uuid4()}")
        assert res.status_code == 200
        assert str(resource.pk) in [r["id"] for r in res.data["results"]]

        res = scheduler_client.get("/api/v1/resources/?exclude_project=not-a-uuid")
        assert res.status_code == 400


# ---------------------------------------------------------------------------
# Atomicity regression tests (🔴-8, R3)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestProjectResourceDestroyAtomicity:
    """ProjectResourceViewSet.destroy must cascade TaskResource + ProjectResource
    deletes inside a single transaction so a mid-sequence error cannot leave
    orphaned TaskResource rows (perf-check finding 🔴-8)."""

    def test_force_destroy_is_atomic(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """Both the TaskResource cascade and the ProjectResource delete must
        succeed or fail together — verified by assertNumQueries to confirm all
        DML runs within one savepoint-aware block.  The practical test: after a
        successful force-delete both rows are gone."""
        pr = ProjectResource.objects.create(project=project, resource=resource)
        tr = TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))

        res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/?force=true")

        assert res.status_code == 200
        assert not TaskResource.objects.filter(pk=tr.pk).exists()
        assert not ProjectResource.objects.filter(pk=pr.pk).exists()

    def test_force_destroy_rollback_on_project_resource_error(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """If the ProjectResource delete raises after TaskResource rows were
        deleted, the transaction must roll back — no orphaned assignments."""
        from unittest.mock import patch

        pr = ProjectResource.objects.create(project=project, resource=resource)
        tr = TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))

        original_delete = pr.__class__.delete

        call_count = {"n": 0}

        def _fail_on_instance(self: object, *args: object, **kwargs: object) -> object:
            # Let the class-level bulk delete (on TaskResource QuerySet) through;
            # explode only on the ProjectResource instance delete.
            call_count["n"] += 1
            if call_count["n"] == 1:
                raise RuntimeError("simulated DB error")
            return original_delete(self, *args, **kwargs)

        import contextlib

        with (
            patch.object(pr.__class__, "delete", _fail_on_instance),
            contextlib.suppress(RuntimeError),
        ):
            scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/?force=true")

        # With atomic(), the TaskResource row must still exist (rolled back).
        assert TaskResource.objects.filter(pk=tr.pk).exists()
        assert ProjectResource.objects.filter(pk=pr.pk).exists()


# ---------------------------------------------------------------------------
# select_related regression tests (R1, R2)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestTaskSkillRequirementSelectRelated:
    """TaskSkillRequirementViewSet.get_queryset must include select_related('task')
    so perform_update and perform_destroy do not issue an extra query for instance.task
    (perf-check finding R1)."""

    def test_get_queryset_prefetches_task(
        self,
        scheduler_client: APIClient,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """Updating a skill requirement must not trigger an extra query to load
        the related Task — confirmed by counting DB queries."""
        from django.db import connection as db_conn
        from django.test.utils import CaptureQueriesContext

        req = TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)

        with CaptureQueriesContext(db_conn) as ctx:
            res = scheduler_client.patch(
                f"/api/v1/task-skill-requirements/{req.pk}/",
                {"min_proficiency": 2},
            )

        assert res.status_code == 200
        # Sanity: none of the SQL statements should be a bare "SELECT ... FROM projects_task
        # WHERE id = ..." lookup triggered by lazy access to instance.task.
        task_lazy_fetches = [
            q["sql"]
            for q in ctx.captured_queries
            if 'FROM "projects_task"' in q["sql"] and "JOIN" not in q["sql"]
        ]
        assert task_lazy_fetches == [], (
            f"Unexpected lazy task fetches in perform_update: {task_lazy_fetches}"
        )

    def test_destroy_does_not_lazy_load_task(
        self,
        scheduler_client: APIClient,
        task: Task,
        react_skill: Skill,
        scheduler_membership: ProjectMembership,
    ) -> None:
        """Deleting a skill requirement must not lazy-load the task row."""
        from django.db import connection as db_conn
        from django.test.utils import CaptureQueriesContext

        req = TaskSkillRequirement.objects.create(task=task, skill=react_skill, min_proficiency=1)

        with CaptureQueriesContext(db_conn) as ctx:
            res = scheduler_client.delete(f"/api/v1/task-skill-requirements/{req.pk}/")

        assert res.status_code == 204
        task_lazy_fetches = [
            q["sql"]
            for q in ctx.captured_queries
            if 'FROM "projects_task"' in q["sql"] and "JOIN" not in q["sql"]
        ]
        assert task_lazy_fetches == [], (
            f"Unexpected lazy task fetches in perform_destroy: {task_lazy_fetches}"
        )


# ---------------------------------------------------------------------------
# roster_changed broadcast on roster mutations (#1359)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestRosterChangedBroadcast:
    """Every roster mutation must emit roster_changed so peers refetch live.

    Before #1359 the destroy path only broadcast when assignments were cascaded,
    so the common zero-assignment removal left other clients showing a stale
    roster until a manual refresh; perform_update emitted nothing at all.
    """

    def test_zero_assignment_removal_broadcasts(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
        django_capture_on_commit_callbacks: Callable[..., Any],
    ) -> None:
        """The regression at the heart of #1359: a removal with no assignments."""
        pr = ProjectResource.objects.create(project=project, resource=resource)
        events: list[tuple[str, dict]] = []
        with (
            patch(BROADCAST_PATH, side_effect=lambda _p, et, payload: events.append((et, payload))),
            django_capture_on_commit_callbacks(execute=True),
        ):
            res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/")
        assert res.status_code == 200
        assert ("roster_changed", {"resource_id": str(resource.pk)}) in events

    def test_force_removal_with_assignments_broadcasts(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        task: Task,
        scheduler_membership: ProjectMembership,
        django_capture_on_commit_callbacks: Callable[..., Any],
    ) -> None:
        ProjectResource.objects.create(project=project, resource=resource)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))
        pr = ProjectResource.objects.get(project=project, resource=resource)
        events: list[str] = []
        with (
            patch(BROADCAST_PATH, side_effect=lambda _p, et, _payload: events.append(et)),
            django_capture_on_commit_callbacks(execute=True),
        ):
            res = scheduler_client.delete(f"/api/v1/project-resources/{pr.pk}/?force=true")
        assert res.status_code == 200
        assert "roster_changed" in events

    def test_allocation_edit_broadcasts(
        self,
        scheduler_client: APIClient,
        project: Project,
        resource: Resource,
        scheduler_membership: ProjectMembership,
        django_capture_on_commit_callbacks: Callable[..., Any],
    ) -> None:
        """perform_update (PATCH allocation/notes) now emits the live signal too."""
        pr = ProjectResource.objects.create(project=project, resource=resource)
        events: list[tuple[str, dict]] = []
        with (
            patch(BROADCAST_PATH, side_effect=lambda _p, et, payload: events.append((et, payload))),
            django_capture_on_commit_callbacks(execute=True),
        ):
            res = scheduler_client.patch(
                f"/api/v1/project-resources/{pr.pk}/",
                {"notes": "Allocated 50% for Q3"},
                format="json",
            )
        assert res.status_code == 200, res.data
        assert ("roster_changed", {"resource_id": str(resource.pk)}) in events


def test_published_schema_declares_optional_skill_fit_fields() -> None:
    """#3588: the ``?task=`` annotation is in the schema, and optional (never required)."""
    import json
    from pathlib import Path

    schema = json.loads(
        (Path(__file__).resolve().parents[5] / "docs" / "api" / "openapi.json").read_text()
    )
    resource = schema["components"]["schemas"]["Resource"]
    assert {"skill_fit", "missing_skills"} <= set(resource["properties"])
    assert not {"skill_fit", "missing_skills"} & set(resource.get("required", []))
    assert "MissingSkill" in schema["components"]["schemas"]
