"""Phases in a status update's snapshot and on its share link (#5610, ADR-1756).

What counts as a phase (a root row with committed work under it, so no work item's name
is published), the frozen plan and baseline spans with the working-day slip, and the
per-link opt-in: off by default, an explicit key list, and a snapshot taken before
phases were recorded told apart from a plan that had none.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import share_services, status_update_services
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Project,
    ShareContentKind,
    ShareLink,
    StatusUpdate,
    Task,
    TaskStatus,
    TaskType,
)

User = get_user_model()

ITEM_KEYS = {
    "name",
    "cpm_start",
    "cpm_finish",
    "baseline_start",
    "baseline_finish",
    "variance_days",
    "variance_reason",
}


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Riverside",
        code="RIV",
        start_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
        public_sharing=True,
    )


@pytest.fixture
def pm(project: Project) -> Any:
    user = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return user


@pytest.fixture
def pm_client(pm: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=pm)
    return client


def _task(project: Project, path: str, name: str, **over: Any) -> Task:
    fields: dict[str, Any] = {
        "duration": 5,
        "early_start": date(2026, 3, 2),
        "early_finish": date(2026, 3, 6),
        **over,
    }
    return Task.objects.create(project=project, wbs_path=path, name=name, **fields)


def _baseline(project: Project, rows: dict[Task, dict[str, Any]], **over: Any) -> Baseline:
    fields: dict[str, Any] = {"name": "Signed v1", "is_active": True, "has_cpm_dates": True, **over}
    baseline = Baseline.objects.create(project=project, **fields)
    for task, dates in rows.items():
        BaselineTask.objects.create(
            baseline=baseline,
            task_id=task.pk,
            task_name=task.name,
            duration=task.duration,
            **{"finish_at_day_start": False, **dates},
        )
    return baseline


def _post(project: Project, pm: Any) -> StatusUpdate:
    return status_update_services.post_status_update(project, pm, rag="amber", narrative="n")


def _names(project: Project, pm: Any) -> list[str]:
    return [p["name"] for p in _post(project, pm).snapshot["phases"]]


# ── what a phase is ──────────────────────────────────────────────────────────


@pytest.mark.django_db
def test_only_root_rows_with_committed_work_are_phases(project: Project, pm: Any) -> None:
    """A work item's name must never be recorded as a phase."""
    _task(project, "1", "Design")
    _task(project, "1.1", "Nested summary")
    _task(project, "1.1.1", "Draft")
    _task(project, "2", "Root leaf")
    _task(project, "3", "Only a backlog child")
    _task(project, "3.1", "Backlog", status=TaskStatus.BACKLOG)
    _task(project, "4", "Only an epic child")
    _task(project, "4.1", "Epic", type=TaskType.EPIC)
    _task(project, "5", "Only a recurring child")
    _task(project, "5.1", "Recurring", is_recurring=True)
    _task(project, "6", "Only a subtask child")
    _task(project, "6.1", "Subtask", is_subtask=True)
    _task(project, "7", "Only a deleted child")
    _task(project, "7.1", "Deleted", is_deleted=True)
    _task(project, "8", "Backlog root", status=TaskStatus.BACKLOG)
    _task(project, "8.1", "Under a backlog root")
    assert _names(project, pm) == ["Design"]


