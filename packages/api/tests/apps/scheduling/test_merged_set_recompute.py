"""A program scheduled as one merged set recomputes when that set changes.

While a program holds an accepted cross-project link, every member's float and
critical path are measured against the merged program finish (ADR-0120 D3). A
project leaving, or the last link going, changes that finish for members nobody
edited, so one of them has to be asked for a recompute.

Program {A, B, X}: one accepted link A1 -> B1; X has no links and finishes last.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import (
    ProgramMembership,
    ProjectMembership,
    Role,
)
from trueppm_api.apps.access.services import hard_delete_projects, split_program
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    ProjectLifecycle,
    Task,
)
from trueppm_api.apps.projects.services import soft_delete_project
from trueppm_api.apps.projects.tasks import cascade_project_soft_delete
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
from trueppm_api.apps.scheduling.tasks import _run_program_schedule, _run_schedule

START = date(2030, 3, 4)  # a far-future Monday, so no data-date floor applies

World = dict[str, Any]


@pytest.fixture
def owner(db: object) -> Any:
    return get_user_model().objects.create_user(username="merged-owner", password="pw")


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


def _project(world: World, name: str, days: int, **fields: Any) -> Project:
    project = Project.objects.create(
        name=name,
        start_date=START,
        calendar=world["calendar"],
        program=world["program"],
        **fields,
    )
    ProjectMembership.objects.create(project=project, user=world["owner"], role=Role.OWNER)
    world[name] = project
    world[f"{name}1"] = Task.objects.create(
        project=project, name=f"{name}1", duration=days, wbs_path="1"
    )
    return project


def _link(world: World, pred: str, succ: str, *, accepted: bool = True) -> Dependency:
    return Dependency.objects.create(
        predecessor=world[pred],
        successor=world[succ],
        dep_type="FS",
        lag=0,
        pending_acceptance=not accepted,
        accepted_at=timezone.now() if accepted else None,
    )


@pytest.fixture
def world(owner: Any) -> World:
    w: World = {
        "owner": owner,
        "calendar": Calendar.objects.create(name="Standard"),
        "program": Program.objects.create(name="Launch"),
    }
    ProgramMembership.objects.create(program=w["program"], user=owner, role=Role.OWNER)
    _project(w, "A", 10)
    _project(w, "B", 10)
    _project(w, "X", 60)
    w["link"] = _link(w, "A1", "B1")
    _clear()
    return w


def _clear() -> None:
    ScheduleRequest.objects.all().delete()


def _pending(world: World) -> set[str]:
    """Names of the projects holding a pending recompute request."""
    names = {str(world[n].pk): n for n in ("A", "B", "X", "Y", "D") if n in world}
    return {
        names[str(pid)]
        for pid in ScheduleRequest.objects.filter(status=ScheduleRequestStatus.PENDING).values_list(
            "project_id", flat=True
        )
    }


@pytest.mark.django_db
class TestAProjectLeaves:
    """One remaining member is enough: its request starts the pass for all of them."""

    def test_moved_out_by_patch(self, client: APIClient, world: World) -> None:
        r = client.patch(f"/api/v1/projects/{world['X'].pk}/", {"program": None}, format="json")
        assert r.status_code == 200, r.data
        pending = _pending(world)
        assert "X" in pending
        assert len(pending & {"A", "B"}) == 1

    def test_trashed(self, client: APIClient, world: World) -> None:
        r = client.delete(f"/api/v1/projects/{world['X'].pk}/")
        assert r.status_code == 204
        assert len(_pending(world)) == 1
        assert _pending(world) <= {"A", "B"}

    def test_hard_deleted(self, client: APIClient, world: World) -> None:
        Project.objects.filter(pk=world["X"].pk).update(is_archived=True)
        r = client.delete(f"/api/v1/projects/{world['X'].pk}/?force=true")
        assert r.status_code == 204
        assert len(_pending(world)) == 1
        assert _pending(world) <= {"A", "B"}

    def test_split_away(self, world: World) -> None:
        split_program(
            program=world["program"],
            splits=[{"name": "Sub", "project_ids": [str(world["X"].pk)]}],
            actor=world["owner"],
        )
        pending = _pending(world)
        assert "X" in pending
        assert len(pending & {"A", "B"}) == 1

    def test_the_remaining_members_end_with_true_float(
        self, client: APIClient, world: World
    ) -> None:
        """The stored 40 days of float become zero once the requests are served."""
        _run_program_schedule(str(world["program"].pk))
        world["A1"].refresh_from_db()
        assert world["A1"].total_float > 0
        assert world["A1"].is_critical is False

        client.patch(f"/api/v1/projects/{world['X'].pk}/", {"program": None}, format="json")
        assert _pending(world) & {"A", "B"}
        _run_program_schedule(str(world["program"].pk))
        for name in ("A1", "B1"):
            world[name].refresh_from_db()
            assert world[name].total_float == 0
            assert world[name].is_critical is True

    def test_an_unlinked_program_queues_nobody_else(self, client: APIClient, world: World) -> None:
        """Without a link each member schedules itself, so a departure changes nothing."""
        world["link"].soft_delete()
        _clear()
        client.patch(f"/api/v1/projects/{world['X'].pk}/", {"program": None}, format="json")
        assert _pending(world) == {"X"}

    def test_a_draft_leaving_queues_nobody_else(self, client: APIClient, world: World) -> None:
        """A draft was never in the merged set, so the set did not change."""
        _project(world, "D", 90, lifecycle=ProjectLifecycle.DRAFT)
        _clear()
        client.patch(f"/api/v1/projects/{world['D'].pk}/", {"program": None}, format="json")
        assert _pending(world) == {"D"}
        _clear()
        soft_delete_project(world["D"], actor=world["owner"])
        assert _pending(world) == set()

    def test_an_edit_that_keeps_the_program_queues_only_itself(
        self, client: APIClient, world: World
    ) -> None:
        client.patch(f"/api/v1/projects/{world['X'].pk}/", {"name": "X renamed"}, format="json")
        assert _pending(world) == set()


@pytest.mark.django_db
class TestTheLastLinkGoes:
    """Every member falls back to its own pass, so every member is asked."""

    def test_link_deleted(self, client: APIClient, world: World) -> None:
        r = client.delete(f"/api/v1/dependencies/{world['link'].pk}/")
        assert r.status_code == 204
        assert _pending(world) == {"A", "B", "X"}

    def test_link_sent_back_to_pending(self, client: APIClient, world: World) -> None:
        """New terms from someone without a say on B put the link back to pending."""
        ProjectMembership.objects.filter(project=world["B"]).update(role=Role.VIEWER)
        r = client.patch(f"/api/v1/dependencies/{world['link'].pk}/", {"lag": 2}, format="json")
        assert r.status_code == 200, r.data
        world["link"].refresh_from_db()
        assert world["link"].pending_acceptance is True
        assert _pending(world) == {"A", "B", "X"}

    def test_link_end_deleted(self, client: APIClient, world: World) -> None:
        r = client.delete(f"/api/v1/tasks/{world['A1'].pk}/")
        assert r.status_code == 204
        assert _pending(world) == {"A", "B", "X"}

    def test_link_end_deleted_in_a_batch(self, client: APIClient, world: World) -> None:
        r = client.post(
            f"/api/v1/projects/{world['A'].pk}/tasks/bulk/",
            {"operations": [{"op": "delete", "id": str(world["A1"].pk)}]},
            format="json",
        )
        assert r.status_code in (200, 207), r.data
        assert _pending(world) == {"A", "B", "X"}

    def test_linked_phase_dissolved(self, client: APIClient, world: World) -> None:
        """Ungrouping deletes the wrapper row, and the wrapper's links go with it."""
        Task.objects.create(project=world["A"], name="A1.1", duration=3, wbs_path="1.1")
        _clear()
        r = client.post(
            f"/api/v1/projects/{world['A'].pk}/tasks/ungroup/",
            {"task_id": str(world["A1"].pk)},
            format="json",
        )
        assert r.status_code == 200, r.data
        world["link"].refresh_from_db()
        assert world["link"].is_deleted is True
        assert _pending(world) == {"A", "B", "X"}

    def test_pasted_rows_undone(self, world: World) -> None:
        """A pasted row can be linked before the paste is undone."""
        from trueppm_api.apps.projects.models import PasteManyOperation
        from trueppm_api.apps.projects.task_batch_services import undo_paste_many_operation

        operation = PasteManyOperation.objects.create(
            project=world["A"],
            created_task_versions={str(world["A1"].pk): world["A1"].server_version},
        )
        assert undo_paste_many_operation(operation)["deleted"] == 1
        assert _pending(world) == {"A", "B", "X"}

    def test_import_undone(self, world: World) -> None:
        """An imported row can be linked before the import is undone."""
        import base64

        from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
        from trueppm_api.apps.projects.task_batch_services import undo_import_fix_operation

        request = CsvImportRequest.objects.create(
            project=world["A"],
            filename="plan.csv",
            file_content_b64=base64.b64encode(b"x").decode("ascii"),
            status=CsvImportStatus.DONE,
            created_task_versions={str(world["A1"].pk): world["A1"].server_version},
        )
        assert undo_import_fix_operation(request)["deleted"] == 1
        assert _pending(world) == {"A", "B", "X"}

    def test_untouched_seeded_rows_deleted(self, client: APIClient, world: World) -> None:
        """A seeded row can be linked before a person deletes the untouched ones."""
        from trueppm_api.apps.projects.models import TaskSource

        seeded = Task(
            project=world["A"],
            name="Seeded",
            duration=3,
            short_id="S00001",
            server_version=1,
            source_kind=TaskSource.TEMPLATE,
            seeded_at=timezone.now(),
            wbs_path="2",
        )
        Task.objects.bulk_create([seeded])
        # The seeded row's link is the only one left, so deleting it ends the merged set.
        Dependency.objects.filter(pk=world["link"].pk).delete()
        Dependency.objects.create(
            predecessor=seeded,
            successor=world["B1"],
            dep_type="FS",
            lag=0,
            pending_acceptance=False,
            accepted_at=timezone.now(),
        )
        _clear()
        r = client.post(
            "/api/v1/tasks/delete-untouched-seeded/",
            {"project": str(world["A"].pk)},
            format="json",
        )
        assert r.status_code == 200, r.data
        assert r.data["deleted"] == 1
        assert _pending(world) == {"A", "B", "X"}

    def test_group_wrapper_unminted(self, client: APIClient, world: World) -> None:
        """The wrapper a group minted can be linked before the group is undone."""
        a2 = Task.objects.create(project=world["A"], name="A2", duration=2, wbs_path="2")
        r = client.post(
            f"/api/v1/projects/{world['A'].pk}/tasks/group/",
            {"task_ids": [str(world["A1"].pk), str(a2.pk)], "name": "Phase"},
            format="json",
        )
        assert r.status_code == 200, r.data
        wrapper = Task.objects.get(pk=r.json()["container"]["id"])
        # The wrapper's link is the only one left, so un-minting it ends the merged set.
        Dependency.objects.filter(pk=world["link"].pk).delete()
        Dependency.objects.create(
            predecessor=wrapper,
            successor=world["B1"],
            dep_type="FS",
            lag=0,
            pending_acceptance=False,
            accepted_at=timezone.now(),
        )
        _clear()
        u = client.post(
            f"/api/v1/structural-operations/{r.json()['operation_id']}/undo/", {}, format="json"
        )
        assert u.status_code == 200, u.data
        wrapper.refresh_from_db()
        assert wrapper.is_deleted is True
        assert _pending(world) == {"A", "B", "X"}

    def test_linked_project_trashed(self, world: World) -> None:
        soft_delete_project(world["A"], actor=world["owner"])
        _clear()
        cascade_project_soft_delete(str(world["A"].pk))
        assert _pending(world) == {"B", "X"}

    def test_linked_project_hard_deleted(self, world: World) -> None:
        hard_delete_projects([world["A"].pk])
        assert _pending(world) == {"B", "X"}

    def test_linked_projects_split_away_together(self, world: World) -> None:
        split_program(
            program=world["program"],
            splits=[{"name": "Sub", "project_ids": [str(world["A"].pk), str(world["B"].pk)]}],
            actor=world["owner"],
        )
        assert _pending(world) == {"A", "B", "X"}

    def test_a_draft_member_is_left_alone(self, client: APIClient, world: World) -> None:
        _project(world, "D", 5, lifecycle=ProjectLifecycle.DRAFT)
        _clear()
        client.delete(f"/api/v1/dependencies/{world['link'].pk}/")
        assert _pending(world) == {"A", "B", "X"}

    def test_the_third_member_ends_with_true_float(self, client: APIClient, world: World) -> None:
        """Y finishes early, so it carries float only while X sets the program finish."""
        _project(world, "Y", 5)
        _run_program_schedule(str(world["program"].pk))
        world["Y1"].refresh_from_db()
        assert world["Y1"].total_float > 0
        _clear()

        client.delete(f"/api/v1/dependencies/{world['link'].pk}/")
        assert "Y" in _pending(world)
        _run_schedule(str(world["Y"].pk))
        world["Y1"].refresh_from_db()
        assert world["Y1"].total_float == 0
        assert world["Y1"].is_critical is True


