"""``POST /project-templates/{id}/preview/``: the schedule apply would give, unsaved."""

from __future__ import annotations

import dataclasses
import secrets
from contextlib import contextmanager
from datetime import date, timedelta
from typing import Any
from unittest import mock

import pytest
from django.apps import apps
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient
from rest_framework.throttling import ScopedRateThrottle

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.bundled_templates import BUNDLED_TEMPLATES
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    CalendarException,
    Program,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateSource,
)
from trueppm_api.apps.scheduling.services import project_today
from trueppm_api.apps.workspace.models import (
    TermOverridePolicy,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

from ...test_openapi_response_conformance import (
    assert_declared_properties_match_body,
    assert_response_matches_schema,
    load_committed_schema,
)

User = get_user_model()

PREVIEW_PATH = "/api/v1/project-templates/{id}/preview/"

pytestmark = pytest.mark.django_db


def _node(ref: str, path: str, duration: int = 5, **extra: Any) -> dict[str, Any]:
    return {"ref": ref, "name": ref, "wbs_path": path, "duration": duration, **extra}


def _range(low: int, likely: int, high: int) -> dict[str, int]:
    return {
        "optimistic_duration": low,
        "most_likely_duration": likely,
        "pessimistic_duration": high,
    }


def _edge(pred: str, succ: str, dep_type: str = "FS", lag: int = 0) -> dict[str, Any]:
    return {"predecessor": pred, "successor": succ, "dep_type": dep_type, "lag": lag}


def _document(tasks: list[dict[str, Any]], edges: Any = ()) -> dict[str, Any]:
    return {"version": 1, "methodology": "HYBRID", "tasks": tasks, "dependencies": list(edges)}


def _rich() -> dict[str, Any]:
    """Every shape the two paths could disagree about, in one document.

    Phases with links on them, lags, a gate, a range, an epic (written but never
    scheduled) with a link to it, and a start link out of a phase (which apply drops).
    """
    return _document(
        [
            _node("Design", "1", 12),
            _node("Scope", "1.1", 4, **_range(3, 5, 12)),
            _node("Draft", "1.2", 6, **_range(5, 8, 20)),
            _node("Gate", "1.3", 0, is_milestone=True, delivery_mode="milestone"),
            _node("Build", "2", 1),
            _node("Core", "2.1", 10, **_range(8, 12, 30)),
            _node("Side", "2.2", 3),
            _node("Theme", "3", 5, type="epic"),
            _node("Launch", "4", 2),
        ],
        [
            _edge("Scope", "Draft", lag=3),
            _edge("Draft", "Gate"),
            _edge("Design", "Build"),
            _edge("Core", "Side", "SS", 2),
            _edge("Build", "Launch", lag=1),
            _edge("Theme", "Launch"),
            _edge("Design", "Side", "SS"),
        ],
    )


def _template(structure: dict[str, Any] | None = None, **fields: Any) -> ProjectTemplate:
    return ProjectTemplate.objects.create(
        name=fields.pop("name", "Shape"), structure=structure or _rich(), **fields
    )


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _user(username: str) -> Any:
    return User.objects.create_user(username=username, password="pw")


def _preview(client: APIClient, template: ProjectTemplate, **body: Any) -> Any:
    body.setdefault("start", _soon().isoformat())
    return client.post(PREVIEW_PATH.format(id=template.pk), body, format="json")


def _soon() -> date:
    """A Monday far enough ahead that today never decides a date."""
    today = project_today(None)
    return today + timedelta(days=28 - today.weekday())


@pytest.fixture
def user(db: object) -> Any:
    return _user("plain")


@pytest.fixture
def client(user: Any) -> APIClient:
    return _client(user)


@pytest.fixture
def holidays(db: object) -> Calendar:
    """A calendar whose first project week is a shutdown."""
    calendar = Calendar.objects.create(name="With shutdown")
    CalendarException.objects.create(
        calendar=calendar,
        exc_start=_soon() + timedelta(days=1),
        exc_end=_soon() + timedelta(days=9),
        description="Shutdown",
    )
    return calendar


# ---------------------------------------------------------------------------
# Parity with a real apply
# ---------------------------------------------------------------------------


def _apply_for_real(
    client: APIClient, template: ProjectTemplate, *, start: date, calendar: Calendar | None
) -> Project:
    """The path a user takes: create, apply, and let the worker schedule it."""
    from trueppm_api.apps.projects.template_tasks import apply_template
    from trueppm_api.apps.scheduling.tasks import _run_schedule

    # The web's payload (FirstProjectStage `onCreateFromTemplate`): no program, and no
    # calendar key unless one was chosen.
    payload = {
        "name": "Real",
        "start_date": start.isoformat(),
        "methodology": template.structure["methodology"],
    }
    if calendar:
        payload["calendar"] = str(calendar.pk)
    created = client.post("/api/v1/projects/", payload, format="json")
    assert created.status_code == 201, created.data
    project = Project.objects.get(pk=created.data["id"])
    application = TemplateApplication.objects.create(template=template, project=project)
    apply_template.apply(args=[str(application.pk)]).get()
    _run_schedule(str(project.pk))
    project.refresh_from_db()
    return project


_ROW_FIELDS = (
    "wbs_path",
    "duration",
    "optimistic_duration",
    "most_likely_duration",
    "pessimistic_duration",
    "early_start",
    "early_finish",
    "milestone_at_day_end",
    "total_float",
    "is_critical",
)


def _wire(value: Any) -> Any:
    if isinstance(value, date):
        return value.isoformat()
    return value if value is None or isinstance(value, (bool, int)) else str(value)


_STARTERS = [(name, build()) for name, _description, build in BUNDLED_TEMPLATES]


@pytest.mark.parametrize("offset_days", [0, -60], ids=["future-start", "past-start"])
@pytest.mark.parametrize("with_holidays", [True, False], ids=["holidays", "default-calendar"])
@pytest.mark.parametrize(
    "structure", [_rich(), *(s for _, s in _STARTERS)], ids=["rich", *(n for n, _ in _STARTERS)]
)
def test_every_date_matches_the_project_a_real_apply_creates(
    client: APIClient,
    holidays: Calendar,
    structure: dict[str, Any],
    with_holidays: bool,
    offset_days: int,
) -> None:
    template = _template(structure)
    calendar = holidays if with_holidays else None
    start = _soon() + timedelta(days=offset_days)

    preview = _preview(
        client, template, start=start.isoformat(), calendar=str(calendar.pk) if calendar else None
    )
    project = _apply_for_real(client, template, start=start, calendar=calendar)

    assert preview.status_code == 200, preview.data
    real = {
        task.name: {f: _wire(getattr(task, f)) for f in _ROW_FIELDS}
        for task in Task.objects.filter(project=project)
    }
    assert {t["name"]: {f: t[f] for f in _ROW_FIELDS} for t in preview.data["tasks"]} == real
    finishes = [row["early_finish"] for row in real.values() if row["early_finish"]]
    assert preview.data["cpm_finish"] == max(finishes)


def test_the_forecast_reads_the_same_network_a_real_run_reads(
    client: APIClient, holidays: Calendar
) -> None:
    """A real project draws its own sample, because its seed covers its task ids.

    So give both the same draw: relabel the real project's engine input with the
    preview's ids, simulate it with the preview's seed, and the percentiles must agree.
    """
    from trueppm_scheduler.engine import monte_carlo

    from trueppm_api.apps.projects.template_preview import build_preview_inputs
    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project, _mc_input_seed

    template = _template()
    preview = _preview(client, template, calendar=str(holidays.pk)).data
    project = _apply_for_real(client, template, start=_soon(), calendar=holidays)

    ids = {t["name"]: t["id"] for t in preview["tasks"]}
    real = _build_cpm_sched_project(project, str(project.pk))
    to_preview = {t.id: ids[t.name] for t in real.tasks}
    relabeled = dataclasses.replace(
        real,
        id=str(template.pk),
        name="",
        tasks=[dataclasses.replace(t, id=to_preview[t.id]) for t in real.tasks],
        dependencies=[
            dataclasses.replace(
                d,
                predecessor_id=to_preview[d.predecessor_id],
                successor_id=to_preview[d.successor_id],
            )
            for d in real.dependencies
        ],
        sprint_length_days=None,
    )
    runs = preview["n_simulations"]
    inputs = build_preview_inputs(template, start=_soon(), calendar=holidays)
    result = monte_carlo(relabeled, runs=runs, seed=_mc_input_seed(inputs.sched_project, runs))

    assert preview["p80"] is not None
    assert [preview[q] for q in ("p50", "p80", "p95")] == [
        result.p50.isoformat(),
        result.p80.isoformat(),
        result.p95.isoformat(),
    ]


def test_the_same_request_gives_the_same_percentiles(client: APIClient) -> None:
    template = _template()
    first, second = _preview(client, template).data, _preview(client, template).data
    assert first["p80"] is not None
    assert first == second


def test_warns_about_a_link_apply_would_drop(client: APIClient) -> None:
    warnings = _preview(client, _template()).data["warnings"]
    assert len(warnings) == 1
    assert "Design" in warnings[0] and "Side" in warnings[0]


# ---------------------------------------------------------------------------
# Statelessness
# ---------------------------------------------------------------------------


def _row_counts() -> dict[str, int]:
    return {m._meta.label: m._default_manager.count() for m in apps.get_models()}


def test_writes_nothing_anywhere(
    client: APIClient, holidays: Calendar, django_capture_on_commit_callbacks: Any
) -> None:
    """Every table in the install, so a new side effect of apply is covered too."""
    template = _template()
    Workspace.load()  # Created lazily by any read of the settings chain, not by this one.
    before = _row_counts()
    stamp = ProjectTemplate.objects.filter(pk=template.pk).values().get()

    with (
        mock.patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        django_capture_on_commit_callbacks() as callbacks,
        CaptureQueriesContext(
            connection,
        ) as queries,
    ):
        resp = client.post(
            PREVIEW_PATH.format(id=template.pk),
            {"start": _soon().isoformat(), "calendar": str(holidays.pk)},
            format="json",
            headers={"Idempotency-Key": "preview-1"},
        )

    assert resp.status_code == 200, resp.data
    assert resp.data["p80"] is not None  # control: the whole path ran
    assert _row_counts() == before
    assert ProjectTemplate.objects.filter(pk=template.pk).values().get() == stamp
    broadcast.assert_not_called()
    assert callbacks == []
    writes = [
        q["sql"]
        for q in queries
        if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE", "SELECT NEXTVAL"))
    ]
    assert writes == []


def test_query_count_does_not_grow_with_the_template(client: APIClient) -> None:
    small = _template(_document([_node("only", "1")]), name="Small")
    large = _template(
        _document(
            [_node(f"t{i}", str(i + 1), **_range(4, 6, 9)) for i in range(120)],
            [_edge(f"t{i}", f"t{i + 1}") for i in range(119)],
        ),
        name="Large",
    )
    _preview(client, small)
    counts = []
    for template in (small, large):
        with CaptureQueriesContext(connection) as queries:
            assert _preview(client, template).status_code == 200
        counts.append(len(queries))
    assert counts[0] == counts[1]


# ---------------------------------------------------------------------------
# Calendars
# ---------------------------------------------------------------------------


def test_a_holiday_moves_the_dates(client: APIClient, holidays: Calendar) -> None:
    template = _template()
    plain = _preview(client, template).data
    shut = _preview(client, template, calendar=str(holidays.pk)).data
    assert shut["cpm_finish"] > plain["cpm_finish"]
    assert shut["p80"] > plain["p80"]
    assert shut["calendar"] == {
        "id": str(holidays.pk),
        "name": "With shutdown",
        "source": "project",
    }
    assert plain["calendar"] == {"id": None, "name": None, "source": "system_default"}


def test_no_calendar_inherits_the_one_a_new_project_would(
    client: APIClient, holidays: Calendar
) -> None:
    template = _template()
    expected = _preview(client, template, calendar=str(holidays.pk)).data["cpm_finish"]
    workspace = Workspace.load()
    workspace.calendar = holidays
    workspace.save()
    inherited = _preview(client, template).data
    assert (inherited["cpm_finish"], inherited["calendar"]["source"]) == (expected, "workspace")


def test_a_program_template_previews_what_creating_from_it_gives(
    client: APIClient, user: Any, holidays: Calendar
) -> None:
    """The web creates the project outside the program, so its calendar must not apply."""
    program = Program.objects.create(name="P", calendar=holidays)
    ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
    scoped = _template(name="Scoped", program=program)

    preview = _preview(client, scoped).data
    real = _apply_for_real(client, scoped, start=_soon(), calendar=None)

    assert real.program_id is None
    assert preview["calendar"]["source"] == "system_default"
    finish = max(t.early_finish for t in Task.committed.filter(project=real))
    assert preview["cpm_finish"] == finish.isoformat()
    with_shutdown = _preview(client, scoped, calendar=str(holidays.pk)).data
    assert with_shutdown["cpm_finish"] > preview["cpm_finish"]


def test_a_locked_workspace_calendar_refuses_a_choice_as_project_create_does(
    client: APIClient, holidays: Calendar
) -> None:
    workspace = Workspace.load()
    workspace.calendar_override_policy = TermOverridePolicy.INHERIT
    workspace.save()
    template = _template()
    refused = _preview(client, template, calendar=str(holidays.pk))
    create = client.post(
        "/api/v1/projects/",
        {"name": "X", "start_date": _soon().isoformat(), "calendar": str(holidays.pk)},
        format="json",
    )
    assert (refused.status_code, create.status_code) == (403, 403)
    assert refused.data["detail"] == create.data["detail"]
    assert _preview(client, template).status_code == 200


# ---------------------------------------------------------------------------
# Percentiles, and saying why there are none
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("tasks", "reason"),
    [
        ([_node("a", "1")], "no_estimates"),
        ([_node("a", "1", 9, **_range(3, 5, 8))], "estimates_below_plan_duration"),
        (
            [_node("long", "1", 200), _node("short", "2", 2, **_range(1, 3, 6))],
            "estimates_off_critical_path",
        ),
        ([], "no_committed_tasks"),
        ([_node("a", "1", type="epic")], "no_committed_tasks"),
    ],
)
def test_no_range_means_no_percentile_and_a_reason(
    client: APIClient, tasks: list[dict[str, Any]], reason: str
) -> None:
    resp = _preview(client, _template(_document(tasks)))
    assert resp.status_code == 200, resp.data
    assert [resp.data[q] for q in ("p50", "p80", "p95")] == [None] * 3
    assert resp.data["delta_vs_cpm"] == {"p50": None, "p80": None, "p95": None}
    diagnostic = resp.data["forecast_diagnostic"]
    assert (diagnostic["deterministic"], diagnostic["reason"]) == (True, reason)
    assert (resp.data["cpm_finish"] is None) == (reason == "no_committed_tasks")


