"""A move or split may not separate the two ends of a cross-project dependency (#4492)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
from trueppm_api.apps.projects.tasks import cascade_project_soft_delete


@pytest.fixture
def owner(db: object) -> Any:
    return get_user_model().objects.create_user(username="owner4492", password="pw")


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@pytest.fixture
def world(owner: Any) -> dict[str, Any]:
    """Program with A, B and C; A1 -> B1 is the only cross-project pair used."""
    cal = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="GA Launch")
    other = Program.objects.create(name="Elsewhere")
    for prog in (program, other):
        ProgramMembership.objects.create(program=prog, user=owner, role=Role.OWNER)
    projects = {
        key: Project.objects.create(
            name=key, start_date=date(2030, 3, 4), calendar=cal, program=program
        )
        for key in ("a", "b", "c")
    }
    for project in projects.values():
        ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    a1 = Task.objects.create(project=projects["a"], name="A1", duration=5)
    b1 = Task.objects.create(project=projects["b"], name="B1", duration=2)
    return {"program": program, "other": other, "a1": a1, "b1": b1, **projects}


def _edge(world: dict[str, Any], *, accepted: bool = True) -> Dependency:
    return Dependency.objects.create(
        predecessor=world["a1"],
        successor=world["b1"],
        dep_type="FS",
        lag=0,
        pending_acceptance=not accepted,
        accepted_at=timezone.now() if accepted else None,
    )


def _move(client: APIClient, project: Project, program: Program | None) -> Any:
    return client.patch(
        f"/api/v1/projects/{project.pk}/",
        {"program": str(program.pk) if program else None},
        format="json",
    )


def _split(client: APIClient, program: Program, groups: list[list[Project]]) -> Any:
    return client.post(
        f"/api/v1/programs/{program.pk}/split/",
        {
            "splits": [
                {"name": f"Part {i}", "project_ids": [str(p.pk) for p in group]}
                for i, group in enumerate(groups)
            ]
        },
        format="json",
    )


@pytest.mark.django_db
@pytest.mark.parametrize("accepted", [True, False])
@pytest.mark.parametrize("end", ["a", "b"])
@pytest.mark.parametrize("target", ["other", None])
def test_move_away_from_the_other_end_is_refused(
    client: APIClient, world: dict[str, Any], accepted: bool, end: str, target: str | None
) -> None:
    edge = _edge(world, accepted=accepted)

    r = _move(client, world[end], world[target] if target else None)

    assert r.status_code == 409, r.data
    assert r.data["code"] == "cross_project_dependencies"
    assert r.data["count"] == 1
    assert r.data["dependencies"][0]["id"] == str(edge.pk)
    assert r.data["dependencies"][0]["status"] == ("accepted" if accepted else "pending")
    world[end].refresh_from_db()
    assert world[end].program_id == world["program"].pk


@pytest.mark.django_db
def test_move_of_an_unlinked_project_is_allowed(client: APIClient, world: dict[str, Any]) -> None:
    _edge(world)

    r = _move(client, world["c"], world["other"])

    assert r.status_code == 200, r.data


@pytest.mark.django_db
def test_move_is_allowed_once_the_edge_is_deleted(client: APIClient, world: dict[str, Any]) -> None:
    _edge(world).soft_delete()

    r = _move(client, world["a"], world["other"])

    assert r.status_code == 200, r.data


@pytest.mark.django_db
@pytest.mark.parametrize("groups", [[["a"], ["b"]], [["a"]], [["b", "c"]]])
def test_split_that_separates_the_ends_is_refused_and_changes_nothing(
    client: APIClient, world: dict[str, Any], groups: list[list[str]]
) -> None:
    _edge(world)
    programs_before = Program.objects.count()

    r = _split(client, world["program"], [[world[k] for k in g] for g in groups])

    assert r.status_code == 409, r.data
    assert Program.objects.count() == programs_before
    world["program"].refresh_from_db()
    assert not world["program"].is_closed


@pytest.mark.django_db
def test_split_that_keeps_the_ends_together_is_allowed(
    client: APIClient, world: dict[str, Any]
) -> None:
    _edge(world)

    r = _split(client, world["program"], [[world["a"], world["b"]], [world["c"]]])

    assert r.status_code == 200, r.data


def _trash_project(client: APIClient, project: Project, capture: Any) -> None:
    """Soft-delete through the API and run the cascade the delete enqueues."""
    with capture(execute=True):
        r = client.delete(f"/api/v1/projects/{project.pk}/")
    assert r.status_code == 204, r.data
    cascade_project_soft_delete.apply(args=[str(project.pk)], throw=True)


@pytest.mark.django_db
@pytest.mark.parametrize("end", ["a", "b"])
def test_move_and_split_are_refused_while_the_other_end_is_in_trash(
    client: APIClient,
    world: dict[str, Any],
    django_capture_on_commit_callbacks: Any,
    end: str,
) -> None:
    edge = _edge(world)
    _trash_project(client, world[end], django_capture_on_commit_callbacks)
    edge.refresh_from_db()
    assert edge.is_deleted
    staying = world["b" if end == "a" else "a"]

    moved = _move(client, staying, world["other"])
    split = _split(client, world["program"], [[staying]])

    for r in (moved, split):
        assert r.status_code == 409, r.data
        assert r.data["count"] == 1
        assert r.data["dependencies"][0]["id"] == str(edge.pk)
        assert "1 cross-project dependency would" in r.data["detail"]
        assert "Trash" in r.data["detail"]


@pytest.mark.django_db
def test_move_and_split_are_refused_while_an_endpoint_task_is_in_trash(
    client: APIClient, world: dict[str, Any]
) -> None:
    edge = _edge(world)
    r = client.delete(f"/api/v1/tasks/{world['a1'].pk}/")
    assert r.status_code == 204, r.data
    edge.refresh_from_db()
    assert edge.is_deleted

    assert _move(client, world["a"], world["other"]).status_code == 409
    assert _move(client, world["b"], world["other"]).status_code == 409
    assert _split(client, world["program"], [[world["b"]]]).status_code == 409

    # The restore those refusals protect: it brings the edge back.
    r = client.post(f"/api/v1/tasks/{world['a1'].pk}/restore/")
    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert not edge.is_deleted