@pytest.mark.django_db
class TestAnotherLinkRemains:
    def test_the_ends_cover_the_other_members(self, client: APIClient, world: World) -> None:
        """Still one merged pass, and an end already starts it: no extra request."""
        _project(world, "Y", 5)
        _link(world, "A1", "Y1")
        _clear()
        client.delete(f"/api/v1/dependencies/{world['link'].pk}/")
        assert _pending(world) == {"A", "B"}


@pytest.mark.django_db
class TestALinkBetweenTwoDrafts:
    def test_accepting_it_asks_a_committed_member(self, client: APIClient, world: World) -> None:
        """Both ends schedule themselves, so neither can start the merged pass."""
        world["link"].soft_delete()
        Project.objects.filter(pk__in=[world["A"].pk, world["B"].pk]).update(
            lifecycle=ProjectLifecycle.DRAFT
        )
        pending_link = _link(world, "B1", "A1", accepted=False)
        _clear()
        r = client.post(f"/api/v1/dependencies/{pending_link.pk}/accept/")
        assert r.status_code == 200, r.data
        assert _pending(world) == {"A", "B", "X"}

    def test_creating_it_through_the_bulk_endpoint_asks_a_committed_member(
        self, client: APIClient, world: World
    ) -> None:
        """The batch path owes the same fan-out as ``POST /dependencies/``."""
        world["link"].soft_delete()
        Project.objects.filter(pk__in=[world["A"].pk, world["B"].pk]).update(
            lifecycle=ProjectLifecycle.DRAFT
        )
        _clear()
        r = client.post(
            f"/api/v1/projects/{world['A'].pk}/tasks/bulk/",
            {
                "operations": [
                    {"op": "update", "id": str(world["A1"].pk), "data": {"name": "A1 renamed"}}
                ],
                "dependencies": {
                    "created": [
                        {
                            "predecessor": str(world["A1"].pk),
                            "successor": str(world["B1"].pk),
                            "dep_type": "FS",
                            "lag": 0,
                        }
                    ]
                },
            },
            format="json",
        )
        assert r.status_code in (200, 207), r.data
        assert r.data["dependencies"]["applied"], r.data
        assert _pending(world) == {"A", "B", "X"}
