"""Matching a Jira issue to a task (ADR-1813 §2, #5673)."""

from __future__ import annotations

import base64
from datetime import timedelta
from typing import Any

import pytest

from tests.apps.jiraimport.fixtures import CHAIN_EXPORT
from tests.apps.timetracking.external_helpers import link, pull, worklog
from tests.apps.timetracking.report_helpers import MONDAY, person, project, session, task
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.jiraimport.models import JiraImportRequest, JiraImportStatus
from trueppm_api.apps.jiraimport.parser import parse_jira_xml
from trueppm_api.apps.jiraimport.tasks import import_jira
from trueppm_api.apps.msproject.importer import import_project
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.inbound_sync import upsert_inbound_task
from trueppm_api.apps.projects.models import (
    ApiToken,
    InboundTaskLink,
    Project,
    Task,
    TaskStatus,
)
from trueppm_api.apps.timetracking.external_match import matched_tasks
from trueppm_api.apps.timetracking.models import ExternalTimeEntry, SubmittedExternalTime
from trueppm_api.apps.timetracking.review import submit_week

pytestmark = pytest.mark.django_db

KEY = "PROJ-1"


@pytest.fixture
def me() -> Any:
    return person("aisha")


@pytest.fixture
def plan(me: Any) -> Project:
    return project("Riverside", me)


def _import(on: Project) -> dict[str, Any]:
    """The Jira import's own task, from its queued request."""
    content = base64.b64encode(CHAIN_EXPORT).decode()
    request = JiraImportRequest.objects.create(
        project=on,
        file_content_b64=content,
        filename="export.xml",
        status=JiraImportStatus.DISPATCHED,
    )
    return dict(
        import_jira.apply(
            kwargs={
                "project_id": str(on.pk),
                "file_content_b64": content,
                "filename": "export.xml",
                "import_request_id": str(request.pk),
            }
        ).get()
    )


def _push(on: Project, by: Any, **payload: Any) -> Any:
    raw = f"{TOKEN_PREFIX}{'0' * 64}"
    token, _ = ApiToken.objects.get_or_create(
        token_hash=sha256_hex(raw),
        defaults={
            "name": "t",
            "project": on,
            "token_prefix": raw[:8],
            "created_by": by,
        },
    )
    return upsert_inbound_task(
        project=on,
        token=token,
        payload={"source": "jira", "external_id": KEY, **payload},
        source_ip=None,
    )


def _matched(user: Any) -> Any:
    return ExternalTimeEntry.objects.get(user=user).task_id


def _live_links(on: Project) -> dict[str, Any]:
    return dict(
        InboundTaskLink.objects.filter(project=on, is_deleted=False).values_list(
            "external_id", "task_id"
        )
    )


# --- links ------------------------------------------------------------------------


def test_import_writes_links(me: Any, plan: Project) -> None:
    _import(plan)

    names = {
        row.external_id: (row.source, row.task.name, row.server_version)
        for row in InboundTaskLink.objects.filter(project=plan).select_related("task")
    }
    assert names == {
        "PROJ-1": ("jira", "Design the schema", 1),
        "PROJ-2": ("jira", "Build the API", 1),
        "PROJ-3": ("jira", "Ship it", 1),
    }
    pull(me, worklog(1, KEY))
    assert _matched(me) == _live_links(plan)[KEY]


def test_only_an_import_that_names_its_source_writes_links(plan: Project) -> None:
    import_project(str(plan.pk), parse_jira_xml(CHAIN_EXPORT))
    assert not InboundTaskLink.objects.exists()


def test_push_after_import_updates_the_task(me: Any, plan: Project) -> None:
    _import(plan)
    imported = Task.objects.get(project=plan, name="Design the schema")

    result = _push(plan, me, name="Design the schema v2", status="in progress")

    assert (result.created, result.task.pk) == (False, imported.pk)
    imported.refresh_from_db()
    assert (imported.name, imported.status) == ("Design the schema v2", TaskStatus.IN_PROGRESS)
    assert imported.duration == 1
    assert Task.objects.filter(project=plan).count() == 3


def test_push_without_a_status_leaves_the_task_in_the_schedule(me: Any, plan: Project) -> None:
    """The backlog is the default for a new task, and takes an existing one out of the plan."""
    _import(plan)
    assert _push(plan, me, name="Renamed").task.status == TaskStatus.NOT_STARTED


