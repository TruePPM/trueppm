"""The MS Project export carries the committed schedule unless backlog is asked for."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.msproject.exporter import export_project_xml
from trueppm_api.apps.msproject.importer import import_project
from trueppm_api.apps.msproject.parser import parse_xml
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    Task,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.resources.models import Resource, TaskResource

pytestmark = pytest.mark.django_db

_MSP = "{http://schemas.microsoft.com/project}"


@pytest.fixture
def project() -> Project:
    return Project.objects.create(
        name="Scope", start_date=date(2026, 1, 5), calendar=Calendar.objects.create(name="Std")
    )


def _task(project: Project, name: str, path: str | None, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=2, wbs_path=path, **extra)


def _rows(project: Project, **kwargs: Any) -> dict[str, ET.Element]:
    """Exported task name -> its element, without the project summary row."""
    root = ET.fromstring(export_project_xml(str(project.pk), **kwargs))
    return {
        el.findtext(f"{_MSP}Name") or "": el
        for el in root.iter(f"{_MSP}Task")
        if el.findtext(f"{_MSP}UID") != "0"
    }


def _outline(project: Project, **kwargs: Any) -> dict[str, tuple[str | None, str | None]]:
    return {
        name: (el.findtext(f"{_MSP}OutlineNumber"), el.findtext(f"{_MSP}OutlineLevel"))
        for name, el in _rows(project, **kwargs).items()
    }


def test_default_export_matches_the_committed_set(project: Project) -> None:
    _task(project, "Work", "1")
    _task(project, "Card", "2", status=TaskStatus.BACKLOG)
    _task(project, "Epic", "3", type=TaskType.EPIC)
    _task(project, "Weekly", None, is_recurring=True)
    _task(project, "Gone", "4", is_deleted=True)

    committed = set(Task.committed.filter(project=project).values_list("name", flat=True))
    assert set(_rows(project)) == committed == {"Work"}


def test_opt_in_adds_backlog_and_epics_but_never_recurring(project: Project) -> None:
    _task(project, "Work", "1")
    _task(project, "Card", "2", status=TaskStatus.BACKLOG)
    _task(project, "Epic", "3", type=TaskType.EPIC)
    _task(project, "Weekly", None, is_recurring=True)

    assert set(_rows(project, include_backlog=True)) == {"Work", "Card", "Epic"}


def test_stories_of_a_left_out_epic_do_not_land_under_the_row_before_it(
    project: Project,
) -> None:
    _task(project, "Phase", "1")
    _task(project, "Design", "1.1")
    _task(project, "Epic", "2", type=TaskType.EPIC)
    _task(project, "Story A", "2.1")
    _task(project, "Story B", "2.2")
    _task(project, "Step", "2.2.1")
    _task(project, "Close", "3")

    assert _outline(project) == {
        "Phase": ("1", "1"),
        "Design": ("1.1", "2"),
        "Story A": ("2", "1"),
        "Story B": ("3", "1"),
        "Step": ("3.1", "2"),
        "Close": ("4", "1"),
    }
    # With the epic in the file nothing is orphaned, so the stored paths are kept.
    assert _outline(project, include_backlog=True)["Step"] == ("2.2.1", "3")


def test_renumbering_keeps_numeric_order_past_ten_siblings(project: Project) -> None:
    _task(project, "Epic", "1", type=TaskType.EPIC)
    for n in range(1, 12):
        _task(project, f"S{n}", f"1.{n}")
    assert [v[0] for v in _outline(project).values()] == [str(n) for n in range(1, 12)]


def test_a_gap_alone_does_not_renumber(project: Project) -> None:
    _task(project, "First", "1")
    _task(project, "Card", "2", status=TaskStatus.BACKLOG)
    _task(project, "Last", "3")
    assert _outline(project) == {"First": ("1", "1"), "Last": ("3", "1")}


def test_a_parent_whose_children_are_all_backlog_exports_as_a_plain_task(
    project: Project,
) -> None:
    _task(
        project,
        "Parent",
        "1",
        optimistic_duration=1,
        most_likely_duration=2,
        pessimistic_duration=4,
    )
    _task(project, "Card", "1.1", status=TaskStatus.BACKLOG)

    row = _rows(project)["Parent"]
    assert row.findtext(f"{_MSP}Duration") == "PT16H0M0S"
    # Only a leaf carries three-point values, which is how the forecast samples it too.
    assert row.find(f"{_MSP}ExtendedAttribute") is not None
    assert _rows(project, include_backlog=True)["Parent"].find(f"{_MSP}ExtendedAttribute") is None


def test_links_and_assignments_to_left_out_rows_are_dropped(project: Project) -> None:
    work = _task(project, "Work", "1")
    card = _task(project, "Card", "2", status=TaskStatus.BACKLOG)
    after = _task(project, "After", "3")
    Dependency.objects.create(predecessor=work, successor=card)
    Dependency.objects.create(predecessor=card, successor=after)
    Dependency.objects.create(predecessor=work, successor=after)
    TaskResource.objects.create(task=work, resource=Resource.objects.create(name="Ana"))
    TaskResource.objects.create(task=card, resource=Resource.objects.create(name="Ben"))

    root = ET.fromstring(export_project_xml(str(project.pk)))
    uids = {el.findtext(f"{_MSP}UID") for el in root.iter(f"{_MSP}Task")}
    links = [el.findtext(f"{_MSP}PredecessorUID") for el in root.iter(f"{_MSP}PredecessorLink")]
    assert links == ["1"]
    assert set(links) <= uids
    names = [el.findtext(f"{_MSP}Name") for el in root.iter(f"{_MSP}Resource")]
    assert names == ["Ana"]
    assert len(list(root.iter(f"{_MSP}Assignment"))) == 1


def test_round_trip_of_an_orphaned_outline_keeps_the_tree(project: Project) -> None:
    _task(project, "Phase", "1")
    _task(project, "Epic", "2", type=TaskType.EPIC)
    _task(project, "Story", "2.1")
    _task(project, "Step", "2.1.1")
    target = Project.objects.create(name="Copy", start_date=date(2026, 1, 5))

    import_project(str(target.pk), parse_xml(export_project_xml(str(project.pk))))

    paths = dict(Task.objects.filter(project=target).values_list("name", "wbs_path"))
    assert paths == {"Phase": "1", "Story": "2", "Step": "2.1"}


class TestQueryParameter:
    @pytest.fixture
    def client(self, project: Project) -> APIClient:
        user = get_user_model().objects.create_user(username="scope_viewer", password="pw")
        ProjectMembership.objects.create(project=project, user=user, role=Role.VIEWER)
        client = APIClient()
        client.force_authenticate(user=user)
        return client

    def _get(self, client: APIClient, project: Project, query: str = "") -> Any:
        return client.get(f"/api/v1/projects/{project.pk}/export/msproject.xml{query}")

    def test_backlog_is_written_only_on_request(self, client: APIClient, project: Project) -> None:
        _task(project, "Card", "1", status=TaskStatus.BACKLOG)
        assert b"Card" not in self._get(client, project).content
        assert b"Card" not in self._get(client, project, "?include_backlog=false").content
        assert b"Card" in self._get(client, project, "?include_backlog=true").content

    @pytest.mark.parametrize("value", ["1", "yes", "True", ""])
    def test_any_other_value_is_refused(
        self, client: APIClient, project: Project, value: str
    ) -> None:
        response = self._get(client, project, f"?include_backlog={value}")
        assert response.status_code == 400
        assert "include_backlog" in response.json()
