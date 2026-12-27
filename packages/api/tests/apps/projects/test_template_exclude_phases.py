"""Leaving whole phases out of a template apply (#3087, ADR-1720)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.template_divergence import compute_template_divergence
from trueppm_api.apps.projects.template_tasks import apply_template

from ...test_openapi_response_conformance import (
    assert_response_matches_schema,
    load_committed_schema,
)

User = get_user_model()
BASE = "/api/v1/project-templates/"


def _node(ref: str, name: str, path: str) -> dict[str, Any]:
    return {"ref": ref, "name": name, "wbs_path": path, "duration": 5}


#: Path ``10`` sits next to ``1`` on purpose: a prefix match would drop both.
STRUCTURE = {
    "version": 1,
    "tasks": [
        _node("p1", "Initiate", "1"),
        _node("a", "Charter", "1.1"),
        _node("p2", "Plan", "2"),
        _node("b", "Scope", "2.1"),
        _node("c", "Budget", "2.1.1"),
        _node("p3", "Execute", "3"),
        _node("d", "Build", "3.1"),
        _node("p10", "Close", "10"),
        _node("e", "Handover", "10.1"),
    ],
    "dependencies": [
        {"predecessor": "a", "successor": "c", "dep_type": "FS", "lag": 0},
        {"predecessor": "c", "successor": "d", "dep_type": "FS", "lag": 0},
        {"predecessor": "d", "successor": "e", "dep_type": "FS", "lag": 0},
    ],
}


@pytest.fixture
def admin(db: object) -> Any:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def client(admin: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=admin)
    return client


@pytest.fixture
def project(admin: Any) -> Project:
    project = Project.objects.create(
        name="Atlas", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    return project


@pytest.fixture
def template(admin: Any) -> ProjectTemplate:
    return ProjectTemplate.objects.create(
        name="Method", structure=STRUCTURE, published_by=admin, version=1
    )


def _apply(client: APIClient, template: ProjectTemplate, project: Project, **body: Any) -> Any:
    return client.post(
        f"{BASE}{template.pk}/apply/", {"project": str(project.pk), **body}, format="json"
    )


def _seed(
    client: APIClient, template: ProjectTemplate, project: Project, **body: Any
) -> TemplateApplication:
    response = _apply(client, template, project, **body)
    assert response.status_code == 202, response.data
    apply_template(response.data["application"])
    application = TemplateApplication.objects.get(pk=response.data["application"])
    assert application.status == TemplateApplicationStatus.SUCCESS, application.error_detail
    return application


def _live(project: Project) -> dict[str, str]:
    return {
        task.name: str(task.wbs_path)
        for task in Task.objects.filter(project=project, is_deleted=False)
    }


def test_an_excluded_phase_its_subtree_and_its_links_are_not_written(
    client: APIClient, template: ProjectTemplate, project: Project
) -> None:
    application = _seed(client, template, project, exclude_phases=["2"])
    assert _live(project) == {
        "Initiate": "1",
        "Charter": "1.1",
        "Execute": "3",
        "Build": "3.1",
        "Close": "10",
        "Handover": "10.1",
    }
    # Both links through Budget go, and Charter -> Build is not invented to bridge them.
    links = Dependency.objects.filter(predecessor__project=project).values_list(
        "predecessor__name", "successor__name"
    )
    assert list(links) == [("Build", "Handover")]
    assert application.excluded_phases == [{"wbs_path": "2", "name": "Plan"}]
    summary = application.result_summary
    assert (summary["tasks_created"], summary["tasks_excluded"]) == (6, 3)
    assert (summary["dependencies_created"], summary["dependencies_excluded"]) == (1, 2)


def test_excluding_path_1_leaves_path_10_alone(
    client: APIClient, template: ProjectTemplate, project: Project
) -> None:
    _seed(client, template, project, exclude_phases=["1"])
    assert "Handover" in _live(project)
    assert "Charter" not in _live(project)


@pytest.mark.parametrize("body", [{}, {"exclude_phases": []}])
def test_leaving_nothing_out_writes_the_whole_template(
    client: APIClient, template: ProjectTemplate, project: Project, body: dict[str, Any]
) -> None:
    application = _seed(client, template, project, **body)
    assert len(_live(project)) == 9
    assert application.excluded_phases == []
    assert application.result_summary == {
        "tasks_created": 9,
        "milestones_created": 0,
        "dependencies_created": 3,
    }


@pytest.mark.parametrize(
    ("value", "words"),
    [
        (["7"], "no row at"),
        ([""], "no row at"),
        (["2.1"], "inside a phase"),
        (["1", "2", "3", "10"], "has to stay"),
        ("2", "list of WBS paths"),
        ([2], "list of WBS paths"),
        (None, "list of WBS paths"),
        ({"2": True}, "list of WBS paths"),
    ],
)
def test_a_choice_the_template_cannot_honor_is_refused_before_any_write(
    client: APIClient, template: ProjectTemplate, project: Project, value: Any, words: str
) -> None:
    response = _apply(client, template, project, exclude_phases=value)
    assert response.status_code == 400
    assert words in str(response.data["exclude_phases"])
    assert not TemplateApplication.objects.exists()


def test_a_viewer_is_refused_whatever_they_exclude(
    client: APIClient, template: ProjectTemplate, project: Project, admin: Any
) -> None:
    ProjectMembership.objects.filter(user=admin).update(role=Role.VIEWER)
    assert _apply(client, template, project, exclude_phases=["2"]).status_code == 403


def test_the_same_choice_in_another_order_joins_the_apply_in_flight(
    client: APIClient, template: ProjectTemplate, project: Project
) -> None:
    first = _apply(client, template, project, exclude_phases=["2", "10"])
    again = _apply(client, template, project, exclude_phases=["10", "2", "2"])
    assert again.data["application"] == first.data["application"]


@pytest.mark.parametrize("body", [{}, {"exclude_phases": ["3"]}])
def test_a_different_choice_while_one_is_in_flight_is_a_conflict(
    client: APIClient, template: ProjectTemplate, project: Project, body: dict[str, Any]
) -> None:
    first = _apply(client, template, project, exclude_phases=["2"])
    response = _apply(client, template, project, **body)
    assert (response.status_code, response.data["code"]) == (409, "apply_in_progress")
    assert [str(pk) for pk in TemplateApplication.objects.values_list("pk", flat=True)] == [
        first.data["application"]
    ]


def test_divergence_names_what_was_left_out_and_never_counts_it_as_removed(
    client: APIClient, template: ProjectTemplate, project: Project
) -> None:
    _seed(client, template, project, exclude_phases=["10", "2"])
    digest = compute_template_divergence(project)
    assert [row["name"] for row in digest["excluded_phases"]] == ["Plan", "Close"]
    assert (digest["seeded_row_count"], digest["unchanged"], digest["removed"]) == (4, 4, 0)
    response = client.get(f"/api/v1/projects/{project.pk}/template-divergence/")
    assert response.status_code == 200
    assert_response_matches_schema(
        load_committed_schema(), response, "/api/v1/projects/{id}/template-divergence/"
    )


def test_undo_removes_what_a_partial_apply_wrote(
    client: APIClient, template: ProjectTemplate, project: Project
) -> None:
    application = _seed(client, template, project, exclude_phases=["2"])
    response = client.post(f"/api/v1/template-applications/{application.pk}/undo/")
    assert response.status_code == 200
    assert response.data["undo"] == {"deleted": 6, "kept": 0}
    assert response.data["excluded_phases"] == [{"wbs_path": "2", "name": "Plan"}]
    assert _live(project) == {}


def test_the_outline_reports_the_path_apply_takes(
    client: APIClient, template: ProjectTemplate
) -> None:
    response = client.get(f"{BASE}{template.pk}/")
    top = [row["wbs_path"] for row in response.data["outline"] if row["depth"] == 0]
    assert top == ["1", "2", "3", "10"]
    assert_response_matches_schema(
        load_committed_schema(), response, "/api/v1/project-templates/{id}/"
    )
