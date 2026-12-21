"""Task-child sync collections seek on a denormalized ``sync_project`` (#4098).

The project pull used to scope six collections through a join on the owning task
(``task__project`` / ``predecessor__project`` / ``source__project``), so a poll that
changed nothing still probed every task in the project. These tests pin the three
things the fix rests on: the pull's real queries seek the new
``(sync_project, sync_seq, id)`` indexes, every write path stamps the column from
the owning task (and nowhere else), and the migration backfill derives it the same
way.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.integrations.backfill import (
    frozen_backfill_sync_project as integrations_backfill,
)
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects.backfill import frozen_backfill_sync_project
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    SuggestionState,
    Task,
    TaskRecurrenceRule,
    TaskRelation,
    TaskSuggestedAssignee,
)
from trueppm_api.apps.timetracking.backfill import (
    frozen_backfill_sync_project as timetracking_backfill,
)
from trueppm_api.apps.timetracking.models import TimeEntry

User = get_user_model()

#: collection model -> the composite index its project pull must seek.
_INDEXES = {
    TaskSuggestedAssignee: "tsa_proj_syncseq_idx",
    TaskLink: "tasklink_proj_syncseq_idx",
    TaskRecurrenceRule: "trr_proj_syncseq_idx",
    TimeEntry: "timeentry_proj_syncseq_idx",
    Dependency: "dep_proj_syncseq_idx",
    TaskRelation: "taskrel_proj_syncseq_idx",
}

#: collection model -> its key in the pull's ``changes`` map.
_NAMES = {
    TaskLink: "task_links",
    TaskSuggestedAssignee: "task_suggested_assignees",
    TaskRecurrenceRule: "task_recurrence_rules",
    TimeEntry: "time_entries",
    Dependency: "dependencies",
    TaskRelation: "task_relations",
}


def _project(name: str) -> Project:
    return Project.objects.create(
        name=name, start_date=date(2026, 1, 1), calendar=Calendar.objects.create(name=name)
    )


@pytest.fixture
def world(db: object):
    user = User.objects.create_user(username="denorm", password="pw")
    project = _project("A")
    other = _project("B")
    for p in (project, other):
        ProjectMembership.objects.create(project=p, user=user, role=Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=user)
    return user, project, other, client


def _children(user, project: Project) -> dict[type, object]:
    t1 = Task.objects.create(project=project, name="One", duration=1)
    t2 = Task.objects.create(project=project, name="Two", duration=1)
    return {
        TaskLink: TaskLink.objects.create(task=t1, url="https://x.test/a", provider="gitlab"),
        TaskSuggestedAssignee: TaskSuggestedAssignee.objects.create(
            task=t1, suggested_user=user, suggested_by=user, state=SuggestionState.PENDING
        ),
        TaskRecurrenceRule: TaskRecurrenceRule.objects.create(task=t1),
        TimeEntry: TimeEntry.objects.create(
            task=t1, user=user, minutes=30, entry_date=date(2026, 1, 5)
        ),
        Dependency: Dependency.objects.create(predecessor=t1, successor=t2),
        TaskRelation: TaskRelation.objects.create(source=t2, target=t1),
    }


def _pull(client: APIClient, project: Project, since: int) -> dict:
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": str(since)})
    assert resp.status_code == 200, resp.content
    return resp.data


@pytest.mark.django_db
def test_every_write_stamps_sync_project_from_the_owning_task(world) -> None:
    user, project, _other, _client = world
    for model, row in _children(user, project).items():
        row.refresh_from_db()
        assert row.sync_project_id == project.pk, model.__name__


@pytest.mark.django_db
def test_incremental_pull_seeks_the_project_index_for_every_child_collection(world) -> None:
    """The real pull queries, re-planned with seq scans and sorts priced out, seek
    each collection's ``(sync_project, sync_seq, id)`` index on an index condition
    naming ``sync_project_id``. The pre-#4098 join shape has no such index to seek:
    it would scan the child's ``task_id`` index once per project task."""
    user, project, other, client = world
    _children(user, project)
    # Rows in a second project must not change the plan, or the pull's result.
    _children(user, other)
    since = int(_pull(client, project, 0)["timestamp"])

    with CaptureQueriesContext(connection) as ctx:
        changes = _pull(client, project, since)["changes"]
    # A no-change poll returns nothing for any task-child collection.
    for name in _NAMES.values():
        assert not any(changes[name].values()), name

    for model, index in _INDEXES.items():
        table = model._meta.db_table
        sqls = [
            q["sql"]
            for q in ctx.captured_queries
            if f'FROM "{table}"' in q["sql"] and '"sync_seq" >' in q["sql"]
        ]
        assert sqls, f"no pull query against {table}"
        for sql in sqls:
            with connection.cursor() as cur:
                cur.execute("SET LOCAL enable_seqscan = off")
                cur.execute("SET LOCAL enable_bitmapscan = off")
                cur.execute("SET LOCAL enable_sort = off")
                cur.execute(f"EXPLAIN {sql}")
                plan = "\n".join(r[0] for r in cur.fetchall())
            scan_lines = [line for line in plan.splitlines() if f"using {index} on {table}" in line]
            assert scan_lines, (table, plan)
            # The driving condition is the project column, not a join on task.
            assert "sync_project_id = " in plan.replace('"', ""), (table, plan)
            assert "Sort" not in plan, (table, plan)