def test_a_range_gives_ordered_percentiles_and_no_reason(client: APIClient) -> None:
    data = _preview(client, _template()).data
    assert data["cpm_finish"] <= data["p50"] <= data["p80"] <= data["p95"]
    assert data["forecast_diagnostic"]["reason"] is None
    assert data["delta_vs_cpm"]["p80"] > 0
    assert data["n_simulations"] == 1000


def test_response_matches_the_published_schema(client: APIClient) -> None:
    schema = load_committed_schema()
    for structure in (_rich(), _document([]), _document([_node("a", "1")])):
        resp = _preview(client, _template(structure))
        assert_response_matches_schema(schema, resp, PREVIEW_PATH, "post")
        assert_declared_properties_match_body(schema, resp, PREVIEW_PATH, "post")


# ---------------------------------------------------------------------------
# Who may preview
# ---------------------------------------------------------------------------


def test_anonymous_is_refused() -> None:
    assert _preview(APIClient(), _template()).status_code == 401


def test_whoever_may_create_a_project_may_preview(client: APIClient) -> None:
    """The gate is right only while any signed-in user can create, and so own, a project."""
    created = client.post(
        "/api/v1/projects/", {"name": "Mine", "start_date": "2027-01-04"}, format="json"
    )
    assert created.status_code == 201
    assert _preview(client, _template()).status_code == 200


