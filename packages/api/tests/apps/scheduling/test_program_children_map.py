"""The merged program graph builds its WBS map through the indexed builder.

``_merge_children_map`` used to find each task's parent with a scan over every task
of the project. This pins the indexed replacement to that loop's output on a program
whose members reuse the same WBS paths (paths are unique only within a project) and
carry orphan paths, and shows the merged map holds no cross-project parenthood.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from trueppm_api.apps.projects.models import Calendar, Program, Project, Task
from trueppm_api.apps.projects.program_schedule import _schedulable_tasks, gather_program_schedule

PATHS = ["1", "1.1", "1.2", "1.2.1", "2", "2.1", "9.9.9", "5.1"]  # last two: no parent


def _reference(db_tasks: list[Any], children_map: dict[str, list[str]]) -> None:
    """The removed per-task scan, verbatim, as the equality oracle."""
    for t in db_tasks:
        if not t.wbs_path:
            continue
        parent_path = str(t.wbs_path).rsplit(".", 1)
        if len(parent_path) < 2:
            continue
        for candidate in db_tasks:
            if candidate.wbs_path and str(candidate.wbs_path) == parent_path[0]:
                children_map.setdefault(str(candidate.id), []).append(str(t.id))
                break


@pytest.mark.django_db
def test_merged_children_map_matches_the_scan_with_duplicate_paths_across_projects() -> None:
    cal = Calendar.objects.create(name="Std")
    program = Program.objects.create(name="Prog")
    projects = [
        Project.objects.create(name=n, start_date=date(2030, 3, 4), calendar=cal, program=program)
        for n in ("A", "B")
    ]
    for project in projects:
        for path in PATHS:
            Task.objects.create(
                project=project, name=f"{project.name}{path}", duration=1, wbs_path=path
            )

    graph = gather_program_schedule(program)

    expected: dict[str, list[str]] = {}
    for project in projects:
        _reference(list(_schedulable_tasks(project)), expected)
    assert graph.children_map == expected
    assert expected, "the fixture must exercise real parenthood"
    by_id = graph.db_task_by_id
    for parent_id, child_ids in graph.children_map.items():
        project_ids = {by_id[parent_id].project_id, *(by_id[c].project_id for c in child_ids)}
        assert len(project_ids) == 1, "a parent and its children share one project"
    orphans = {str(t.id) for t in by_id.values() if str(t.wbs_path) in ("9.9.9", "5.1")}
    assert orphans.isdisjoint({c for kids in graph.children_map.values() for c in kids})
