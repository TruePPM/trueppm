"""The health band: P80 against the commitment, the PM's report, and the rollup (ADR-1464)."""

from __future__ import annotations

import datetime
import json
import secrets
import threading
import time
from datetime import timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import create_program, delete_program_cascade
from trueppm_api.apps.agents.models import AgentAction, AgentActionVerdict
from trueppm_api.apps.projects import health_band, program_views
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.health_band import compute_health_band, program_health_facts
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Baseline,
    BaselineTask,
    Calendar,
    Health,
    Methodology,
    Program,
    ProgramImportJob,
    Project,
    ProjectLifecycle,
    Task,
)
from trueppm_api.apps.projects.seed.exporter import export_program
from trueppm_api.apps.projects.views import ProjectViewSet
from trueppm_api.apps.scheduling.models import MonteCarloRun
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()
COMMITMENT = datetime.date(2026, 6, 12)
RECONFIRM = "/api/v1/projects/reconfirm-health/"
SUMMARY = "/api/v1/projects/health-summary/"


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def pm(db: object) -> Any:
    return User.objects.create_user(username="hb-pm", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def program(pm: Any) -> Program:
    return create_program(
        name="Prog", description="", methodology=Methodology.HYBRID, created_by=pm
    )


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _bearer(raw: str) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _token(owner: Any, **kwargs: Any) -> str:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        expires_at=timezone.now() + timedelta(days=30),
        **kwargs,
    )
    return raw


def _project(
    calendar: Calendar, name: str, user: Any = None, role: int = Role.OWNER, **kw: Any
) -> Project:
    project = Project.objects.create(
        name=name, start_date=datetime.date(2026, 1, 5), calendar=calendar, **kw
    )
    if user is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    return project


def _forecast(project: Project, days_late: int) -> MonteCarloRun:
    p80 = COMMITMENT + timedelta(days=days_late)
    return MonteCarloRun.objects.create(
        project=project, p50=p80, p80=p80, p95=p80, n_simulations=1000, p80_at_day_start=False
    )


def _baseline(project: Project, finish: datetime.date, *, at_start: bool = False) -> None:
    baseline = Baseline.objects.create(
        project=project, name="B", is_active=True, has_cpm_dates=True
    )
    task = Task.objects.create(project=project, name="last", duration=1)
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=task.pk,
        task_name="last",
        finish=finish,
        duration=1,
        finish_at_day_start=at_start,
    )


def _summary(user: Any, project: Project, query: str = "") -> Any:
    return _client(user).get(f"/api/v1/projects/{project.pk}/status-summary/{query}")


# ── the rule ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("delta", "band"),
    [(-30, "on_track"), (0, "on_track"), (1, "at_risk"), (5, "at_risk"), (6, "critical")],
)
def test_thresholds(delta: int, band: str) -> None:
    verdict = compute_health_band("AUTO", delta_days=delta)
    assert (verdict.band, verdict.engine_band, verdict.source) == (band, band, "derived")
    assert verdict.reason is None


@pytest.mark.parametrize("reason", ["no_commitment", "no_forecast"])
def test_no_delta_is_not_computable_with_its_reason(reason: str) -> None:
    verdict = compute_health_band("AUTO", delta_days=None, delta_reason=reason)
    assert (verdict.band, verdict.reason) == ("not_computable", reason)


def test_a_report_wins_and_the_engine_still_answers() -> None:
    verdict = compute_health_band("ON_TRACK", delta_days=9)
    assert (verdict.band, verdict.source, verdict.engine_band) == (
        "on_track",
        "reported",
        "critical",
    )


# ── the payload ─────────────────────────────────────────────────────────────


def test_derivation_cites_the_run_and_the_commitment(pm: Any, calendar: Calendar) -> None:
    project = _project(calendar, "P", pm, commitment_date=COMMITMENT)
    run = _forecast(project, 3)

    body = _summary(pm, project).json()

    assert (body["health_band"], body["band_basis"]) == ("at_risk", "p80_vs_commitment")
    assert body["health_reason"] is None
    assert body["derivation"] == {
        "basis": "p80_vs_commitment",
        "p80": "2026-06-15",
        "commitment_date": "2026-06-12",
        "commitment_source": "project_target",
        "delta": 3,
        "mc_run_id": str(run.pk),
        "as_of": run.taken_at.isoformat(),
    }


def test_a_cached_forecast_cites_its_saved_run(pm: Any, calendar: Calendar) -> None:
    from trueppm_api.apps.scheduling.views import mc_latest_cache_key

    project = _project(calendar, "P", pm, commitment_date=COMMITMENT)
    run = _forecast(project, 3)
    entry = {"p80": "2026-06-15", "last_run_at": run.taken_at.isoformat()}
    cache.set(mc_latest_cache_key(project.pk), entry)
    assert _summary(pm, project).json()["derivation"]["mc_run_id"] == str(run.pk)

    # A cached run that was never recorded has no id, and none is invented.
    cache.set(
        mc_latest_cache_key(project.pk),
        {**entry, "last_run_at": (run.taken_at + timedelta(hours=1)).isoformat()},
    )
    assert _summary(pm, project).json()["derivation"]["mc_run_id"] is None