@pytest.mark.parametrize("role", list(Role))
def test_a_program_template_is_open_to_every_role_in_it_and_hidden_outside(role: Role) -> None:
    program = Program.objects.create(name="Mine")
    template = _template(program=program)
    member, outsider = _user("member"), _user("outsider")
    ProgramMembership.objects.create(program=program, user=member, role=role)
    ProgramMembership.objects.create(
        program=Program.objects.create(name="Other"), user=outsider, role=role
    )

    assert _preview(_client(member), template).status_code == 200
    assert _preview(_client(outsider), template).status_code == 404

    ProgramMembership.objects.filter(user=member).update(is_deleted=True)
    assert _preview(_client(member), template).status_code == 404


def test_a_workspace_admin_sees_every_programs_template(user: Any, client: APIClient) -> None:
    template = _template(program=Program.objects.create(name="P"))
    assert _preview(client, template).status_code == 404
    WorkspaceMembership.objects.update_or_create(
        user=user, defaults={"role": WorkspaceRole.ADMIN, "workspace": Workspace.load()}
    )
    assert _preview(client, template).status_code == 200


def test_an_unpublished_template_is_a_404(client: APIClient) -> None:
    assert _preview(client, _template(is_published=False)).status_code == 404


def _token_client(user: Any, scope: str) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name=scope,
        scopes=[scope],
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def test_a_read_only_token_may_not_preview(user: Any) -> None:
    assert _preview(_token_client(user, SCOPE_MCP_READ), _template()).status_code == 401


