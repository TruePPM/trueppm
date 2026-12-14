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


def _user_deletes_edge_then_separates(
    client: APIClient, world: dict[str, Any], target: str | None = "other"
) -> Dependency:
    """A user deletes A1 -> B1 with both ends live, then B leaves for ``target``.

    The move is allowed: a tombstone with both ends live is not restorable, so it is
    not counted. The restore paths below must agree and leave it tombstoned.
    """
    edge = _edge(world)
    assert client.delete(f"/api/v1/dependencies/{edge.pk}/").status_code == 204
    r = _move(client, world["b"], world[target] if target else None)
    assert r.status_code == 200, r.data
    return edge


@pytest.mark.django_db
@pytest.mark.parametrize("target", ["other", None])
def test_task_restore_does_not_revive_a_user_deleted_edge_across_programs(
    client: APIClient, world: dict[str, Any], target: str | None
) -> None:
    """``None``: one end standalone, the NULL case a bare ``~Q(F())`` would revive."""
    edge = _user_deletes_edge_then_separates(client, world, target)

    assert client.delete(f"/api/v1/tasks/{world['a1'].pk}/").status_code == 204
    r = client.post(f"/api/v1/tasks/{world['a1'].pk}/restore/")

    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert edge.is_deleted, "the restore revived an edge spanning two programs"


@pytest.mark.django_db
def test_project_restore_does_not_revive_a_user_deleted_edge_across_programs(
    client: APIClient, world: dict[str, Any], django_capture_on_commit_callbacks: Any
) -> None:
    edge = _user_deletes_edge_then_separates(client, world)

    _trash_project(client, world["a"], django_capture_on_commit_callbacks)
    with django_capture_on_commit_callbacks(execute=True):
        r = client.post(f"/api/v1/projects/{world['a'].pk}/restore/")

    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert edge.is_deleted, "the restore revived an edge spanning two programs"
    world["a1"].refresh_from_db()
    assert not world["a1"].is_deleted


@pytest.mark.django_db
def test_task_restore_still_revives_a_same_program_edge(
    client: APIClient, world: dict[str, Any]
) -> None:
    """Control for the two above: the cascade tombstone of a same-program edge comes back."""
    edge = _edge(world)
    assert client.delete(f"/api/v1/tasks/{world['a1'].pk}/").status_code == 204
    assert client.post(f"/api/v1/tasks/{world['a1'].pk}/restore/").status_code == 200
    edge.refresh_from_db()
    assert not edge.is_deleted


def _detach(world: dict[str, Any], *keys: str) -> None:
    """Leave projects standalone with their edges in place, as a program delete does."""
    Project.objects.filter(pk__in=[world[k].pk for k in keys]).update(program=None)


@pytest.mark.django_db
@pytest.mark.parametrize("target", ["other", "program"])
def test_assigning_a_detached_project_away_from_its_linked_peer_is_refused(
    client: APIClient, world: dict[str, Any], target: str
) -> None:
    edge = _edge(world)
    _detach(world, "a", "b")

    r = _move(client, world["a"], world[target])

    assert r.status_code == 409, r.data
    assert r.data["code"] == "cross_project_dependencies"
    assert r.data["dependencies"][0]["id"] == str(edge.pk)
    world["a"].refresh_from_db()
    assert world["a"].program_id is None


@pytest.mark.django_db
def test_assigning_a_detached_project_to_its_peers_program_is_allowed(
    client: APIClient, world: dict[str, Any]
) -> None:
    _edge(world)
    _detach(world, "a")

    r = _move(client, world["a"], world["program"])

    assert r.status_code == 200, r.data


@pytest.mark.django_db
def test_program_restore_leaves_detached_a_project_whose_edge_would_split(
    client: APIClient, world: dict[str, Any]
) -> None:
    edge = _edge(world)
    assert client.delete(f"/api/v1/programs/{world['program'].pk}/").status_code == 204
    # B was re-homed while the program sat in Trash (a state the move check now
    # refuses through the API, but one an older release could leave).
    Project.objects.filter(pk=world["b"].pk).update(program=world["other"])

    r = client.post(f"/api/v1/programs/{world['program'].pk}/restore/")

    assert r.status_code == 200, r.content
    for key, expected in (("a", None), ("b", world["other"].pk), ("c", world["program"].pk)):
        world[key].refresh_from_db()
        assert world[key].program_id == expected, key
    edge.refresh_from_db()
    assert not edge.is_deleted


@pytest.mark.django_db
def test_program_restore_reattaches_linked_projects_together(
    client: APIClient, world: dict[str, Any]
) -> None:
    """Control: both ends coming back keeps the edge inside one program."""
    _edge(world)
    assert client.delete(f"/api/v1/programs/{world['program'].pk}/").status_code == 204

    r = client.post(f"/api/v1/programs/{world['program'].pk}/restore/")

    assert r.status_code == 200, r.content
    for key in ("a", "b", "c"):
        world[key].refresh_from_db()
        assert world[key].program_id == world["program"].pk, key


@pytest.mark.django_db
def test_project_restore_keeps_an_edge_between_two_standalone_projects(
    client: APIClient, world: dict[str, Any], django_capture_on_commit_callbacks: Any
) -> None:
    """A program delete leaves both ends standalone; that still counts as together."""
    edge = _edge(world)
    assert client.delete(f"/api/v1/programs/{world['program'].pk}/").status_code == 204

    _trash_project(client, world["a"], django_capture_on_commit_callbacks)
    edge.refresh_from_db()
    assert edge.is_deleted
    with django_capture_on_commit_callbacks(execute=True):
        r = client.post(f"/api/v1/projects/{world['a'].pk}/restore/")
    assert r.status_code == 200, r.data

    edge.refresh_from_db()
    assert not edge.is_deleted
    r = client.post(f"/api/v1/programs/{world['program'].pk}/restore/")
    assert r.status_code == 200, r.content
    for key in ("a", "b"):
        world[key].refresh_from_db()
        assert world[key].program_id == world["program"].pk, key


@pytest.mark.django_db
def test_program_restore_leaves_a_whole_chain_detached_when_its_far_end_moved(
    client: APIClient, world: dict[str, Any]
) -> None:
    """A - B - C with C re-homed: dropping B must then drop A too."""
    first = _edge(world)
    c1 = Task.objects.create(project=world["c"], name="C1", duration=1)
    second = Dependency.objects.create(
        predecessor=world["b1"],
        successor=c1,
        dep_type="FS",
        lag=0,
        accepted_at=timezone.now(),
    )
    assert client.delete(f"/api/v1/programs/{world['program'].pk}/").status_code == 204
    Project.objects.filter(pk=world["c"].pk).update(program=world["other"])

    r = client.post(f"/api/v1/programs/{world['program'].pk}/restore/")

    assert r.status_code == 200, r.content
    for key, expected in (("a", None), ("b", None), ("c", world["other"].pk)):
        world[key].refresh_from_db()
        assert world[key].program_id == expected, key
    for edge in (first, second):
        edge.refresh_from_db()
        assert not edge.is_deleted
