"""``GET /projects/{id}/baselines/{baseline_id}/variance/`` (ADR-1485 D3/D10, #5129)."""

from __future__ import annotations

import secrets
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Baseline,
    BaselineTask,
    Calendar,
    CalendarException,
    Dependency,
    Project,
    Task,
    format_qualified_task_ref,
)

User = get_user_model()

MON = date(2026, 3, 2)


def _d(offset: int) -> date:
    """``MON`` + ``offset`` calendar days."""
    return MON + timedelta(days=offset)


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(
        name="Variance", start_date=MON, status_date=MON, calendar=calendar
    )


def _client(project: Project, role: int | None = Role.VIEWER) -> APIClient:
    user = User.objects.create_user(username=f"u-{role}", password="pw")
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _task(project: Project, name: str, start: date, finish: date, **extra: Any) -> Task:
    extra.setdefault("duration", 5)
    return Task.objects.create(
        project=project,
        name=name,
        early_start=start,
        early_finish=finish,
        scheduled_start=start,
        **extra,
    )


def _snap(baseline: Baseline, task: Task, start: date | None, finish: date | None) -> None:
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=task.pk,
        task_name=task.name,
        start=start,
        finish=finish,
        finish_at_day_start=False,
        duration=task.duration,
    )


@pytest.fixture
def baseline(project: Project) -> Baseline:
    return Baseline.objects.create(project=project, name="v1", has_cpm_dates=True)


def _url(project: Project, baseline: Baseline, query: str = "") -> str:
    return f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/{query}"


def _rows(response: Any) -> dict[str, dict[str, Any]]:
    return {row["task_name"]: row for row in response.data["results"]}


@pytest.fixture
def chain(project: Project, baseline: Baseline) -> tuple[Task, Task]:
    """A (5d from Monday) then B (2d), stored exactly as the CPM pass would.

    The baseline had B on Thu 3/5 - Fri 3/6; it now runs Mon 3/9 - Tue 3/10.
    """
    a = _task(project, "A", _d(0), _d(4))
    b = _task(project, "B", _d(7), _d(8), duration=2)
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS", lag=0)
    _snap(baseline, a, _d(0), _d(4))
    _snap(baseline, b, _d(3), _d(4))
    return a, b