def test_a_token_preview_writes_its_audit_row_and_nothing_else(user: Any) -> None:
    """The one row a preview can cost, and only for a token: the record that it was called."""
    client, template = _token_client(user, SCOPE_API_FULL), _template()
    Workspace.load()
    before = _row_counts()
    assert _preview(client, template).status_code == 200
    changed = {label for label, n in _row_counts().items() if n != before[label]}
    assert changed <= {"agents.AgentAction", "agents.AgentActionChainHead"}
    assert "agents.AgentAction" in changed


# ---------------------------------------------------------------------------
# Refusals and bounds
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({}, "start"),
        ({"start": "soon"}, "start"),
        ({"start": ["2027-01-04"]}, "start"),
        ({"start": "2027-01-04", "calendar": "nope"}, "calendar"),
        ({"start": "2027-01-04", "calendar": "11111111-1111-4111-8111-111111111111"}, "calendar"),
        ([], "code"),
    ],
)
def test_a_bad_body_is_a_400(client: APIClient, body: Any, field: str) -> None:
    resp = client.post(PREVIEW_PATH.format(id=_template().pk), body, format="json")
    assert resp.status_code == 400
    assert field in resp.data


def test_an_unusable_document_is_the_400_apply_gives(client: APIClient) -> None:
    template = _template({"version": 999, "tasks": []})
    resp = _preview(client, template)
    project = client.post(
        "/api/v1/projects/", {"name": "T", "start_date": "2027-01-04"}, format="json"
    )
    applied = client.post(
        f"/api/v1/project-templates/{template.pk}/apply/",
        {"project": project.data["id"]},
        format="json",
    )
    assert (resp.status_code, applied.status_code) == (400, 400)
    assert resp.data == applied.data