def test_commitment_order_baseline_then_project_then_program(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    program.target_date = COMMITMENT + timedelta(days=30)
    program.save(update_fields=["target_date"])
    project = _project(calendar, "P", pm, program=program)
    _forecast(project, 0)

    def source() -> tuple[str, str]:
        derivation = _summary(pm, project).json()["derivation"]
        return derivation["commitment_source"], derivation["commitment_date"]

    assert source() == ("program_target", "2026-07-12")
    project.commitment_date = COMMITMENT
    project.save(update_fields=["commitment_date"])
    assert source() == ("project_target", "2026-06-12")
    _baseline(project, datetime.date(2026, 5, 29))
    assert source() == ("baseline", "2026-05-29")


@pytest.mark.parametrize("has_commitment", [True, False])
def test_not_computable_says_why(pm: Any, calendar: Calendar, has_commitment: bool) -> None:
    project = _project(calendar, "P", pm, commitment_date=COMMITMENT if has_commitment else None)
    if not has_commitment:
        _forecast(project, 0)
    body = _summary(pm, project).json()
    assert body["health_band"] == "not_computable"
    assert body["health_reason"] == ("no_forecast" if has_commitment else "no_commitment")


def test_float_counts_is_served_with_deprecation_headers(pm: Any, calendar: Calendar) -> None:
    project = _project(calendar, "P", pm, commitment_date=COMMITMENT)
    _forecast(project, 0)
    Task.objects.create(project=project, name="t", duration=1, is_critical=True, total_float=0)

    current = _summary(pm, project)
    assert current.json()["health_band"] == "on_track"
    assert "Deprecation" not in current and "Sunset" not in current

    for resp in (
        _summary(pm, project, "?health_basis=float_counts"),
        _client(pm).get(f"{SUMMARY}?health_basis=float_counts"),
    ):
        body = resp.json()
        row = body[0] if isinstance(body, list) else body
        assert (row["health_band"], row["band_basis"]) == ("critical", "float_counts")
        assert resp["Deprecation"].startswith("@")
        assert resp["Sunset"].endswith("GMT")


def test_an_unknown_basis_is_refused(pm: Any, calendar: Calendar) -> None:
    project = _project(calendar, "P", pm)
    assert _summary(pm, project, "?health_basis=vibes").status_code == 400
    assert _client(pm).get(f"{SUMMARY}?health_basis=vibes").status_code == 400


def test_list_row_and_project_page_agree(pm: Any, calendar: Calendar) -> None:
    project = _project(calendar, "P", pm, commitment_date=COMMITMENT, health=Health.AT_RISK)
    _forecast(project, 9)
    row = _client(pm).get(SUMMARY).json()[0]
    page = _summary(pm, project).json()
    shared = (
        "health_band",
        "health_band_source",
        "band_basis",
        "engine_band",
        "health_reason",
        "health_reported_at",
        "health_report_note",
        "derivation",
    )
    assert {k: row[k] for k in shared} == {k: page[k] for k in shared}
    assert (row["health_band"], row["engine_band"]) == ("at_risk", "critical")


def test_the_list_costs_the_same_for_one_project_or_many(pm: Any, calendar: Calendar) -> None:
    """Including the working-time path: a start-of-day finish needs a calendar per project."""

    def add(name: str) -> None:
        project = _project(calendar, name, pm)
        _baseline(project, COMMITMENT, at_start=True)
        _forecast(project, 2)

    add("one")
    client = _client(pm)
    client.get(SUMMARY)
    with CaptureQueriesContext(connection) as one:
        client.get(SUMMARY)
    for i in range(5):
        add(f"more {i}")
    with CaptureQueriesContext(connection) as many:
        assert len(client.get(SUMMARY).json()) == 6
    assert len(many) == len(one)


# ── the report: age, note, history, who may file it ─────────────────────────


def test_filing_a_report_stamps_its_age_and_withdrawing_clears_it(
    pm: Any, calendar: Calendar
) -> None:
    project = _project(calendar, "P", pm)
    url = f"/api/v1/projects/{project.pk}/"
    client = _client(pm)

    body = {"health": "AT_RISK", "health_report_note": "Vendor slipped"}
    # A client-supplied age is ignored: the server says when.
    resp = client.patch(url, {**body, "health_reported_at": "2020-01-01T00:00:00Z"}, format="json")
    assert resp.status_code == 200, resp.data
    project.refresh_from_db()
    first = project.health_reported_at
    assert first is not None and first > timezone.now() - timedelta(minutes=1)
    assert _summary(pm, project).json()["health_report_note"] == "Vendor slipped"

    client.patch(url, {"name": "Renamed"}, format="json")
    project.refresh_from_db()
    assert project.health_reported_at == first

    client.patch(url, {"health": "CRITICAL"}, format="json")
    project.refresh_from_db()
    assert project.health_reported_at > first
    assert project.health_report_note == ""  # it argued for the old report

    client.patch(url, {"health": "AUTO"}, format="json")
    project.refresh_from_db()
    assert (project.health_reported_at, project.health_report_note) == (None, "")


def test_a_commitment_is_kept_in_project_history(pm: Any, calendar: Calendar) -> None:
    project = _project(calendar, "P", pm)
    resp = _client(pm).patch(
        f"/api/v1/projects/{project.pk}/", {"commitment_date": "2026-06-12"}, format="json"
    )
    assert resp.status_code == 200
    latest = project.history.first()
    assert latest.commitment_date == COMMITMENT
    assert latest.history_user_id == pm.pk


@pytest.mark.parametrize(
    ("role", "status"),
    [
        (Role.VIEWER, 403),
        (Role.MEMBER, 403),
        (Role.SCHEDULER, 400),
        (Role.ADMIN, 200),
        (Role.OWNER, 200),
    ],
)
@pytest.mark.parametrize(
    "body",
    [
        {"commitment_date": "2026-06-12"},
        {"health": "CRITICAL"},
        {"health": "CRITICAL", "health_report_note": "x"},
    ],
)
def test_only_admin_and_owner_set_a_commitment_or_a_report(
    calendar: Calendar, db: object, role: int, status: int, body: dict[str, str]
) -> None:
    user = User.objects.create_user(username="hb-role", password="pw")
    project = _project(calendar, "P", user, role)
    resp = _client(user).patch(f"/api/v1/projects/{project.pk}/", body, format="json")
    assert resp.status_code == status
    project.refresh_from_db()
    assert (project.commitment_date is None and project.health == "AUTO") or status == 200


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("scopes", [None, [SCOPE_MCP_READ]])
@pytest.mark.parametrize("call", ["patch", "create", "reconfirm"])
def test_a_token_is_refused_and_the_refusal_outlives_the_rollback(
    scopes: list[str] | None, call: str
) -> None:
    """The 403 rolls the request's transaction back; the audit row must still be there."""
    assert connection.settings_dict["ATOMIC_REQUESTS"] is True
    owner = User.objects.create_user(username="hb-token", password="pw")
    project = _project(Calendar.objects.create(name="C"), "P", owner, health=Health.AT_RISK)
    client = _bearer(_token(owner, **({"scopes": scopes} if scopes else {})))

    if call == "patch":
        resp = client.patch(
            f"/api/v1/projects/{project.pk}/", {"commitment_date": "2026-06-12"}, format="json"
        )
    elif call == "create":
        resp = client.post(
            "/api/v1/projects/",
            {"name": "N", "start_date": "2026-01-05", "health": "ON_TRACK"},
            format="json",
        )
    else:
        resp = client.post(RECONFIRM, {"project_ids": [str(project.pk)]}, format="json")

    assert resp.status_code == 403
    project.refresh_from_db()
    assert (project.commitment_date, project.health_reported_at) == (None, None)
    assert not Project.objects.filter(name="N").exists()
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert refused.principal_id == owner.pk


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("field", [{"commitment_date": "2026-06-12"}, {"health": "ON_TRACK"}])
def test_a_token_cannot_import_what_it_may_not_write(field: dict[str, str]) -> None:
    owner = User.objects.create_user(username="hb-import", password="pw")
    seed = {"program": {"slug": "p"}, "projects": [{"slug": "a", "name": "A", **field}]}
    resp = _bearer(_token(owner)).post("/api/v1/programs/import/", seed, format="json")
    assert resp.status_code == 403, resp.data
    assert "requires a person" in str(resp.data)
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).count() == 1

    # Without either field the same document reaches the validator, for a token too.
    del seed["projects"][0][next(iter(field))]
    resp = _bearer(_token(owner)).post("/api/v1/programs/import/", seed, format="json")
    assert resp.status_code == 400


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    "extra",
    [
        {"projects": [{"slug": "a", "name": "A", "baselines": [{"name": "B", "is_active": True}]}]},
        {
            "projects": [{"slug": "a", "name": "A"}],
            "events": [{"action": "baseline.capture", "target": "project:a", "is_active": True}],
        },
    ],
    ids=["declared", "replayed"],
)
def test_a_token_cannot_import_an_active_baseline(extra: dict[str, Any]) -> None:
    owner = User.objects.create_user(username="hb-import-bl", password="pw")
    seed = {"program": {"slug": "p"}, **extra}
    client = _bearer(_token(owner))
    assert client.post("/api/v1/programs/import/", seed, format="json").status_code == 403
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).count() == 1

    # An inactive one is only a comparison, so the same document reaches the validator.
    for entry in extra.get("events", extra["projects"][0].get("baselines")):
        entry["is_active"] = False
    assert client.post("/api/v1/programs/import/", seed, format="json").status_code == 400


# ── every other write that moves the commitment ─────────────────────────────


LATER = "2027-01-29"


def _commitment_setup(owner: Any) -> tuple[Program, Project]:
    """A critical draft project measured against its program's target date."""
    program = create_program(
        name="Prog", description="", methodology=Methodology.HYBRID, created_by=owner
    )
    Program.objects.filter(pk=program.pk).update(target_date=COMMITMENT)
    program.refresh_from_db()
    project = _project(Calendar.objects.create(name="C"), "P", owner, program=program)
    _forecast(project, 30)
    return program, project