@pytest.mark.django_db
def test_pull_delivers_only_the_requested_projects_children(world) -> None:
    user, project, other, client = world
    mine = _children(user, project)
    theirs = _children(user, other)
    changes = _pull(client, project, 0)["changes"]
    for model, name in _NAMES.items():
        # A cold pull reports every row under ``updated`` (WatermelonDB upsert).
        ids = {str(r["id"]) for r in changes[name]["created"] + changes[name]["updated"]}
        assert str(mine[model].pk) in ids, name
        assert str(theirs[model].pk) not in ids, name


@pytest.mark.django_db
def test_caller_supplied_sync_project_is_overwritten(world) -> None:
    """The column is derived, never trusted: a row aimed at another project lands
    in its task's project, so no write path can plant a row in a foreign pull."""
    _user, project, other, _client = world
    task = Task.objects.create(project=project, name="T", duration=1)
    link = TaskLink(task=task, url="https://x.test/b", provider="gitlab", sync_project=other)
    link.save()
    link.refresh_from_db()
    assert link.sync_project_id == project.pk


@pytest.mark.django_db
def test_moving_a_time_entry_to_another_projects_task_moves_sync_project(world) -> None:
    user, project, other, _client = world
    entry = TimeEntry.objects.create(
        task=Task.objects.create(project=project, name="T", duration=1),
        user=user,
        minutes=15,
        entry_date=date(2026, 1, 6),
    )
    entry.task = Task.objects.create(project=other, name="U", duration=1)
    entry.save(update_fields=["task"])
    entry.refresh_from_db()
    assert entry.sync_project_id == other.pk


@pytest.mark.django_db
def test_bulk_create_stamps_sync_project_without_the_caller_setting_it(world) -> None:
    """``bulk_create`` skips ``save()``; the default manager fills the column so
    the importers and templates that build edges in bulk cannot forget it."""
    _user, project, other, _client = world
    a = Task.objects.create(project=project, name="A", duration=1)
    b = Task.objects.create(project=project, name="B", duration=1)
    x = Task.objects.create(project=other, name="X", duration=1)
    # Bare ids (no cached instance) exercise the batched lookup; the second edge
    # passes them as strings, as the MS Project importer does.
    edges = Dependency.objects.bulk_create(
        [
            Dependency(predecessor_id=a.pk, successor_id=b.pk, server_version=1),
            Dependency(predecessor_id=str(x.pk), successor_id=str(a.pk), server_version=1),
        ]
    )
    stamped = dict(
        Dependency.objects.filter(pk__in=[e.pk for e in edges]).values_list(
            "predecessor_id", "sync_project_id"
        )
    )
    assert stamped == {a.pk: project.pk, x.pk: other.pk}


def _drop_not_null(model) -> None:
    # Transactional DDL: rolled back with the test, like the rows.
    with connection.cursor() as cur:
        # Flush the deferred FK checks the fixture's INSERTs queued; PostgreSQL
        # refuses an ALTER TABLE while trigger events are pending on the table.
        cur.execute("SET CONSTRAINTS ALL IMMEDIATE")
        cur.execute(
            f'ALTER TABLE "{model._meta.db_table}" ALTER COLUMN sync_project_id DROP NOT NULL'
        )