def test_late_is_positive_and_counted_in_working_days(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    response = _client(project).get(_url(project, baseline))

    assert response.status_code == 200, response.data
    rows = _rows(response)
    assert list(rows) == ["B"]  # A has not moved, so min_days=1 hides it
    # Fri -> Tue is 4 calendar days and 2 working days.
    assert rows["B"]["finish_delta_working_days"] == 2
    # Thu -> Mon: Thu and Fri.
    assert rows["B"]["start_delta_working_days"] == 2
    assert response.data["added"] == 0
    assert response.data["removed"] == 0
    assert response.data["min_days"] == 1
    assert response.data["baseline_id"] == str(baseline.pk)


def test_early_is_negative(project: Project, baseline: Baseline) -> None:
    task = _task(project, "Early", _d(3), _d(4), duration=2)
    _snap(baseline, task, _d(7), _d(8))

    row = _rows(_client(project).get(_url(project, baseline)))["Early"]

    assert row["start_delta_working_days"] == -2
    assert row["finish_delta_working_days"] == -2


def test_a_calendar_holiday_is_not_a_day_of_slip(project: Project, baseline: Baseline) -> None:
    CalendarException.objects.create(calendar=project.calendar, exc_start=_d(7), exc_end=_d(7))
    task = _task(project, "Holiday", _d(8), _d(8), duration=1)
    _snap(baseline, task, _d(4), _d(4))

    row = _rows(_client(project).get(_url(project, baseline)))["Holiday"]

    assert row["finish_delta_working_days"] == 1


def test_a_milestone_that_only_hops_the_weekend_has_not_moved(
    project: Project, baseline: Baseline
) -> None:
    gate = _task(
        project, "Gate", _d(7), _d(7), duration=0, is_milestone=True, milestone_at_day_end=False
    )
    _snap(baseline, gate, _d(4), _d(4))

    response = _client(project).get(_url(project, baseline, "?min_days=0"))

    row = _rows(response)["Gate"]
    assert (row["start_delta_working_days"], row["finish_delta_working_days"]) == (0, 0)


def test_min_days_filters_and_zero_lists_every_compared_task(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    client = _client(project)

    assert list(_rows(client.get(_url(project, baseline, "?min_days=0")))) == ["B", "A"]
    assert list(_rows(client.get(_url(project, baseline, "?min_days=2")))) == ["B"]
    assert client.get(_url(project, baseline, "?min_days=3")).data["count"] == 0


@pytest.mark.parametrize("value", ["-1", "x", "1.5"])
def test_bad_min_days_is_400(project: Project, baseline: Baseline, value: str) -> None:
    response = _client(project).get(_url(project, baseline, f"?min_days={value}"))

    assert response.status_code == 400


def test_added_and_removed_are_counted(project: Project, baseline: Baseline) -> None:
    gone = _task(project, "Removed", _d(0), _d(4))
    _snap(baseline, gone, _d(0), _d(4))
    gone.soft_delete()
    _task(project, "Added", _d(0), _d(4))

    response = _client(project).get(_url(project, baseline, "?min_days=0"))

    assert (response.data["added"], response.data["removed"]) == (1, 1)
    assert response.data["results"] == []


def test_paginates_with_the_latest_slip_first(project: Project, baseline: Baseline) -> None:
    for i in range(52):
        task = _task(project, f"T{i:02d}", _d(7), _d(7), duration=1)
        _snap(baseline, task, _d(4), _d(4))
    # Worst is driven by a task added since the baseline, so its finish has a cause.
    feeder = _task(project, "Feeder", _d(0), _d(11), duration=10)
    worst = _task(project, "Worst", _d(14), _d(14), duration=1)
    Dependency.objects.create(predecessor=feeder, successor=worst, dep_type="FS", lag=0)
    _snap(baseline, worst, _d(4), _d(4))
    client = _client(project)

    first = client.get(_url(project, baseline))
    second = client.get(_url(project, baseline, "?page=2"))

    assert first.data["count"] == 53
    assert len(first.data["results"]) == 50
    assert first.data["next"] and first.data["previous"] is None
    assert first.data["results"][0]["task_name"] == "Worst"
    assert len(second.data["results"]) == 3


def test_query_count_does_not_grow_with_rows(project: Project, baseline: Baseline) -> None:
    client = _client(project)

    def add(prefix: str, n: int) -> None:
        for i in range(n):
            task = _task(project, f"{prefix}{i}", _d(7), _d(7), duration=1)
            _snap(baseline, task, _d(4), _d(4))

    def queries() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert client.get(_url(project, baseline)).status_code == 200
        return len(ctx.captured_queries)

    add("a", 3)
    queries()  # warm any per-process cache
    small = queries()
    add("b", 20)

    assert queries() == small


def test_rows_carry_the_servers_cause_and_derivation_ref(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    _, b = chain

    row = _rows(_client(project).get(_url(project, baseline)))["B"]

    assert row["derivation_ref"] == {"task_id": str(b.pk), "quantity": "early_finish"}
    assert row["cause"] == (
        "Driven by 'A' (finish-to-start link): 2026-03-09. "
        "Then 2 working day(s) of work from its start."
    )


def test_no_cause_when_the_stored_finish_awaits_recalculation(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    _, b = chain
    Task.objects.filter(pk=b.pk).update(early_finish=_d(11))

    row = _rows(_client(project).get(_url(project, baseline)))["B"]

    assert row["cause"] is None
    assert row["derivation_ref"]["task_id"] == str(b.pk)


def test_a_summary_row_is_a_rollup_with_no_derivation_ref(
    project: Project, baseline: Baseline
) -> None:
    summary = _task(project, "Phase", _d(0), _d(8), wbs_path="1")
    _task(project, "Leaf", _d(0), _d(4), wbs_path="1.1")
    _snap(baseline, summary, _d(0), _d(4))

    row = _rows(_client(project).get(_url(project, baseline)))["Phase"]

    assert row["cause"] == "Rolled up from its subtasks."
    assert row["derivation_ref"] is None


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.OWNER])
def test_any_member_reads(project: Project, baseline: Baseline, role: int) -> None:
    assert _client(project, role).get(_url(project, baseline)).status_code == 200


def test_non_member_and_anonymous_are_refused(project: Project, baseline: Baseline) -> None:
    assert _client(project, None).get(_url(project, baseline)).status_code == 403
    assert APIClient().get(_url(project, baseline)).status_code == 401


def _agent(project: Project) -> APIClient:
    """A client authenticated by an ``mcp:read`` token owned by a project viewer."""
    owner = User.objects.create_user(username="agent-owner", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.VIEWER)
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_MCP_READ],
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def test_an_mcp_read_token_reads(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    response = _agent(project).get(_url(project, baseline))

    assert response.status_code == 200, response.data
    assert list(_rows(response)) == ["B"]


def test_an_mcp_read_token_is_refused_on_an_opted_out_project(
    project: Project, baseline: Baseline
) -> None:
    project.mcp_enabled = False
    project.save(update_fields=["mcp_enabled"])

    assert _agent(project).get(_url(project, baseline)).status_code == 403


def test_another_projects_or_a_deleted_baseline_is_404(
    project: Project, baseline: Baseline, calendar: Calendar
) -> None:
    other = Project.objects.create(name="Other", start_date=MON, calendar=calendar)
    foreign = Baseline.objects.create(project=other, name="theirs")
    client = _client(project)

    assert client.get(_url(project, foreign)).status_code == 404
    baseline.soft_delete()
    assert client.get(_url(project, baseline)).status_code == 404


# --- The "what moved" rollup (#2704) -----------------------------------------


def test_summary_rolls_up_the_moved_tasks(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    late = _task(project, "Later", _d(9), _d(11), duration=3)
    _snap(baseline, late, _d(2), _d(4))  # Wed-Fri -> Wed-Fri next week: +5
    early = _task(project, "Earlier", _d(0), _d(0), duration=1)
    _snap(baseline, early, _d(1), _d(1))

    summary = _client(project).get(_url(project, baseline)).data["summary"]

    assert summary["tasks_moved"] == 3  # B, Later, Earlier; A did not move
    assert summary["tasks_finishing_later"] == 2
    assert summary["tasks_finishing_earlier"] == 1
    assert summary["finish_slip_working_days_total"] == 2 + 5
    top = summary["top_slip"]
    assert top["task_name"] == "Later"
    later = Task.objects.select_related("project").get(pk=top["task_id"])
    assert top["task_qualified_id"] == format_qualified_task_ref(later)
    assert top["finish_delta_working_days"] == 5
    assert (top["baseline_finish"], top["current_finish"]) == (str(_d(4)), str(_d(11)))
    # The baseline finished Fri 3/6; the plan now finishes Wed 3/13: 5 working days.
    assert summary["project_finish"] == {
        "baseline_finish": str(_d(4)),
        "current_finish": str(_d(11)),
        "delta_working_days": 5,
    }


def test_summary_covers_every_row_not_just_the_page(project: Project, baseline: Baseline) -> None:
    for i in range(52):
        task = _task(project, f"T{i:02d}", _d(7), _d(7), duration=1)
        _snap(baseline, task, _d(4), _d(4))
    # Worst is driven by a task added since the baseline, so its finish has a cause.
    feeder = _task(project, "Feeder", _d(0), _d(11), duration=10)
    worst = _task(project, "Worst", _d(14), _d(14), duration=1)
    Dependency.objects.create(predecessor=feeder, successor=worst, dep_type="FS", lag=0)
    _snap(baseline, worst, _d(4), _d(4))
    client = _client(project)

    first = client.get(_url(project, baseline)).data["summary"]
    second = client.get(_url(project, baseline, "?page=2")).data["summary"]

    assert first == second
    assert first["tasks_moved"] == 53
    assert first["finish_slip_working_days_total"] == 52 * 1 + 6
    # The top slip carries its provenance on every page, not only where its row is.
    assert second["top_slip"]["task_name"] == "Worst"
    assert second["top_slip"]["cause"] == (
        "Driven by 'Feeder' (finish-to-start link): 2026-03-16. "
        "Then 1 working day(s) of work from its start."
    )
    assert second["top_slip"]["derivation_ref"] == {
        "task_id": str(worst.pk),
        "quantity": "early_finish",
    }


def test_summary_counts_a_slip_once_not_on_its_summary_task_too(
    project: Project, baseline: Baseline
) -> None:
    # The phase's stored rollup has slipped further than its leaf (it awaits a
    # recalculation), so counting it would make it the top slip and add its days.
    phase = _task(project, "Phase", _d(0), _d(9), wbs_path="1", duration=8)
    leaf = _task(project, "Leaf", _d(7), _d(8), wbs_path="1.1", duration=2)
    _snap(baseline, phase, _d(0), _d(4))
    _snap(baseline, leaf, _d(3), _d(4))

    response = _client(project).get(_url(project, baseline))

    assert set(_rows(response)) == {"Phase", "Leaf"}  # both rows are still listed
    assert _rows(response)["Phase"]["finish_delta_working_days"] == 3
    summary = response.data["summary"]
    assert summary["tasks_moved"] == 1
    assert summary["tasks_finishing_later"] == 1
    assert summary["finish_slip_working_days_total"] == 2
    assert summary["top_slip"]["task_name"] == "Leaf"


def test_an_orphan_wbs_path_is_a_leaf_and_counted(project: Project, baseline: Baseline) -> None:
    # "9.1" names a parent "9" that does not exist: it is nobody's summary, and no
    # row is a summary of it, so it is counted like any leaf.
    orphan = _task(project, "Orphan", _d(7), _d(8), wbs_path="9.1", duration=2)
    _snap(baseline, orphan, _d(3), _d(4))

    summary = _client(project).get(_url(project, baseline)).data["summary"]

    assert summary["tasks_moved"] == 1
    assert summary["top_slip"]["task_name"] == "Orphan"


def test_a_start_only_move_is_moved_but_neither_later_nor_earlier(
    project: Project, baseline: Baseline
) -> None:
    task = _task(project, "Stretched", _d(1), _d(4), duration=4)
    _snap(baseline, task, _d(0), _d(4))  # starts a day later, finishes the same day

    summary = _client(project).get(_url(project, baseline)).data["summary"]

    assert summary["tasks_moved"] == 1
    assert summary["tasks_finishing_later"] == 0
    assert summary["tasks_finishing_earlier"] == 0
    assert summary["finish_slip_working_days_total"] == 0
    assert summary["top_slip"] is None
    assert summary["project_finish"]["delta_working_days"] == 0


def test_min_days_zero_never_counts_an_unmoved_task(
    project: Project, baseline: Baseline, chain: tuple[Task, Task]
) -> None:
    summary = _client(project).get(_url(project, baseline, "?min_days=0")).data["summary"]

    assert summary["tasks_moved"] == 1  # A is listed at min_days=0, but did not move


def test_project_finish_counts_a_deleted_tasks_committed_finish(
    project: Project, baseline: Baseline
) -> None:
    kept = _task(project, "Kept", _d(0), _d(4))
    gone = _task(project, "Gone", _d(7), _d(11))
    _snap(baseline, kept, _d(0), _d(4))
    _snap(baseline, gone, _d(7), _d(11))
    gone.soft_delete()

    finish = _client(project).get(_url(project, baseline)).data["summary"]["project_finish"]

    # Dropping the last task pulls the project finish in by 5 working days.
    assert finish["delta_working_days"] == -5


def test_empty_summary_when_nothing_moved(project: Project, baseline: Baseline) -> None:
    task = _task(project, "Same", _d(0), _d(4))
    _snap(baseline, task, _d(0), _d(4))

    summary = _client(project).get(_url(project, baseline)).data["summary"]

    assert summary["tasks_moved"] == 0
    assert summary["finish_slip_working_days_total"] == 0
    assert summary["top_slip"] is None
    assert summary["project_finish"]["delta_working_days"] == 0


def test_empty_project_has_no_project_finish(project: Project, baseline: Baseline) -> None:
    summary = _client(project).get(_url(project, baseline)).data["summary"]

    assert summary["project_finish"] == {
        "baseline_finish": None,
        "current_finish": None,
        "delta_working_days": None,
    }


def test_an_added_task_moves_the_project_finish(project: Project, baseline: Baseline) -> None:
    kept = _task(project, "Kept", _d(0), _d(4))
    _snap(baseline, kept, _d(0), _d(4))
    _task(project, "New", _d(7), _d(8), duration=2)  # no snapshot row

    data = _client(project).get(_url(project, baseline)).data

    assert data["added"] == 1
    assert data["summary"]["tasks_moved"] == 0  # an added task has no delta
    assert data["summary"]["project_finish"] == {
        "baseline_finish": str(_d(4)),
        "current_finish": str(_d(8)),
        "delta_working_days": 2,
    }


def test_a_snapshot_whose_tasks_are_all_deleted_has_no_current_finish(
    project: Project, baseline: Baseline
) -> None:
    for name in ("One", "Two"):
        task = _task(project, name, _d(0), _d(4))
        _snap(baseline, task, _d(0), _d(4))
        task.soft_delete()

    data = _client(project).get(_url(project, baseline)).data

    assert data["removed"] == 2
    assert data["summary"]["tasks_moved"] == 0
    assert data["summary"]["project_finish"] == {
        "baseline_finish": str(_d(4)),
        "current_finish": None,
        "delta_working_days": None,
    }


def test_an_empty_snapshot_with_live_tasks_has_no_baseline_finish(
    project: Project, baseline: Baseline
) -> None:
    _task(project, "Later", _d(0), _d(4))

    data = _client(project).get(_url(project, baseline)).data

    assert data["added"] == 1
    assert data["summary"]["project_finish"] == {
        "baseline_finish": None,
        "current_finish": str(_d(4)),
        "delta_working_days": None,
    }


def test_project_finish_reads_a_phase_ending_on_a_start_of_day_milestone(
    project: Project, baseline: Baseline
) -> None:
    """The phase's rolled-up finish carries no reading, so the milestone's decides.

    Baseline: both end Fri 3/6. Now: the milestone sits at the start of Mon 3/9 and
    the phase's finish rolls up to that Monday. In working time nothing moved, as
    the program KPI and the status update read it (``latest_finish``).
    """
    phase = _task(project, "Phase", _d(0), _d(7), wbs_path="1", duration=5)
    gate = _task(
        project,
        "Gate",
        _d(7),
        _d(7),
        wbs_path="1.1",
        duration=0,
        is_milestone=True,
        milestone_at_day_end=False,
    )
    _snap(baseline, phase, _d(0), _d(4))
    _snap(baseline, gate, _d(4), _d(4))

    finish = _client(project).get(_url(project, baseline)).data["summary"]["project_finish"]

    assert finish == {
        "baseline_finish": str(_d(4)),
        "current_finish": str(_d(7)),
        "delta_working_days": 0,
    }


def test_project_finish_reads_a_deleted_summary_on_the_baselines_last_day(
    project: Project, baseline: Baseline
) -> None:
    """A deleted phase's WBS path still drops it beside its own leaf in the snapshot."""
    phase = _task(project, "Phase", _d(0), _d(7), wbs_path="1", duration=5)
    gate = _task(
        project,
        "Gate",
        _d(7),
        _d(7),
        wbs_path="1.1",
        duration=0,
        is_milestone=True,
        milestone_at_day_end=False,
    )
    _snap(baseline, phase, _d(0), _d(7))
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=gate.pk,
        task_name=gate.name,
        start=_d(7),
        finish=_d(7),
        finish_at_day_start=True,
        duration=0,
    )
    later = _task(project, "Later", _d(7), _d(7), duration=1)  # now ends Mon 3/9
    phase.soft_delete()
    gate.soft_delete()

    finish = _client(project).get(_url(project, baseline)).data["summary"]["project_finish"]

    # Start of Mon 3/9 -> end of Mon 3/9 is one working day; with the deleted phase
    # read as a leaf the baseline would end at the end of Monday and report 0.
    assert later.early_finish == _d(7)
    assert finish["delta_working_days"] == 1


def test_a_pre_cpm_baseline_does_not_compare_the_project_finish(
    project: Project, calendar: Calendar
) -> None:
    baseline = Baseline.objects.create(project=project, name="pre-cpm", has_cpm_dates=False)
    task = _task(project, "Only", _d(7), _d(8), duration=2)
    _snap(baseline, task, _d(0), _d(4))

    data = _client(project).get(_url(project, baseline)).data

    assert data["has_cpm_dates"] is False
    assert data["summary"]["project_finish"] == {
        "baseline_finish": None,
        "current_finish": str(_d(8)),
        "delta_working_days": None,
    }


def test_a_legacy_snapshot_reading_makes_the_baseline_day_unknown(
    project: Project, baseline: Baseline
) -> None:
    """A snapshot captured before ``finish_at_day_start`` existed reads as unknown.

    Baseline last day Fri 3/6 with a NULL reading; now a start-of-day milestone on
    that same day. Treating NULL as "end of day" would read the milestone as a day
    earlier (-1); an unknown reading must not count against it.
    """
    gate = _task(
        project,
        "Gate",
        _d(4),
        _d(4),
        duration=0,
        is_milestone=True,
        milestone_at_day_end=False,
    )
    _snap(baseline, gate, _d(4), _d(4))
    BaselineTask.objects.filter(baseline=baseline).update(finish_at_day_start=None)

    finish = _client(project).get(_url(project, baseline)).data["summary"]["project_finish"]

    assert finish["delta_working_days"] == 0


# -- causes=false and order=move_size: the Schedule chart's read (#5134) -------------


def test_causes_false_runs_no_cpm_pass_and_leaves_causes_null(
    project: Project,
    baseline: Baseline,
    chain: tuple[Task, Task],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[Any] = []

    def spy(*args: Any, **kwargs: Any) -> None:
        calls.append(args)

    monkeypatch.setattr("trueppm_api.apps.projects.baseline_variance_views.finish_causes", spy)
    client = _client(project)

    response = client.get(_url(project, baseline, "?causes=false"))

    assert response.status_code == 200, response.data
    assert calls == []
    row = _rows(response)["B"]
    assert row["finish_delta_working_days"] == 2
    assert (row["cause"], row["derivation_ref"]) == (None, None)
    top = response.data["summary"]["top_slip"]
    assert (top["task_name"], top["cause"]) == ("B", None)
    # Not asked for is not the same as the server being too busy.
    assert response.data["causes_unavailable"] is False

    client.get(_url(project, baseline))
    assert len(calls) == 1  # the spy does see the default read


def test_causes_false_pages_are_large(project: Project, baseline: Baseline) -> None:
    for i in range(52):
        task = _task(project, f"T{i:02d}", _d(7), _d(7), duration=1)
        _snap(baseline, task, _d(4), _d(4))

    response = _client(project).get(_url(project, baseline, "?causes=false"))

    assert len(response.data["results"]) == 52
    assert response.data["next"] is None


def test_causes_false_still_pages(
    project: Project, baseline: Baseline, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("trueppm_api.apps.projects.baseline_variance_views.ROWS_ONLY_PAGE_SIZE", 2)
    for i in range(3):
        task = _task(project, f"T{i}", _d(7), _d(7), duration=1)
        _snap(baseline, task, _d(4), _d(4))
    client = _client(project)

    first = client.get(_url(project, baseline, "?causes=false&order=move_size"))

    assert [r["task_name"] for r in first.data["results"]] == ["T0", "T1"]
    assert "causes=false" in first.data["next"] and "order=move_size" in first.data["next"]
    assert list(_rows(client.get(first.data["next"]))) == ["T2"]


def test_order_move_size_ranks_by_size_in_either_direction(
    project: Project, baseline: Baseline
) -> None:
    def add(name: str, base: tuple[int, int], now: tuple[int, int]) -> None:
        task = _task(project, name, _d(now[0]), _d(now[1]))
        _snap(baseline, task, _d(base[0]), _d(base[1]))

    add("late 1", (7, 7), (8, 8))
    add("early 4", (7, 11), (7, 7))
    add("late 2", (7, 7), (9, 9))
    add("start only 3", (7, 11), (10, 11))
    client = _client(project)

    by_slip = client.get(_url(project, baseline))
    by_size = client.get(_url(project, baseline, "?order=move_size"))

    assert [r["task_name"] for r in by_slip.data["results"]] == [
        "late 2",
        "late 1",
        "start only 3",
        "early 4",
    ]
    assert [r["task_name"] for r in by_size.data["results"]] == [
        "early 4",
        "start only 3",
        "late 2",
        "late 1",
    ]
    # The rollup is about slips, whatever order the rows come in.
    assert by_size.data["summary"] == by_slip.data["summary"]
    assert by_size.data["summary"]["top_slip"]["task_name"] == "late 2"


@pytest.mark.parametrize("query", ["causes=no", "order=name"])
def test_bad_causes_or_order_is_400(project: Project, baseline: Baseline, query: str) -> None:
    response = _client(project).get(_url(project, baseline, f"?{query}"))
    assert response.status_code == 400
    assert list(response.data) == [query.split("=")[0]]


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.OWNER])
def test_causes_false_has_the_same_audience(
    project: Project, baseline: Baseline, role: int
) -> None:
    url = _url(project, baseline, "?causes=false")
    assert _client(project, role).get(url).status_code == 200
    assert _client(project, None).get(url).status_code == 403
    assert APIClient().get(url).status_code == 401


def test_causes_false_has_its_own_throttle_bucket(
    project: Project, baseline: Baseline, monkeypatch: pytest.MonkeyPatch
) -> None:
    from rest_framework.throttling import ScopedRateThrottle

    monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "cpm_on_read", "1/min")
    monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "baseline_variance_rows", "2/min")
    client = _client(project)
    light = _url(project, baseline, "?causes=false")

    assert [client.get(light).status_code for _ in range(3)] == [200, 200, 429]
    # The chart's reads took nothing from the CPM budget, and a bad value is billed to it.
    assert client.get(_url(project, baseline, "?causes=nope")).status_code == 400
    assert client.get(_url(project, baseline)).status_code == 429


def test_an_mcp_read_token_stays_in_the_compute_bucket_without_causes(
    project: Project, baseline: Baseline, monkeypatch: pytest.MonkeyPatch
) -> None:
    from rest_framework.throttling import ScopedRateThrottle

    monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "mcp_read_compute", "1/min")
    agent = _agent(project)
    url = _url(project, baseline, "?causes=false")
    assert [agent.get(url).status_code for _ in range(2)] == [200, 429]