def _commitment_call(call: str, program: Program, project: Project, owner: Any) -> tuple[Any, ...]:
    """(method, url, body) of one write that moves ``project``'s commitment."""
    prog_url, proj_url = f"/api/v1/programs/{program.pk}/", f"/api/v1/projects/{project.pk}/"
    if call == "program date":
        return "patch", prog_url, {"target_date": LATER}
    if call == "program date cleared":
        return "patch", prog_url, {"target_date": None}
    if call == "program create":
        return "post", "/api/v1/programs/", {"name": "New", "target_date": LATER}
    if call == "program delete":
        return "delete", prog_url, None
    if call == "program split":
        body = {"splits": [{"name": "Sub", "project_ids": [str(project.pk)]}]}
        return "post", f"{prog_url}split/", body
    if call == "program restore":
        delete_program_cascade(program.pk, actor=owner)
        return "post", f"{prog_url}restore/", None
    if call == "program move":
        other = create_program(
            name="Later", description="", methodology=Methodology.HYBRID, created_by=owner
        )
        Program.objects.filter(pk=other.pk).update(target_date=LATER)
        return "patch", proj_url, {"program": str(other.pk)}
    if call == "leave program":
        return "patch", proj_url, {"program": None}
    if call == "commit":
        return "post", f"{proj_url}commit/", None
    if call == "baseline decision":
        body = {"kind": "kept", "expected_open_count": 0}
        return "post", f"{proj_url}baseline-decisions/", body
    _baseline(project, COMMITMENT)
    baseline = Baseline.objects.get(project=project)
    if call == "baseline activate":
        Baseline.objects.filter(pk=baseline.pk).update(is_active=False)
        return "post", f"{proj_url}baselines/{baseline.pk}/activate/", None
    assert call == "baseline delete"
    return "delete", f"{proj_url}baselines/{baseline.pk}/", None


COMMITMENT_CALLS = [
    "program date",
    "program date cleared",
    "program create",
    "program delete",
    "program split",
    "program restore",
    "program move",
    "leave program",
    "commit",
    "baseline decision",
    "baseline activate",
    "baseline delete",
]


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("call", COMMITMENT_CALLS)
def test_a_token_cannot_move_the_commitment(call: str) -> None:
    """The owner's token is refused with one audit row, and nothing it aimed at moved."""
    owner = User.objects.create_user(username="hb-line", password="pw")
    program, project = _commitment_setup(owner)
    draft = Project.objects.filter(pk=project.pk)
    draft.update(lifecycle="draft")
    method, url, body = _commitment_call(call, program, project, owner)

    def state() -> Any:
        return (
            list(Program.objects.order_by("pk").values("pk", "target_date", "is_deleted")),
            list(draft.values("program_id", "commitment_date", "lifecycle")),
            list(Baseline.objects.values("pk", "is_active", "is_deleted")),
        )

    before = state()
    resp = getattr(_bearer(_token(owner)), method)(url, body, format="json")
    assert resp.status_code == 403, resp.data
    assert "requires a person" in str(resp.data)
    assert state() == before
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert refused.principal_id == owner.pk


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("call", [c for c in COMMITMENT_CALLS if c != "baseline decision"])
def test_a_person_can_still_move_the_commitment(call: str) -> None:
    """The same calls signed in, so the refusals above are about the credential."""
    owner = User.objects.create_user(username="hb-person", password="pw")
    program, project = _commitment_setup(owner)
    Project.objects.filter(pk=project.pk).update(lifecycle="draft")
    method, url, body = _commitment_call(call, program, project, owner)
    resp = getattr(_client(owner), method)(url, body, format="json")
    assert resp.status_code in (200, 201, 204), resp.data


@pytest.mark.django_db(transaction=True)
def test_a_token_cannot_detach_a_trashed_project_from_its_commitment() -> None:
    """Trash the project, delete its program, restore it: the same move in three steps.

    A person takes the first step, since a token may not trash a committed project.
    The program delete must still see the project while it is in Trash.
    """
    owner = User.objects.create_user(username="hb-trash", password="pw")
    program, project = _commitment_setup(owner)
    client = _bearer(_token(owner))
    assert client.delete(f"/api/v1/projects/{project.pk}/").status_code == 403
    assert _client(owner).delete(f"/api/v1/projects/{project.pk}/").status_code == 204
    assert client.delete(f"/api/v1/programs/{program.pk}/").status_code == 403
    assert client.post(f"/api/v1/projects/{project.pk}/restore/").status_code == 200
    project.refresh_from_db()
    assert project.program_id == program.pk


@pytest.mark.django_db(transaction=True)
def test_a_token_may_still_change_other_program_fields_and_comparison_baselines() -> None:
    owner = User.objects.create_user(username="hb-other", password="pw")
    program, project = _commitment_setup(owner)
    client = _bearer(_token(owner))
    resp = client.patch(f"/api/v1/programs/{program.pk}/", {"description": "x"}, format="json")
    assert resp.status_code == 200, resp.data
    baselines = f"/api/v1/projects/{project.pk}/baselines/"
    created = client.post(baselines, {"name": "Compare"}, format="json")
    assert created.status_code == 201, created.data
    assert created.data["is_active"] is False
    assert client.delete(f"{baselines}{created.data['id']}/").status_code == 204


# ── deleting the committed project itself ───────────────────────────────────


REPLACE_SOURCES = ["program date", "active baseline", "project date"]


def _commit_to(project: Project, source: str | None) -> None:
    """Leave ``project`` with a commitment from ``source`` alone, or with none."""
    if source != "program date":
        Program.objects.filter(pk=project.program_id).update(target_date=None)
    if source == "active baseline":
        _baseline(project, COMMITMENT)
    elif source == "project date":
        Project.objects.filter(pk=project.pk).update(commitment_date=COMMITMENT)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("force", [False, True], ids=["trash", "for good"])
@pytest.mark.parametrize("source", REPLACE_SOURCES)
def test_only_a_person_deletes_a_project_that_holds_a_commitment(source: str, force: bool) -> None:
    owner = User.objects.create_user(username="hb-delete", password="pw")
    _program, project = _commitment_setup(owner)
    _commit_to(project, source)
    Project.objects.filter(pk=project.pk).update(is_archived=force)
    url = f"/api/v1/projects/{project.pk}/{'?force=true' if force else ''}"

    resp = _bearer(_token(owner)).delete(url)

    assert resp.status_code == 403, resp.data
    assert "Deleting a project that holds a commitment" in str(resp.data)
    project.refresh_from_db()
    assert project.is_deleted is False
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert refused.principal_id == owner.pk

    assert _client(owner).delete(url).status_code == 204
    assert not Project.objects.filter(pk=project.pk, is_deleted=False).exists()


@pytest.mark.django_db(transaction=True)
def test_a_token_cannot_turn_a_project_green_by_replacing_it() -> None:
    """Delete the late project, create one measured against the program's later date."""
    owner = User.objects.create_user(username="hb-recreate", password="pw")
    program, project = _commitment_setup(owner)
    Program.objects.filter(pk=program.pk).update(target_date=LATER)
    Project.objects.filter(pk=project.pk).update(commitment_date=COMMITMENT)
    client = _bearer(_token(owner))

    assert client.delete(f"/api/v1/projects/{project.pk}/").status_code == 403
    body = {"name": "P again", "start_date": "2026-01-05", "program": str(program.pk)}
    created = client.post("/api/v1/projects/", body, format="json")

    # Creating stays open. What it cannot do is take the late project's place.
    assert created.status_code == 201, created.data
    assert _summary(owner, project).data["health_band"] == "critical"
    assert _rollup(owner, program)["health_band"] == "critical"


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("force", [False, True], ids=["trash", "for good"])
def test_a_token_may_delete_a_project_that_holds_no_commitment(force: bool) -> None:
    owner = User.objects.create_user(username="hb-delete-free", password="pw")
    _program, project = _commitment_setup(owner)
    _commit_to(project, None)
    Project.objects.filter(pk=project.pk).update(is_archived=force)
    url = f"/api/v1/projects/{project.pk}/{'?force=true' if force else ''}"
    assert _bearer(_token(owner)).delete(url).status_code == 204
    assert not AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).exists()