def test_importing_again_keeps_the_first_link_and_says_so(plan: Project) -> None:
    _import(plan)
    first = _live_links(plan)

    summary = _import(plan)

    assert Task.objects.filter(project=plan).count() == 6
    assert _live_links(plan) == first
    assert any(note.startswith("3 imported issue(s) already had") for note in summary["warnings"])


def test_importing_again_after_deleting_the_first_try_links_the_new_tasks(
    me: Any, plan: Project
) -> None:
    _import(plan)
    old = Task.objects.get(project=plan, name="Design the schema")
    old.soft_delete()

    _import(plan)

    new = Task.objects.get(project=plan, name="Design the schema", is_deleted=False)
    assert _live_links(plan)[KEY] == new.pk != old.pk
    pull(me, worklog(1, KEY))
    assert _matched(me) == new.pk


# --- matching ---------------------------------------------------------------------


def test_two_projects_is_unmatched(me: Any, plan: Project) -> None:
    one = task(plan)
    link(one, KEY)
    pull(me, worklog(1, KEY))
    assert _matched(me) == one.pk

    other = task(project("Annex", me))
    link(other, KEY)
    pull(me, worklog(1, KEY))
    assert _matched(me) is None


def test_a_link_in_a_project_of_others_changes_nothing(me: Any, plan: Project) -> None:
    mine = task(plan)
    link(mine, KEY)
    link(task(project("Theirs", person("ben"))), KEY)
    pull(me, worklog(1, KEY))
    assert _matched(me) == mine.pk


def test_losing_access_unmatches(me: Any, plan: Project) -> None:
    link(task(plan), KEY)
    pull(me, worklog(1, KEY))
    assert _matched(me) is not None

    ProjectMembership.objects.get(user=me).soft_delete()
    # A read that brings nothing new for the row still matches it again.
    pull(me, week=MONDAY - timedelta(days=7))
    assert _matched(me) is None


def test_viewer_is_not_matched(me: Any, plan: Project) -> None:
    link(task(plan), KEY)
    ProjectMembership.objects.filter(user=me).update(role=Role.VIEWER)
    pull(me, worklog(1, KEY))
    assert _matched(me) is None


@pytest.mark.parametrize("why", ["source", "link", "task", "project", "key"])
def test_what_is_not_a_match(me: Any, plan: Project, why: str) -> None:
    work = task(plan)
    found = link(work, "proj-1" if why == "key" else KEY, "linear" if why == "source" else "jira")
    if why == "link":
        found.soft_delete()
    elif why == "task":
        work.soft_delete()
    elif why == "project":
        plan.soft_delete()
    pull(me, worklog(1, KEY))
    assert _matched(me) is None


def test_submitting_matches_again_first(me: Any, plan: Project) -> None:
    """A link that arrived after the last read is in the copy the reviewer gets."""
    pull(me, worklog(1, KEY))
    work = task(plan)
    link(work, KEY)
    resp = session(me).post(f"/api/v1/me/timesheets/{MONDAY.isoformat()}/submit/")
    assert resp.status_code == 200, resp.data
    copy = SubmittedExternalTime.objects.get()
    assert (copy.task_id, copy.project_id) == (work.pk, plan.pk)
    assert _matched(me) == work.pk


def test_submitted_hours_keep_their_project_when_access_ends(me: Any, plan: Project) -> None:
    link(task(plan), KEY)
    pull(me, worklog(1, KEY))
    submit_week(user=me, week_start=MONDAY)
    ProjectMembership.objects.get(user=me).soft_delete()
    pull(me, worklog(1, KEY))
    assert SubmittedExternalTime.objects.get().project_id == plan.pk


def test_matching_is_one_query_for_any_number_of_keys(
    me: Any, plan: Project, django_assert_num_queries: Any
) -> None:
    keys = [f"PROJ-{n}" for n in range(1, 30)]
    for key in keys:
        link(task(plan, name=key), key)
    with django_assert_num_queries(1):
        assert len(matched_tasks(user_id=me.pk, source="jira", keys=keys)) == 29
    with django_assert_num_queries(0):
        assert matched_tasks(user_id=me.pk, source="jira", keys=[]) == {}