@pytest.mark.django_db
def test_backfill_derives_sync_project_from_the_owning_task(world) -> None:
    """The frozen migration helpers copy each row's owning project, including a
    cross-project edge (predecessor's project) and an entry moved between tasks."""
    user, project, other, _client = world
    rows = _children(user, project)
    # A cross-project edge belongs to its predecessor's project.
    x = Task.objects.create(project=other, name="X", duration=1)
    cross = Dependency.objects.create(predecessor=x, successor=rows[Dependency].successor)
    # An entry moved to a task in another project follows that task.
    moved = TimeEntry.objects.create(
        task=Task.objects.create(project=project, name="M", duration=1),
        user=user,
        minutes=5,
        entry_date=date(2026, 1, 7),
    )
    TimeEntry.objects.filter(pk=moved.pk).update(task=x)

    helpers = {
        TaskLink: integrations_backfill,
        TimeEntry: timetracking_backfill,
    }
    sources = {Dependency: "predecessor", TaskRelation: "source"}
    for model in _INDEXES:
        _drop_not_null(model)
        model.objects.update(sync_project=None)
        helper = helpers.get(model, frozen_backfill_sync_project)
        assert helper(model, Task, sources.get(model, "task")) >= 1, model.__name__
        assert not model.objects.filter(sync_project__isnull=True).exists(), model.__name__

    for model, row in rows.items():
        row.refresh_from_db()
        assert row.sync_project_id == project.pk, model.__name__
    cross.refresh_from_db()
    assert cross.sync_project_id == other.pk
    moved.refresh_from_db()
    assert moved.sync_project_id == other.pk


_PRE_SYNC_PROJECT = [
    ("projects", "0197_label_clamp_negative_position"),
    ("integrations", "0017_tombstone_deleted_at"),
    ("timetracking", "0006_timesheet_review"),
]


def _unapply_to(targets: list[tuple[str, str]]) -> None:
    """Roll the schema back to ``targets``, one migration at a time.

    ``MigrationExecutor.migrate(targets)`` would do this in one call, but its
    backward path first walks the whole forward plan and re-renders the full model
    state after every operation of every applied migration between the first and
    the last one it unapplies: about 65 unrelated migrations here, for 7 that are
    actually rolled back. That walk was 12 s of this test's 16 s locally, and the
    test's CI baseline is 47.9 s against the 180 s per-test timeout, whose
    thread-method kill takes the whole xdist worker down with no traceback. Each
    migration's reverse needs only the
    state of its own dependencies, which ``loader.project_state`` builds without
    rendering, so this costs one render per rolled-back migration. The reverse
    plan order (dependents first) is still Django's own.
    """
    executor = MigrationExecutor(connection)
    for migration, backwards in executor.migration_plan(targets):
        assert backwards, f"{migration} is a forward step; targets must be applied"
        state = executor.loader.project_state((migration.app_label, migration.name), at_end=False)
        executor.unapply_migration(state, migration)


@pytest.mark.django_db(transaction=True)
def test_migrations_backfill_sync_project_over_populated_tables() -> None:
    """The three upgrade migrations fill and then require ``sync_project`` on live rows.

    Rolls the schema back to the revisions before #4098 with rows in all six tables
    (including a cross-project dependency edge and a time entry on a task of the
    other project), then migrates forward. Asserts the outcome through the models,
    not the migration modules: every row's ``sync_project`` is its owning task's
    project, and the column is NOT NULL (nullable on time entries after
    ``timetracking.0008``, which the forward migration also runs).
    """
    user = User.objects.create_user(username="migrate-rows", password="pw")
    a, b = _project("A"), _project("B")
    kids = _children(user, a)
    other_task = Task.objects.create(project=b, name="Other", duration=1)
    a_task = Task.objects.get(project=a, name="One")
    cross = Dependency.objects.create(predecessor=other_task, successor=a_task)
    moved = TimeEntry.objects.create(
        task=other_task, user=user, minutes=15, entry_date=date(2026, 1, 6)
    )
    expected = {
        (model, obj.pk): proj.pk
        for model, obj, proj in [(m, o, a) for m, o in kids.items()]
        + [(Dependency, cross, b), (TimeEntry, moved, b)]
    }

    try:
        _unapply_to(_PRE_SYNC_PROJECT)
        with connection.cursor() as cur:
            for model in expected_models(expected):
                cols = [
                    c.name
                    for c in connection.introspection.get_table_description(
                        cur, model._meta.db_table
                    )
                ]
                assert "sync_project_id" not in cols
    finally:
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())

    # ``timetracking.0008`` (#5243) relaxes the time-entry column again: a task-less
    # non-project entry has no owning project. Every other table keeps it NOT NULL.
    for (model, pk), project_pk in expected.items():
        assert model.objects.get(pk=pk).sync_project_id == project_pk
        field = model._meta.get_field("sync_project")
        assert field.null is (model is TimeEntry), model.__name__
    with connection.cursor() as cur:
        for model in expected_models(expected):
            nullable = {
                c.name: c.null_ok
                for c in connection.introspection.get_table_description(cur, model._meta.db_table)
            }
            assert nullable["sync_project_id"] is (model is TimeEntry), model.__name__


def expected_models(expected: dict) -> set[type]:
    return {model for model, _ in expected}