# ── moving a committed project out of its program, or archiving it ──────────


LEAVE_CALLS = ["program move", "leave program", "program delete", "program split"]


def _take_away_call(call: str, program: Program, project: Project, owner: Any) -> tuple[Any, ...]:
    if call == "archive":
        return "post", f"/api/v1/projects/{project.pk}/archive/", None
    method, url, body = _commitment_call(call, program, project, owner)
    if call == "program move":
        # An undated destination, so only the project's own commitment is in question.
        Program.objects.filter(pk=body["program"]).update(target_date=None)
    return method, url, body


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("call", [*LEAVE_CALLS, "archive"])
@pytest.mark.parametrize("source", REPLACE_SOURCES)
def test_only_a_person_takes_a_committed_project_away(source: str, call: str) -> None:
    owner = User.objects.create_user(username="hb-away", password="pw")
    program, project = _commitment_setup(owner)
    _commit_to(project, source)
    method, url, body = _take_away_call(call, program, project, owner)

    def state() -> Any:
        return (
            Project.objects.values("program_id", "is_archived", "server_version").get(
                pk=project.pk
            ),
            list(Program.objects.order_by("pk").values("pk", "is_deleted", "is_closed")),
        )

    before = state()
    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast:
        resp = getattr(_bearer(_token(owner)), method)(url, body, format="json")
    assert resp.status_code == 403, resp.data
    verb = "Archiving" if call == "archive" else "Moving"
    assert str(resp.data["detail"]).startswith(f"{verb} a project that holds a commitment")
    assert state() == before
    broadcast.assert_not_called()
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert refused.principal_id == owner.pk

    assert getattr(_client(owner), method)(url, body, format="json").status_code in (200, 204)
    assert state() != before


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("call", [*LEAVE_CALLS, "archive"])
def test_a_token_may_take_away_a_project_that_holds_no_commitment(call: str) -> None:
    owner = User.objects.create_user(username="hb-away-free", password="pw")
    program, project = _commitment_setup(owner)
    _commit_to(project, None)
    method, url, body = _take_away_call(call, program, project, owner)
    resp = getattr(_bearer(_token(owner)), method)(url, body, format="json")
    assert resp.status_code in (200, 204), resp.data
    assert not AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).exists()


@pytest.mark.django_db(transaction=True)
def test_a_token_cannot_turn_a_program_green_by_moving_its_late_project_out() -> None:
    owner = User.objects.create_user(username="hb-moveout", password="pw")
    program, project = _commitment_setup(owner)
    _commit_to(project, "project date")
    client = _bearer(_token(owner))
    url = f"/api/v1/projects/{project.pk}/"
    assert client.patch(url, {"program": None}, format="json").status_code == 403
    assert _rollup(owner, program)["health_band"] == "critical"


@pytest.mark.django_db(transaction=True)
def test_a_token_may_put_a_committed_project_into_a_program_and_resend_it() -> None:
    """Joining adds the project to a band, and naming the program it is in moves nothing."""
    owner = User.objects.create_user(username="hb-join", password="pw")
    program, project = _commitment_setup(owner)
    _commit_to(project, "project date")
    Project.objects.filter(pk=project.pk).update(program=None)
    client = _bearer(_token(owner))
    url = f"/api/v1/projects/{project.pk}/"
    for _attempt in ("join", "resend"):
        resp = client.patch(url, {"program": str(program.pk)}, format="json")
        assert resp.status_code == 200, resp.data
    project.refresh_from_db()
    assert project.program_id == program.pk


@pytest.mark.django_db(transaction=True)
def test_a_token_may_split_out_the_uncommitted_projects_only() -> None:
    owner = User.objects.create_user(username="hb-split", password="pw")
    program, late = _commitment_setup(owner)
    _commit_to(late, "project date")
    free = _project(late.calendar, "Free", owner, program=program)
    resp = _bearer(_token(owner)).post(
        f"/api/v1/programs/{program.pk}/split/",
        {"splits": [{"name": "Sub", "project_ids": [str(free.pk)]}]},
        format="json",
    )
    assert resp.status_code == 200, resp.data
    late.refresh_from_db()
    assert late.program_id == program.pk


@pytest.mark.django_db(transaction=True)
def test_a_token_may_repeat_an_archive_and_undo_it() -> None:
    """Nothing is hidden by archiving an archived project, and unarchiving shows it again."""
    owner = User.objects.create_user(username="hb-rearchive", password="pw")
    _program, project = _commitment_setup(owner)
    client = _bearer(_token(owner))
    url = f"/api/v1/projects/{project.pk}/"
    assert _client(owner).post(f"{url}archive/").status_code == 200
    assert client.post(f"{url}archive/").status_code == 200
    assert client.post(f"{url}unarchive/").status_code == 200


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("call", ["project delete", *LEAVE_CALLS, "archive"])
def test_a_commitment_filed_while_a_token_is_deciding_still_refuses_it(call: str) -> None:
    """The token waits for the row a person is writing, then reads what they wrote."""
    owner = User.objects.create_user(username="hb-delete-race", password="pw")
    program, project = _commitment_setup(owner)
    _commit_to(project, None)
    if call == "project delete":
        method, url, body = "delete", f"/api/v1/projects/{project.pk}/", None
    else:
        method, url, body = _take_away_call(call, program, project, owner)
    client = _bearer(_token(owner))
    statuses: list[int] = []

    def write() -> None:
        try:
            statuses.append(getattr(client, method)(url, body, format="json").status_code)
        finally:
            connection.close()

    worker = threading.Thread(target=write)
    with transaction.atomic():
        Project.objects.filter(pk=project.pk).update(commitment_date=COMMITMENT)
        worker.start()
        deadline = time.monotonic() + 15
        blocked = False
        while not blocked and worker.is_alive() and time.monotonic() < deadline:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_stat_clear_snapshot()")
                cursor.execute(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE"
                    " datname = current_database() AND wait_event_type = 'Lock')"
                )
                blocked = cursor.fetchone()[0]
    worker.join(timeout=30)

    assert blocked
    assert statuses == [403]
    project.refresh_from_db()
    assert (project.is_deleted, project.is_archived) == (False, False)
    assert (project.program_id, project.commitment_date) == (program.pk, COMMITMENT)


def _race(person: Any, call: Any) -> int:
    """Run ``call`` while ``person``'s write is still uncommitted, and return its status.

    The request must be seen to wait on a lock before the person commits, so it has
    already read what it read without one.
    """
    statuses: list[int] = []

    def request() -> None:
        try:
            statuses.append(call().status_code)
        finally:
            connection.close()

    worker = threading.Thread(target=request)
    with transaction.atomic():
        person()
        worker.start()
        deadline = time.monotonic() + 15
        blocked = False
        while not blocked and worker.is_alive() and time.monotonic() < deadline:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_stat_clear_snapshot()")
                cursor.execute(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE"
                    " datname = current_database() AND wait_event_type = 'Lock')"
                )
                blocked = cursor.fetchone()[0]
    worker.join(timeout=30)

    assert blocked
    return statuses[0]