def test_dates_past_the_calendar_are_a_400(client: APIClient) -> None:
    resp = _preview(client, _template(), start="9999-12-20")
    assert resp.status_code == 400
    assert "detail" in resp.data


def test_a_template_over_the_task_cap_is_refused(client: APIClient, settings: Any) -> None:
    settings.MC_TASK_CAP = 2
    resp = _preview(client, _template())
    assert resp.status_code == 400
    assert resp.data["code"] == "simulation_cap_exceeded"


def test_the_run_count_is_capped_by_the_server(client: APIClient, settings: Any) -> None:
    settings.MC_SIMULATION_CAP = 50
    assert _preview(client, _template()).data["n_simulations"] == 50


@pytest.mark.parametrize(
    ("slot", "code"),
    [
        ("cpm_admission.cpm_slot", "schedule_busy"),
        ("mc_admission.simulation_slot", "simulation_busy"),
    ],
)
def test_a_busy_server_answers_503(client: APIClient, slot: str, code: str) -> None:
    @contextmanager
    def full() -> Any:
        yield False

    with mock.patch(f"trueppm_api.apps.scheduling.{slot}", full):
        resp = _preview(client, _template())
    assert resp.status_code == 503
    assert resp.data["code"] == code
    assert resp["Retry-After"]


def test_is_throttled_on_its_own_scope(client: APIClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "template_preview", "2/min")
    template = _template()
    assert [_preview(client, template).status_code for _ in range(3)] == [200, 200, 429]


# ---------------------------------------------------------------------------
# What the picker reads off the gallery row
# ---------------------------------------------------------------------------


def test_the_gallery_says_where_a_template_comes_from_and_if_it_has_ranges(
    client: APIClient, user: Any
) -> None:
    program = Program.objects.create(name="P")
    ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
    extracted = {**_rich(), "extracted_at": "2026-12-01T00:00:00Z"}
    rows = {
        "workspace": _template(extracted, name="House"),
        "program": _template(extracted, name="Program's", program=program),
        # A workspace admin may publish as community; that does not make it ours.
        "published": _template(extracted, name="Shared", source_kind=TemplateSource.COMMUNITY),
        "trueppm": _template(
            _document([_node("a", "1")]), name="Ours", source_kind=TemplateSource.COMMUNITY
        ),
    }
    listed = {r["id"]: r for r in client.get("/api/v1/project-templates/").data["results"]}
    got = {key: listed[str(row.pk)] for key, row in rows.items()}
    assert {key: row["origin"] for key, row in got.items()} == {
        "workspace": "workspace",
        "program": "program",
        "published": "workspace",
        "trueppm": "trueppm",
    }
    assert got["workspace"]["counts"]["three_point_count"] == 3
    assert got["trueppm"]["counts"]["three_point_count"] == 0