@pytest.mark.django_db
def test_phases_are_in_outline_order_and_capped(
    project: Project, pm: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    for root in (10, 9, 2):
        _task(project, str(root), f"P{root}")
        _task(project, f"{root}.1", "work")
    snap = _post(project, pm).snapshot
    assert [p["name"] for p in snap["phases"]] == ["P2", "P9", "P10"]
    assert snap["phases_truncated"] is False
    monkeypatch.setattr(status_update_services, "SNAPSHOT_MAX_PHASES", 2)
    snap = _post(project, pm).snapshot
    assert [p["name"] for p in snap["phases"]] == ["P2", "P9"]
    assert snap["phases_truncated"] is True


@pytest.mark.django_db
def test_a_plan_without_phases_records_an_empty_list(project: Project, pm: Any) -> None:
    snap = _post(project, pm).snapshot
    assert snap["phases"] == []
    assert snap["phases_truncated"] is False


# ── the frozen dates and the slip ────────────────────────────────────────────


@pytest.mark.django_db
def test_phase_freezes_both_spans_and_the_working_day_slip(
    project: Project, pm: Any, pm_client: APIClient
) -> None:
    """The slip is the variance read's own figure: working days, so a weekend is not a slip."""
    phase = _task(
        project,
        "1",
        "Design",
        scheduled_start=date(2026, 3, 3),
        early_start=date(2026, 3, 9),
        early_finish=date(2026, 3, 10),
    )
    leaf = _task(project, "1.1", "Draft", early_finish=date(2026, 3, 10))
    dates = {"start": date(2026, 3, 2), "finish": date(2026, 3, 6)}
    baseline = _baseline(project, {phase: dates, leaf: dates})

    (row,) = _post(project, pm).snapshot["phases"]
    assert row == {
        "task_id": str(phase.pk),
        "short_id": phase.short_id,
        "name": "Design",
        "cpm_start": "2026-03-03",
        "cpm_finish": "2026-03-10",
        "cpm_finish_at_day_start": False,
        "baseline_start": "2026-03-02",
        "baseline_finish": "2026-03-06",
        "baseline_finish_at_day_start": False,
        # Friday to Tuesday: two working days, four calendar days.
        "variance_days": 2,
        "variance_reason": None,
    }
    variance = pm_client.get(
        f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/?min_days=0"
    ).json()
    by_id = {r["task_id"]: r for r in variance["results"]}
    assert by_id[str(phase.pk)]["finish_delta_working_days"] == row["variance_days"]


@pytest.mark.django_db
def test_phase_closed_by_a_start_of_day_milestone_has_no_phantom_slip(
    project: Project, pm: Any, pm_client: APIClient
) -> None:
    """End of Friday against start of Monday is the same working-time position (#5442)."""
    monday, friday = date(2026, 3, 9), date(2026, 3, 6)
    phase = _task(project, "1", "Design", early_finish=monday)
    gate = _task(
        project,
        "1.1",
        "Gate",
        duration=0,
        is_milestone=True,
        milestone_at_day_end=False,
        early_start=monday,
        early_finish=monday,
    )
    dates = {"start": date(2026, 3, 2), "finish": friday}
    baseline = _baseline(project, {phase: dates, gate: dates})

    (row,) = _post(project, pm).snapshot["phases"]
    assert row["cpm_finish_at_day_start"] is True
    assert row["variance_days"] == 0
    variance = pm_client.get(
        f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/?min_days=0"
    ).json()
    by_id = {r["task_id"]: r for r in variance["results"]}
    assert by_id[str(phase.pk)]["finish_delta_working_days"] == 0


@pytest.mark.django_db
def test_a_missing_slip_says_why(project: Project, pm: Any) -> None:
    late = _task(project, "1", "Late", early_finish=date(2026, 3, 9))
    added = _task(project, "2", "Added since")
    undated = _task(project, "3", "Undated baseline")
    unscheduled = _task(project, "4", "Unscheduled", early_start=None, early_finish=None)
    for root in "1234":
        _task(project, f"{root}.1", "work")

    def reasons() -> dict[str, tuple[Any, Any]]:
        rows = _post(project, pm).snapshot["phases"]
        return {r["name"]: (r["variance_days"], r["variance_reason"]) for r in rows}

    assert set(reasons().values()) == {(None, "no_baseline")}
    dates = {"start": date(2026, 3, 2), "finish": date(2026, 3, 6)}
    # A baseline captured before the schedule was computed has no dates to compare with.
    legacy = _baseline(project, {late: dates}, has_cpm_dates=False)
    assert set(reasons().values()) == {(None, "no_baseline")}
    legacy.is_active = False
    legacy.save(update_fields=["is_active"])
    _baseline(
        project,
        {late: dates, undated: {"start": date(2026, 3, 2), "finish": None}, unscheduled: dates},
        name="Signed v2",
    )
    assert reasons() == {
        "Late": (1, None),
        added.name: (None, "not_in_baseline"),
        "Undated baseline": (None, "not_in_baseline"),
        "Unscheduled": (None, "no_cpm_finish"),
    }


# ── the seal and the live diff ───────────────────────────────────────────────


def _rewrite(update: StatusUpdate, sql: str) -> None:
    with connection.cursor() as cur:
        cur.execute(f"UPDATE projects_statusupdate SET {sql} WHERE id = %s", [str(update.pk)])


def _posted_before_capture(project: Project, pm: Any) -> StatusUpdate:
    """An update as the previous release stored it: schema 1, no phase keys, validly sealed."""
    update = _post(project, pm)
    snapshot = {k: v for k, v in update.snapshot.items() if not k.startswith("phases")}
    snapshot["schema_version"] = 1
    update.snapshot = snapshot
    StatusUpdate._base_manager.filter(pk=update.pk).update(
        snapshot=snapshot,
        snapshot_sha256=status_update_services._digest_of(update, author_id=update.author_id),
    )
    return StatusUpdate.objects.get(pk=update.pk)


@pytest.mark.django_db
def test_phases_are_sealed_and_an_older_snapshot_still_verifies(project: Project, pm: Any) -> None:
    _task(project, "1", "Design")
    _task(project, "1.1", "Draft")
    old = _posted_before_capture(project, pm)
    assert status_update_services.snapshot_verified(old)
    new = _post(project, pm)
    _rewrite(new, "snapshot = jsonb_set(snapshot, '{phases,0,name}', '\"Renamed\"')")
    new.refresh_from_db()
    assert not status_update_services.snapshot_verified(new)


@pytest.mark.django_db
def test_live_diff_does_not_report_phases(project: Project, pm: Any, pm_client: APIClient) -> None:
    phase = _task(project, "1", "Design")
    _task(project, "1.1", "Draft")
    update = _post(project, pm)
    Task.objects.filter(pk=phase.pk).update(name="Renamed", early_finish=date(2026, 5, 1))
    body = pm_client.get(f"/api/v1/projects/{project.pk}/status-updates/{update.pk}/").json()
    assert not any(k.startswith("phases") for k in body["live_diff"])
    assert body["snapshot"]["phases"][0]["name"] == "Design"


# ── the share link ───────────────────────────────────────────────────────────


def _mint(client: APIClient, project: Project, update: StatusUpdate, **body: Any) -> Any:
    resp = client.post(
        f"/api/v1/projects/{project.pk}/share-links/",
        {"content_kind": "status_update", "status_update": str(update.pk), **body},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    return resp.json()


def _share(token: str) -> Any:
    resp = APIClient().get(f"/api/v1/share/status-update/{token}/")
    assert resp.status_code == 200, resp.content
    return resp.json()


@pytest.mark.django_db
def test_phases_are_off_unless_the_link_opts_in(
    project: Project, pm: Any, pm_client: APIClient
) -> None:
    _task(project, "1", "Confidential phase")
    _task(project, "1.1", "Draft")
    update = _post(project, pm)
    minted = _mint(pm_client, project, update)
    assert minted["show_phases"] is False
    body = _share(minted["token"])
    assert body["show_phases"] is False
    assert body["phases"] is None
    assert "Confidential phase" not in str(body)
    # The shared mint itself defaults off, so the seed importer and the demo command do too.
    link, raw = share_services.mint_share_link(
        project, pm, content_kind=ShareContentKind.STATUS_UPDATE, status_update=update
    )
    assert link.show_phases is False
    assert _share(raw)["phases"] is None


@pytest.mark.django_db
def test_opted_in_link_serves_a_closed_set_of_phase_fields(
    project: Project, pm: Any, pm_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    phase = _task(project, "1", "Design", assignee=pm)
    leaf = _task(project, "1.1", "Confidential work item")
    dates = {"start": date(2026, 3, 2), "finish": date(2026, 3, 5)}
    _baseline(project, {phase: dates, leaf: dates}, name="Baseline free text")
    real = status_update_services._phases

    def with_sentinel(*args: Any, **kwargs: Any) -> Any:
        rows, truncated = real(*args, **kwargs)
        return [{**r, "later_key": "SENTINEL"} for r in rows], truncated

    monkeypatch.setattr(status_update_services, "_phases", with_sentinel)
    update = _post(project, pm)
    minted = _mint(pm_client, project, update, show_phases=True)
    assert minted["show_phases"] is True
    listed = pm_client.get(f"/api/v1/projects/{project.pk}/share-links/").json()
    assert [r["show_phases"] for r in listed] == [True]

    body = _share(minted["token"])
    assert body["show_phases"] is True
    assert set(body["phases"]) == {"state", "truncated", "items"}
    assert set(body["phases"]["items"][0]) == ITEM_KEYS
    assert body["phases"] == {
        "state": "captured",
        "truncated": False,
        "items": [
            {
                "name": "Design",
                "cpm_start": "2026-03-02",
                "cpm_finish": "2026-03-06",
                "baseline_start": "2026-03-02",
                "baseline_finish": "2026-03-05",
                "variance_days": 1,
                "variance_reason": None,
            }
        ],
    }
    for private in (
        "SENTINEL",
        "Confidential work item",
        "Baseline free text",
        str(phase.pk),
        str(phase.short_id),
    ):
        assert private not in str(body), private

    # Frozen: the plan moves, the page does not.
    Task.objects.filter(pk=phase.pk).update(name="Renamed", early_finish=date(2026, 5, 1))
    cache.clear()
    assert _share(minted["token"])["phases"] == body["phases"]


@pytest.mark.django_db
def test_not_captured_is_told_apart_from_a_plan_without_phases(
    project: Project, pm: Any, pm_client: APIClient
) -> None:
    old = _posted_before_capture(project, pm)
    empty = _post(project, pm)
    old_body = _share(_mint(pm_client, project, old, show_phases=True)["token"])
    empty_body = _share(_mint(pm_client, project, empty, show_phases=True)["token"])
    assert old_body["show_phases"] is empty_body["show_phases"] is True
    assert old_body["phases"] == {"state": "not_captured", "truncated": False, "items": []}
    assert empty_body["phases"] == {"state": "captured", "truncated": False, "items": []}


@pytest.mark.django_db
def test_truncated_phases_are_reported(
    project: Project, pm: Any, pm_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(status_update_services, "SNAPSHOT_MAX_PHASES", 1)
    for root in "12":
        _task(project, root, f"P{root}")
        _task(project, f"{root}.1", "work")
    minted = _mint(pm_client, project, _post(project, pm), show_phases=True)
    phases = _share(minted["token"])["phases"]
    assert phases["truncated"] is True
    assert [p["name"] for p in phases["items"]] == ["P1"]


@pytest.mark.django_db
@pytest.mark.parametrize("kind", ["board", "schedule"])
def test_other_link_kinds_never_store_the_opt_in(
    project: Project, pm_client: APIClient, kind: str
) -> None:
    resp = pm_client.post(
        f"/api/v1/projects/{project.pk}/share-links/",
        {"content_kind": kind, "show_phases": True},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["show_phases"] is False


@pytest.mark.django_db
def test_the_column_default_is_off_in_the_database() -> None:
    """The previous image inserts links without naming ``show_phases`` during a rollout."""
    with connection.cursor() as cur:
        cur.execute(
            "SELECT column_default, is_nullable FROM information_schema.columns "
            "WHERE table_name = %s AND column_name = 'show_phases'",
            [ShareLink._meta.db_table],
        )
        assert cur.fetchall() == [("false", "NO")]