@pytest.mark.django_db(transaction=True)
def test_a_committed_project_moved_in_while_a_token_splits_it_out_stays() -> None:
    """The split's list of leaving projects is read under the program lock."""
    owner = User.objects.create_user(username="hb-split-race", password="pw")
    program, _member = _commitment_setup(owner)
    incoming = _project(Calendar.objects.create(name="c2"), "Incoming", owner)
    _commit_to(incoming, "commitment_date")
    client = _bearer(_token(owner))
    body = {"splits": [{"name": "Away", "project_ids": [str(incoming.pk)]}]}

    def move_in() -> None:
        Project.objects.filter(pk=incoming.pk).update(program=program)
        # The foreign key is deferred: its share lock on the program row is taken at
        # commit, so take it now to hold the person at that point.
        with connection.cursor() as cursor:
            cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")

    status = _race(
        move_in,
        lambda: client.post(f"/api/v1/programs/{program.pk}/split/", body, format="json"),
    )

    assert status == 403
    incoming.refresh_from_db()
    assert incoming.program_id == program.pk


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("send", ["name", "program", "delete"])
def test_a_token_project_write_does_not_erase_a_commitment_being_filed(send: str) -> None:
    """The write saves every column, so it has to save the person's."""
    owner = User.objects.create_user(username="hb-patch-race", password="pw")
    program, project = _commitment_setup(owner)
    # A delete is refused once a date is filed, so there the person takes one away.
    _commit_to(project, "project date" if send == "delete" else None)
    filed = None if send == "delete" else COMMITMENT
    client = _bearer(_token(owner))
    body = {"name": "Renamed"} if send == "name" else {"program": str(program.pk)}
    url = f"/api/v1/projects/{project.pk}/"

    status = _race(
        lambda: Project.objects.filter(pk=project.pk).update(
            commitment_date=filed, description="Filed by a person"
        ),
        lambda: client.delete(url) if send == "delete" else client.patch(url, body, format="json"),
    )

    assert status == (204 if send == "delete" else 200)
    project.refresh_from_db()
    assert (project.commitment_date, project.description) == (filed, "Filed by a person")


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("route", ["", "rollup-config/", "risk-policy/"])
def test_a_token_program_write_does_not_put_back_an_old_target_date(route: str) -> None:
    owner = User.objects.create_user(username="hb-program-race", password="pw")
    program, _project_row = _commitment_setup(owner)
    later = COMMITMENT + datetime.timedelta(days=7)
    client = _bearer(_token(owner))

    status = _race(
        lambda: Program.objects.filter(pk=program.pk).update(target_date=later),
        lambda: client.patch(f"/api/v1/programs/{program.pk}/{route}", {}, format="json"),
    )

    assert status == 200
    program.refresh_from_db()
    assert program.target_date == later


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(("method", "expected"), [("patch", 200), ("delete", 403)])
def test_a_token_baseline_write_sees_an_activation_it_waited_for(
    method: str, expected: int
) -> None:
    """A rename must not switch the baseline back off, and a delete must not take it."""
    owner = User.objects.create_user(username="hb-baseline-race", password="pw")
    _program, project = _commitment_setup(owner)
    Project.objects.filter(pk=project.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    baseline = Baseline.objects.create(project=project, name="v1", is_active=False)
    Baseline.objects.filter(project=project).update(is_active=False)
    client = _bearer(_token(owner))
    url = f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/"

    def activate() -> None:
        # The locks ``BaselineActivateView`` holds: the project row, then the baseline.
        Project.objects.select_for_update().get(pk=project.pk)
        Baseline.objects.filter(pk=baseline.pk).update(is_active=True)

    status = _race(
        activate,
        lambda: getattr(client, method)(url, {"name": "v2"}, format="json"),
    )

    assert status == expected
    baseline.refresh_from_db()
    assert (baseline.is_active, baseline.is_deleted) == (True, False)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    ("change", "expected"),
    [({"lifecycle": ProjectLifecycle.ACTIVE}, 409), ({"is_deleted": True}, 404)],
    ids=["committed", "deleted"],
)
def test_an_activation_that_waited_judges_the_project_it_locked(
    change: dict[str, Any], expected: int
) -> None:
    """A commit or delete landing while the activation waits must not be overwritten."""
    owner = User.objects.create_user(username="hb-activate-race", password="pw")
    _program, project = _commitment_setup(owner)
    Project.objects.filter(pk=project.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    old = Baseline.objects.create(project=project, name="old", is_active=False)
    committed = Baseline.objects.create(project=project, name="v1", is_active=False)
    Baseline.objects.filter(project=project).update(is_active=False)
    Baseline.objects.filter(pk=committed.pk).update(is_active=True)
    client = APIClient()
    client.force_authenticate(user=owner)
    statuses: list[int] = []

    def activate() -> None:
        try:
            url = f"/api/v1/projects/{project.pk}/baselines/{old.pk}/activate/"
            statuses.append(client.post(url).status_code)
        finally:
            connection.close()

    worker = threading.Thread(target=activate)
    with transaction.atomic():
        Project.objects.filter(pk=project.pk).update(**change)
        worker.start()
        deadline = time.monotonic() + 15
        blocked = False
        while not blocked and worker.is_alive() and time.monotonic() < deadline:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_stat_clear_snapshot()")
                cursor.execute(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE"
                    " datname = current_database() AND wait_event_type = 'Lock')"
                )
                blocked = cursor.fetchone()[0]
    worker.join(timeout=30)

    assert blocked
    assert statuses == [expected]
    assert Baseline.objects.get(pk=committed.pk).is_active
    assert not Baseline.objects.get(pk=old.pk).is_active


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("trashed", [False, True])
def test_removing_a_sample_cannot_delete_a_committed_real_project(trashed: bool) -> None:
    """Sample projects stay disposable to a token; a real one moved in beside them is not."""
    owner = User.objects.create_user(username="hb-unsample", password="pw")
    program, sample = _commitment_setup(owner)
    Project.objects.filter(pk=sample.pk).update(is_sample=True)
    real = _project(sample.calendar, "Real", owner, program=program, commitment_date=COMMITMENT)
    if trashed:
        assert _client(owner).delete(f"/api/v1/projects/{real.pk}/").status_code == 204
    url = f"/api/v1/programs/{program.pk}/remove-sample/"
    client = _bearer(_token(owner))

    resp = client.post(url)
    assert resp.status_code == 403, resp.data
    assert Project.objects.filter(pk__in=[real.pk, sample.pk]).count() == 2
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).count() == 1

    # With only the committed sample left, the same token may remove it.
    Project.objects.filter(pk=real.pk).update(program=None)
    assert client.post(url).status_code == 204
    assert not Project.objects.filter(pk=sample.pk).exists()


@pytest.mark.django_db(transaction=True)
def test_a_token_cannot_reset_a_workspace_that_holds_a_commitment() -> None:
    owner = User.objects.create_user(username="hb-reset", password="pw")
    workspace = Workspace.load()
    WorkspaceMembership.objects.create(workspace=workspace, user=owner, role=WorkspaceRole.OWNER)
    _program, project = _commitment_setup(owner)
    client = _bearer(_token(owner))
    headers = {"X-Confirm-Workspace": workspace.name}

    resp = client.delete("/api/v1/workspace/", headers=headers)
    assert resp.status_code == 403, resp.data
    assert "Deleting a project that holds a commitment" in str(resp.data)
    assert Project.objects.filter(pk=project.pk).exists()
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert (refused.principal_id, refused.object_type) == (owner.pk, "Project")

    _commit_to(project, None)
    assert client.delete("/api/v1/workspace/", headers=headers).status_code == 204
    assert not Project.objects.exists()


# ── a rebuild that drops the commitment without naming it ───────────────────


def _replace_setup(owner: Any, source: str) -> tuple[Program, Project, dict[str, Any]]:
    """A program whose one project is critical against ``source``, and a clean re-import of it.

    The document is the program's own export with every commitment taken out, so the
    only thing that can refuse it is what the program it replaces holds.
    """
    program, project = _commitment_setup(owner)
    _commit_to(project, source)
    program.refresh_from_db()
    document = json.loads(json.dumps(export_program(program), default=str))
    for entry in document["projects"]:
        entry.pop("baselines", None)
        entry.pop("commitment_date", None)
    document.pop("events", None)
    assert not program_views._seed_sets_human_only_fields(document)
    return program, project, {**document, "replace": True, "expected_program_id": str(program.pk)}


def _replace_state(project: Project) -> Any:
    return (
        list(Program.objects.order_by("pk").values("pk", "target_date", "is_deleted")),
        list(Project.objects.order_by("pk").values("pk", "program_id", "is_deleted")),
        list(Baseline.objects.values("pk", "is_active", "is_deleted")),
        ProgramImportJob.objects.count(),
    )


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("source", REPLACE_SOURCES)
def test_a_token_cannot_replace_a_program_that_holds_a_commitment(source: str) -> None:
    """A clean document over a committed program: refused before anything is stored."""
    owner = User.objects.create_user(username="hb-replace", password="pw")
    _program, project, body = _replace_setup(owner, source)
    before = _replace_state(project)

    with patch("trueppm_api.apps.projects.services.store_seed_payload") as stored:
        resp = _bearer(_token(owner)).post("/api/v1/programs/import/", body, format="json")

    assert resp.status_code == 403, resp.data
    assert "requires a person" in str(resp.data)
    assert _replace_state(project) == before
    stored.assert_not_called()
    refused = AgentAction.objects.get(verdict=AgentActionVerdict.REFUSED)
    assert refused.principal_id == owner.pk


@pytest.mark.django_db(transaction=True)
def test_a_commitment_filed_while_the_replace_was_deciding_still_refuses_it() -> None:
    """The first check is unlocked. The one under the row lock decides, and cleans up."""
    owner = User.objects.create_user(username="hb-replace-race", password="pw")
    _program, project, body = _replace_setup(owner, "project date")
    before = _replace_state(project)
    real = health_band.program_holds_commitment

    def unseen_until_locked(candidate: Program, *, lock: bool = False) -> bool:
        return lock and real(candidate, lock=lock)

    with (
        patch.object(health_band, "program_holds_commitment", unseen_until_locked),
        patch.object(program_views, "_discard_seed_payload") as discarded,
    ):
        resp = _bearer(_token(owner)).post("/api/v1/programs/import/", body, format="json")

    assert resp.status_code == 403, resp.data
    assert _replace_state(project) == before
    discarded.assert_called_once()
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).count() == 1


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("source", REPLACE_SOURCES)
def test_a_person_can_still_replace_a_program_that_holds_a_commitment(source: str) -> None:
    """The same document signed in, so the refusal above is about the credential."""
    owner = User.objects.create_user(username="hb-replace-person", password="pw")
    _program, project, body = _replace_setup(owner, source)
    resp = _client(owner).post("/api/v1/programs/import/", body, format="json")
    assert resp.status_code == 202, resp.data
    project.refresh_from_db()
    assert (project.is_deleted, project.program_id) == (True, None)


@pytest.mark.django_db(transaction=True)
def test_a_token_may_replace_a_program_that_holds_no_commitment() -> None:
    """The guard is about the commitment: with none to lose, a token's re-import goes ahead."""
    owner = User.objects.create_user(username="hb-replace-free", password="pw")
    _program, project, body = _replace_setup(owner, "project date")
    Project.objects.filter(pk=project.pk).update(commitment_date=None)
    resp = _bearer(_token(owner)).post("/api/v1/programs/import/", body, format="json")
    assert resp.status_code == 202, resp.data
    assert not AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).exists()


@pytest.mark.django_db(transaction=True)
def test_a_token_may_still_reload_and_shift_bundled_sample_data() -> None:
    """Left open on purpose (ADR-1464): the rebuild carries the bundled file's commitments."""
    owner = User.objects.create_user(username="hb-sample", password="pw")
    loaded = _client(owner).post("/api/v1/programs/load-sample/", {}, format="json")
    assert loaded.status_code == 201, loaded.data
    client = _bearer(_token(owner))

    shift = client.post(f"/api/v1/programs/{loaded.data['program']['id']}/shift-sample-dates/")
    reload = client.post("/api/v1/programs/load-sample/", {}, format="json")

    assert (shift.status_code, reload.status_code) == (200, 201), (shift.data, reload.data)


# ── the report's note ───────────────────────────────────────────────────────


@pytest.mark.django_db
@pytest.mark.parametrize("before", [Health.AUTO, Health.AT_RISK])
def test_a_note_without_a_report_is_refused(calendar: Calendar, pm: Any, before: Health) -> None:
    project = _project(calendar, "P", pm, health=before)
    url = f"/api/v1/projects/{project.pk}/"
    body = {"health_report_note": "why"} | ({"health": "AUTO"} if before != Health.AUTO else {})
    resp = _client(pm).patch(url, body, format="json")
    assert resp.status_code == 400
    assert "health_report_note" in resp.data
    project.refresh_from_db()
    assert (project.health, project.health_report_note) == (before, "")
    # A blank note clears nothing and asserts nothing, so a full-form save still works.
    resp = _client(pm).patch(url, {"health": "AUTO", "health_report_note": ""}, format="json")
    assert resp.status_code == 200


@pytest.mark.django_db
def test_a_note_can_be_edited_on_a_standing_report(calendar: Calendar, pm: Any) -> None:
    project = _project(calendar, "P", pm, health=Health.AT_RISK)
    resp = _client(pm).patch(
        f"/api/v1/projects/{project.pk}/", {"health_report_note": "Vendor slipped"}, format="json"
    )
    assert resp.status_code == 200, resp.data
    assert _summary(pm, project).data["health_report_note"] == "Vendor slipped"


@pytest.mark.django_db(transaction=True)
def test_a_token_may_still_change_other_fields() -> None:
    owner = User.objects.create_user(username="hb-token2", password="pw")
    project = _project(Calendar.objects.create(name="C"), "P", owner)
    resp = _bearer(_token(owner)).patch(
        f"/api/v1/projects/{project.pk}/", {"description": "from CI"}, format="json"
    )
    assert resp.status_code == 200, resp.data


# ── batch reconfirm ─────────────────────────────────────────────────────────


def test_reconfirm_judges_each_project_on_its_own(
    pm: Any, calendar: Calendar, django_capture_on_commit_callbacks: Any
) -> None:
    old = timezone.now() - timedelta(days=30)
    kw = {"health": Health.AT_RISK, "health_reported_at": old}
    mine = _project(calendar, "Mine", pm, Role.ADMIN, **kw)
    member = _project(calendar, "Member", pm, Role.SCHEDULER, **kw)
    stranger = _project(calendar, "Stranger", **kw)
    archived = _project(calendar, "Archived", pm, is_archived=True, **kw)
    auto = _project(calendar, "Auto", pm)
    missing = "00000000-0000-4000-8000-000000000000"
    ids = [str(p.pk) for p in (mine, member, stranger, archived, auto)] + [missing]
    version = mine.server_version
    history = mine.history.count()

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = _client(pm).post(RECONFIRM, {"project_ids": [*ids, ids[0]]}, format="json")

    assert resp.status_code == 200, resp.data
    assert [(r["project_id"], r["status"]) for r in resp.json()["results"]] == list(
        zip(
            ids,
            ["reconfirmed", "forbidden", "not_found", "archived", "no_report", "not_found"],
            strict=True,
        )
    )
    for project in (mine, member, stranger, archived):
        project.refresh_from_db()
    assert mine.health_reported_at > old
    assert {member.health_reported_at, stranger.health_reported_at} == {old}
    assert archived.health_reported_at == old
    assert mine.server_version > version
    assert mine.history.count() == history + 1
    broadcast.assert_called_once_with(str(mine.pk), "project_updated", {"id": str(mine.pk)})


@pytest.mark.parametrize(
    "body", [{}, {"project_ids": []}, {"project_ids": ["nope"]}, {"project_ids": "x"}, []]
)
def test_reconfirm_refuses_a_malformed_body(pm: Any, body: Any) -> None:
    assert _client(pm).post(RECONFIRM, body, format="json").status_code == 400


# ── the program ─────────────────────────────────────────────────────────────


def _rollup(user: Any, program: Program) -> Any:
    resp = _client(user).get(f"/api/v1/programs/{program.pk}/rollup/")
    assert resp.status_code == 200, resp.data
    return resp.json()


def test_program_takes_its_worst_child_and_discloses_the_rest(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    fine = _project(calendar, "Fine", pm, program=program, commitment_date=COMMITMENT)
    late = _project(calendar, "Late", pm, program=program, commitment_date=COMMITMENT)
    _project(calendar, "Unknown", pm, program=program)
    _project(calendar, "Reported", pm, program=program, health=Health.AT_RISK)
    oldest = _forecast(fine, -2)
    MonteCarloRun.objects.filter(pk=oldest.pk).update(taken_at=timezone.now() - timedelta(days=3))
    oldest.refresh_from_db()
    run = _forecast(late, 9)

    body = _rollup(pm, program)

    assert (body["health_band"], body["health_reason"]) == ("critical", None)
    derivation = body["derivation"]
    assert derivation["rule"] == "worst"
    assert (derivation["total"], derivation["computable"], derivation["reported"]) == (4, 3, 1)
    assert derivation["driver_project"]["id"] == str(late.pk)
    assert derivation["driver_project"]["derivation"]["mc_run_id"] == str(run.pk)
    assert body["health_as_of"] == oldest.taken_at.isoformat()


def test_program_with_nothing_to_measure_says_so(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    assert _rollup(pm, program)["health_reason"] == "no_projects"
    _project(calendar, "Unknown", pm, program=program)
    body = _rollup(pm, program)
    assert (body["health_band"], body["health_reason"]) == (
        "not_computable",
        "no_child_computable",
    )
    assert body["derivation"]["driver_project"] is None
    assert body["derivation"]["driver_restricted"] is False


def test_a_project_the_caller_cannot_open_is_not_named_as_the_driver(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    hidden = _project(calendar, "Secret", program=program, commitment_date=COMMITMENT)
    _forecast(hidden, 20)
    body = _rollup(pm, program)
    assert body["health_band"] == "critical"
    assert body["derivation"]["driver_project"] is None
    assert body["derivation"]["driver_restricted"] is True
    assert "Secret" not in str(body["derivation"])


def test_the_program_band_costs_the_same_for_one_project_or_many(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    """The band's own reads. The rest of the rollup has per-project reads of its own."""

    def add(name: str) -> None:
        project = _project(calendar, name, pm, program=program)
        _baseline(project, COMMITMENT, at_start=True)
        _forecast(project, 2)

    def facts() -> dict[str, Any]:
        projects = list(Project.objects.filter(program=program).select_related("program"))
        return program_health_facts(projects, accessible_project_ids={p.pk for p in projects})

    add("one")
    facts()  # warm the workspace singletons, which are read once per process
    with CaptureQueriesContext(connection) as one:
        facts()
    for i in range(4):
        add(f"more {i}")
    with CaptureQueriesContext(connection) as many:
        assert facts()["derivation"]["total"] == 5
    assert len(many) == len(one)


# ── the program list: many programs, one read ───────────────────────────────

PROGRAM_SUMMARY = "/api/v1/programs/health-summary/"
PROGRAM_HEALTH_FIELDS = ("health_band", "band_basis", "health_reason", "health_as_of", "derivation")


def _program_rows(client: APIClient, query: str = "") -> dict[str, Any]:
    resp = client.get(PROGRAM_SUMMARY + query)
    assert resp.status_code == 200, resp.data
    return {row["id"]: row for row in resp.json()["results"]}


def _health_of(body: dict[str, Any]) -> dict[str, Any]:
    return {key: body[key] for key in PROGRAM_HEALTH_FIELDS}


def test_each_program_row_is_its_own_overview_band(pm: Any, calendar: Calendar) -> None:
    """Over every state the band can be in, including one driver the caller cannot open."""

    def make(name: str, **kw: Any) -> Program:
        made = create_program(name=name, description="", methodology="HYBRID", created_by=pm)
        Program.objects.filter(pk=made.pk).update(**kw)
        return made

    empty = make("empty")
    unmeasured = make("unmeasured")
    _project(calendar, "No forecast", pm, program=unmeasured, commitment_date=COMMITMENT)
    on_track = make("on track")
    _forecast(_project(calendar, "A", pm, program=on_track, commitment_date=COMMITMENT), -1)
    at_risk = make("at risk", target_date=COMMITMENT)
    _forecast(_project(calendar, "B", pm, program=at_risk), 3)
    # The aggregation policy decides program_health, never this band (Decision 4).
    critical = make("critical", rollup_aggregation_policy="average")
    for name, late in (("C1", -5), ("C2", -5), ("C3", 30)):
        _forecast(_project(calendar, name, pm, program=critical, commitment_date=COMMITMENT), late)
    reported = make("reported")
    _project(calendar, "D", pm, program=reported, health=Health.CRITICAL)
    hidden = make("hidden driver")
    _forecast(_project(calendar, "Secret", program=hidden, commitment_date=COMMITMENT), 20)
    _forecast(_project(calendar, "Open", pm, program=hidden, commitment_date=COMMITMENT), -1)
    draft = make("draft only")
    _project(
        calendar,
        "Draft",
        pm,
        program=draft,
        health=Health.CRITICAL,
        lifecycle=ProjectLifecycle.DRAFT,
    )

    rows = _program_rows(_client(pm))

    want = {
        empty: ("not_computable", "no_projects"),
        unmeasured: ("not_computable", "no_child_computable"),
        on_track: ("on_track", None),
        at_risk: ("at_risk", None),
        critical: ("critical", None),
        reported: ("critical", None),
        hidden: ("critical", None),
        draft: ("not_computable", "no_projects"),
    }
    assert set(rows) == {str(p.pk) for p in want}
    for prog, (band, reason) in want.items():
        row = rows[str(prog.pk)]
        assert (row["health_band"], row["health_reason"]) == (band, reason), row["name"]
        assert _health_of(row) == _health_of(_rollup(pm, prog)), row["name"]
        assert set(row) == {"id", "name", *PROGRAM_HEALTH_FIELDS}
    assert rows[str(hidden.pk)]["derivation"]["driver_restricted"] is True
    assert "Secret" not in json.dumps(rows)


def test_the_program_list_costs_the_same_for_one_program_or_many(
    pm: Any, calendar: Calendar
) -> None:
    def add(name: str, projects: int) -> None:
        prog = create_program(name=name, description="", methodology="HYBRID", created_by=pm)
        for i in range(projects):
            project = _project(calendar, f"{name}-{i}", pm, program=prog)
            _baseline(project, COMMITMENT, at_start=True)
            _forecast(project, 2)

    add("one", 1)
    client = _client(pm)
    client.get(PROGRAM_SUMMARY)  # warm the workspace singletons
    with CaptureQueriesContext(connection) as one:
        client.get(PROGRAM_SUMMARY)
    for i in range(4):
        add(f"more {i}", 3)
    with CaptureQueriesContext(connection) as many:
        assert len(_program_rows(client)) == 5
    assert len(many) == len(one)


def test_only_members_get_a_program_row(pm: Any, calendar: Calendar, program: Program) -> None:
    """Membership of the program decides the row; membership of a project decides the name."""
    program.visibility = "WORKSPACE"
    program.save(update_fields=["visibility"])
    project = _project(calendar, "Secret", pm, program=program, commitment_date=COMMITMENT)
    _forecast(project, 20)

    assert APIClient().get(PROGRAM_SUMMARY).status_code == 401

    # A workspace member who can see the program record, and a member of only its project.
    outsider = User.objects.create_user(username="hb-outsider", password="pw")
    WorkspaceMembership.objects.get_or_create(
        user=outsider,
        defaults={"workspace": Workspace.load(), "role": WorkspaceRole.MEMBER},
    )
    assert str(program.pk) in {
        row["id"] for row in _client(outsider).get("/api/v1/programs/").json()["results"]
    }
    on_project = User.objects.create_user(username="hb-on-project", password="pw")
    ProjectMembership.objects.create(project=project, user=on_project, role=Role.OWNER)
    for user in (outsider, on_project):
        assert _program_rows(_client(user)) == {}
        assert _client(user).get(f"/api/v1/programs/{program.pk}/rollup/").status_code != 200

    # A program Viewer with no project: the band, and no name.
    viewer = User.objects.create_user(username="hb-viewer", password="pw")
    membership = ProgramMembership.objects.create(program=program, user=viewer, role=Role.VIEWER)
    row = _program_rows(_client(viewer))[str(program.pk)]
    assert row["health_band"] == "critical"
    assert row["derivation"]["driver_project"] is None
    assert row["derivation"]["driver_restricted"] is True
    assert "Secret" not in json.dumps(row)
    assert _health_of(row) == _health_of(_rollup(viewer, program))

    membership.is_deleted = True
    membership.save(update_fields=["is_deleted"])
    assert _program_rows(_client(viewer)) == {}


def test_a_token_reads_program_bands_minus_what_opted_out(
    pm: Any, calendar: Calendar, program: Program
) -> None:
    open_project = _project(calendar, "Open", pm, program=program, commitment_date=COMMITMENT)
    _forecast(open_project, -1)
    closed = _project(calendar, "Closed", pm, program=program, commitment_date=COMMITMENT)
    _forecast(closed, 20)
    agent = _bearer(_token(pm, scopes=[SCOPE_MCP_READ]))
    path = f"/api/v1/programs/{program.pk}/rollup/"

    row = _program_rows(agent)[str(program.pk)]
    assert row["health_band"] == "critical"
    assert _health_of(row) == _health_of(agent.get(path).json())
    assert agent.post(PROGRAM_SUMMARY, {}, format="json").status_code in (403, 405)

    Project.objects.filter(pk=closed.pk).update(mcp_enabled=False)
    row = _program_rows(agent)[str(program.pk)]
    assert (row["health_band"], row["derivation"]["total"]) == ("on_track", 1)
    assert _health_of(row) == _health_of(agent.get(path).json())
    # A person's read is not narrowed by the agent opt-out.
    assert _program_rows(_client(pm))[str(program.pk)]["health_band"] == "critical"

    Program.objects.filter(pk=program.pk).update(mcp_enabled=False)
    assert _program_rows(agent) == {}


def test_the_program_list_is_paged_in_a_stable_order(pm: Any) -> None:
    made = {
        str(create_program(name="Same", description="", methodology="HYBRID", created_by=pm).pk)
        for _ in range(5)
    }
    client = _client(pm)
    first = client.get(PROGRAM_SUMMARY, {"page_size": 2}).json()
    assert (first["count"], len(first["results"])) == (5, 2)
    seen = [
        row["id"]
        for page in (1, 2, 3)
        for row in client.get(PROGRAM_SUMMARY, {"page_size": 2, "page": page}).json()["results"]
    ]
    assert seen == sorted(made)


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("model", "method"),
    [(Project, "patch"), (Project, "delete"), (Program, "patch"), (Baseline, "patch")],
)
def test_a_token_write_that_loses_to_a_permanent_delete_is_a_404(
    monkeypatch: pytest.MonkeyPatch, model: Any, method: str
) -> None:
    """The row goes between ``get_object()`` and the token's re-read under the lock (#5605)."""
    owner = User.objects.create_user(username="hb-gone", password="pw")
    program, project = _commitment_setup(owner)
    baseline = Baseline.objects.create(project=project, name="v1", is_active=False)
    url = {
        Project: f"/api/v1/projects/{project.pk}/",
        Program: f"/api/v1/programs/{program.pk}/",
        Baseline: f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/",
    }[model]

    def gone(row: Any, *args: Any, **kwargs: Any) -> None:
        # What the re-read raises once another request has removed the row.
        raise model.DoesNotExist

    client = _bearer(_token(owner))
    monkeypatch.setattr(model, "refresh_from_db", gone)

    resp = getattr(client, method)(url, {"name": "renamed"}, format="json")

    assert resp.status_code == 404, resp.data


def _commit_before_the_write(monkeypatch: pytest.MonkeyPatch, commit: Any) -> None:
    """Run ``commit`` after validation has read its rows, before the view writes."""
    original = ProjectViewSet.perform_update

    def perform_update(view: Any, serializer: Any) -> None:
        commit()
        original(view, serializer)

    monkeypatch.setattr(ProjectViewSet, "perform_update", perform_update)


@pytest.mark.django_db
@pytest.mark.parametrize("filed_on", ["target program", "project"])
def test_a_token_patch_is_refused_on_state_committed_in_the_window(
    monkeypatch: pytest.MonkeyPatch, filed_on: str
) -> None:
    owner = User.objects.create_user(username="hb-window", password="pw")
    program, project = _commitment_setup(owner)
    client = _bearer(_token(owner))
    if filed_on == "target program":
        # A standalone project joins a program that is given a target date meanwhile.
        Project.objects.filter(pk=project.pk).update(program=None)
        Program.objects.filter(pk=program.pk).update(target_date=None)
        body: dict[str, Any] = {"program": str(program.pk)}
        _commit_before_the_write(
            monkeypatch,
            lambda: Program.objects.filter(pk=program.pk).update(target_date=COMMITMENT),
        )
    else:
        # A committed standalone project is moved into a program meanwhile, so the
        # token's "no program" has become a move out of one.
        Project.objects.filter(pk=project.pk).update(program=None, commitment_date=COMMITMENT)
        body = {"program": None}
        _commit_before_the_write(
            monkeypatch,
            lambda: Project.objects.filter(pk=project.pk).update(program=program),
        )

    resp = client.patch(f"/api/v1/projects/{project.pk}/", body, format="json")

    assert resp.status_code == 403, resp.data
