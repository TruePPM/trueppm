"""Which scope decided each setting, and the composed configuration read (ADR-1762, #2660)."""

from __future__ import annotations

import json
import re
import secrets
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import URLPattern, URLResolver, get_resolver
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import (
    ProgramMembership,
    ProjectMembership,
    Role,
    UserDefinedMentionGroup,
)
from trueppm_api.apps.projects import sharing_settings
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Label,
    Program,
    Project,
)
from trueppm_api.apps.projects.resolved_settings import NOT_COMPOSED, SETTINGS_SECTIONS
from trueppm_api.apps.projects.serializers import ProgramSerializer, ProjectSerializer
from trueppm_api.apps.projects.settings_provenance import INHERITED_SETTINGS
from trueppm_api.apps.webhooks.models import Webhook
from trueppm_api.apps.workspace.models import TermOverridePolicy, Workspace
from trueppm_api.core import bounded_list

User = get_user_model()

pytestmark = pytest.mark.django_db

WEBHOOK_SECRET = "whsec-never-in-a-read-0123456789"
WEBHOOK_URL = "https://hooks.example.com/services/T000/B000/credentialpath"


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _token_client(user: Any, scope: str) -> APIClient:
    """A client holding a real token, so each section's own authenticator runs."""
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name="t",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
        scopes=[scope],
        expires_at=timezone.now() + timedelta(days=30),
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def _member(project: Project, role: int) -> Any:
    user = User.objects.create_user(username=f"u{role}-{secrets.token_hex(3)}", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _webhook(project: Project, creator: Any) -> None:
    hook = Webhook(project=project, url=WEBHOOK_URL, events=["task.created"], created_by=creator)
    hook.secret = WEBHOOK_SECRET
    hook.save()


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def program(owner: Any) -> Program:
    p = Program.objects.create(name="Apollo", created_by=owner)
    ProgramMembership.objects.create(program=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def project(owner: Any, program: Program) -> Project:
    p = Project.objects.create(name="Lander", start_date=date(2026, 4, 1), program=program)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    Label.objects.create(project=p, name="Risky", color="red", position=1)
    _webhook(p, owner)
    return p


def _record(user: Any, obj: Program | Project) -> dict[str, Any]:
    kind = "programs" if isinstance(obj, Program) else "projects"
    resp = _client(user).get(f"/api/v1/{kind}/{obj.pk}/")
    assert resp.status_code == 200, resp.content
    return resp.json()


def _settings(client: APIClient, project: Project, sections: str | None = "none") -> dict[str, Any]:
    params = {} if sections is None else {"sections": sections}
    resp = client.get(f"/api/v1/projects/{project.pk}/settings/", params)
    assert resp.status_code == 200, resp.content
    return resp.json()


# ---------------------------------------------------------------------------
# The source fields
# ---------------------------------------------------------------------------


def test_every_effective_field_has_a_source() -> None:
    """A new ``effective_*`` field cannot ship without saying which scope decided it."""
    for serializer in (ProjectSerializer, ProgramSerializer):
        fields = set(serializer.Meta.fields)
        effective = {f.removeprefix("effective_") for f in fields if f.startswith("effective_")}
        missing = {key for key in effective if f"{key}_source" not in fields}
        assert not missing, f"{serializer.__name__}: {missing}"
        assert effective - {"surface_visibility"} <= INHERITED_SETTINGS.keys()


_OVERRIDES = [
    ("iteration_label", "PI"),
    ("public_sharing", False),
    ("allow_guests", False),
    ("attachments_enabled", False),
    ("allowed_attachment_types", []),
    ("mc_history_enabled", False),
    ("mc_history_retention_cap", 7),
    ("mc_history_attribution_audience", "none"),
    ("task_duration_change_percent_policy", "prorate"),
    ("estimation_scale", "tshirt"),
    ("near_critical_threshold_days", 0),
    ("sprint_picker_ready_only_default", False),
]


@pytest.mark.parametrize(("key", "value"), _OVERRIDES)
def test_source_names_the_nearest_scope_with_a_value(
    owner: Any, program: Program, project: Project, key: str, value: Any
) -> None:
    """Falsy overrides (False, 0, []) are decisions, not absences."""
    assert _record(owner, project)[f"{key}_source"] == "workspace"

    setattr(program, key, value)
    program.save()
    assert _record(owner, project)[f"{key}_source"] == "program"
    if key != "iteration_label":  # a program serves no effective label
        assert _record(owner, program)[f"{key}_source"] == "program"

    setattr(project, key, value)
    project.save()
    record = _record(owner, project)
    assert record[f"{key}_source"] == "project"
    assert record[f"effective_{key}"] == value


def test_blank_workspace_label_is_the_built_in_default(owner: Any, project: Project) -> None:
    Workspace.objects.update_or_create(pk=Workspace.load().pk, defaults={"iteration_label": ""})
    record = _record(owner, project)
    assert (record["effective_iteration_label"], record["iteration_label_source"]) == (
        "Sprint",
        "default",
    )


def test_methodology_source_is_the_project_until_a_policy_locks_it(
    owner: Any, project: Project
) -> None:
    """Methodology is stored on every scope, so only a lock can name another one."""
    assert _record(owner, project)["methodology_source"] == "project"
    ws = Workspace.load()
    ws.methodology_override_policy = TermOverridePolicy.INHERIT
    ws.save()
    assert _record(owner, project)["methodology_source"] == "workspace"
    row = _settings(_client(owner), project)["settings"]["methodology"]
    assert (row["overridable"], row["locked_by"]) == (False, "inherit_policy")


def test_mcp_source_names_the_widest_refusal(
    owner: Any, program: Program, project: Project
) -> None:
    project.mcp_enabled = True
    project.save()
    assert _record(owner, project)["mcp_enabled_source"] == "workspace"  # a yes grants nothing

    project.mcp_enabled = False
    project.save()
    assert _record(owner, project)["mcp_enabled_source"] == "project"

    program.mcp_enabled = False
    program.save()
    record = _record(owner, project)
    assert (record["effective_mcp_enabled"], record["mcp_enabled_source"]) == (False, "program")
    row = _settings(_client(owner), project)["settings"]["mcp_enabled"]
    assert (row["overridable"], row["locked_by"]) == (False, "parent_denial")


def test_surface_source_is_per_surface(owner: Any, project: Project) -> None:
    project.show_baselines = False
    project.save()
    assert _record(owner, project)["surface_visibility_source"] == {
        "reporting": "default",
        "time_tracking": "default",
        "baselines": "project",
        "monte_carlo": "default",
    }


def _enforce_sharing(value: bool) -> None:
    ws = Workspace.load()
    ws.public_sharing = value
    ws.public_sharing_override_policy = TermOverridePolicy.ENFORCE
    ws.save()


def test_enforce_policy_locks_only_with_a_provider(
    owner: Any, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    project.public_sharing = True
    project.save()
    _enforce_sharing(False)
    row = _settings(_client(owner), project)["settings"]["public_sharing"]
    assert (row["source"], row["overridable"], row["locked_by"]) == ("project", True, None)

    monkeypatch.setattr(sharing_settings, "_ENFORCEMENT_PROVIDER", lambda: True)
    row = _settings(_client(owner), project)["settings"]["public_sharing"]
    assert (row["value"], row["source"], row["locked_by"]) == (False, "workspace", "enforce_policy")


@pytest.mark.parametrize(
    ("override", "workspace_value", "source"),
    [(True, False, "workspace"), (False, True, "project")],
)
def test_source_follows_the_stricter_answer_when_the_provider_fails(
    owner: Any,
    project: Project,
    monkeypatch: pytest.MonkeyPatch,
    override: bool,
    workspace_value: bool,
    source: str,
) -> None:
    def broken() -> bool:
        raise RuntimeError("provider down")

    project.public_sharing = override
    project.save()
    _enforce_sharing(workspace_value)
    monkeypatch.setattr(sharing_settings, "_ENFORCEMENT_PROVIDER", broken)
    record = _record(owner, project)
    assert record["effective_public_sharing"] is False
    assert record["public_sharing_source"] == source


# ---------------------------------------------------------------------------
# The composed read
# ---------------------------------------------------------------------------


def test_composed_values_match_the_project_record(owner: Any, project: Project) -> None:
    record = _record(owner, project)
    body = _settings(_client(owner), project)
    assert body["sections"] == {}
    assert body["program"] == str(project.program_id)
    for key in INHERITED_SETTINGS:
        row = body["settings"][key]
        assert row["value"] == record[f"effective_{key}"], key
        expected = record[f"{key}_source"]
        assert row["source"] == ("default" if expected == "system_default" else expected), key


def test_a_value_nothing_acts_on_is_marked(owner: Any, project: Project) -> None:
    rows = _settings(_client(owner), project)["settings"]
    assert {key for key, row in rows.items() if not row["has_consumer"]} == {
        "surface_visibility.time_tracking",
        "allow_guests",
    }


@override_settings(TRUEPPM_MCP_ENABLED=False)
def test_operator_switch_is_reported_apart_from_the_team_answer(
    owner: Any, project: Project
) -> None:
    rows = _settings(_client(owner), project)["settings"]
    assert rows["mcp_enabled"]["value"] is True
    instance = rows["instance.mcp_enabled"]
    assert (instance["value"], instance["source"], instance["locked_by"]) == (
        False,
        "instance",
        "instance",
    )


def _own_answer(client: APIClient, url: str) -> tuple[str, Any]:
    """What the section's own endpoint says, in the composed read's terms."""
    resp = client.get(url)
    if resp.status_code != 200:
        return "withheld", None
    body = resp.json()
    return "included", body["results"] if isinstance(body, dict) and "results" in body else body


@pytest.mark.parametrize(
    "caller", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, Role.OWNER, "agent", "pat"]
)
def test_each_section_is_what_its_own_endpoint_returns(project: Project, caller: Any) -> None:
    """The composed route opens nothing, for any role and for both kinds of token."""
    if caller in ("agent", "pat"):
        scope = SCOPE_MCP_READ if caller == "agent" else SCOPE_LEGACY_FULL
        client = _token_client(_member(project, Role.OWNER), scope)
    else:
        client = _client(_member(project, caller))
    body = _settings(client, project, sections=None)

    assert list(body["sections"]) == list(SETTINGS_SECTIONS)
    for key, section in body["sections"].items():
        assert (section["status"], section["data"]) == _own_answer(client, section["url"]), key

    text = json.dumps(body)
    assert WEBHOOK_SECRET not in text
    assert ("credentialpath" in text) is (caller in (Role.ADMIN, Role.OWNER, "pat"))


@pytest.mark.parametrize("section", ["members", "mention_groups"])
def test_a_cut_bare_list_is_reported_as_truncated(
    owner: Any, project: Project, monkeypatch: pytest.MonkeyPatch, section: str
) -> None:
    """These endpoints return a bare array and signal the cut in response headers."""
    for _ in range(2):
        _member(project, Role.MEMBER)
        UserDefinedMentionGroup.objects.create(project=project, name=secrets.token_hex(4))
    client = _client(owner)
    whole = _settings(client, project, sections=section)["sections"][section]
    assert whole["truncated"] is False
    assert whole["count"] == len(whole["data"]) > 1

    monkeypatch.setattr(bounded_list, "BARE_LIST_ROW_CEILING", 1)
    cut = _settings(client, project, sections=section)["sections"][section]

    assert cut["truncated"] is True
    assert cut["count"] == whole["count"]
    assert len(cut["data"]) == 1


def test_an_agent_token_is_refused_the_sections_closed_to_agents(project: Project) -> None:
    """Those views refuse agents in their authenticator, which the outer request passed."""
    client = _token_client(_member(project, Role.OWNER), SCOPE_MCP_READ)
    sections = _settings(client, project, sections=None)["sections"]
    for key in ("members", "webhooks", "guardrail_policy", "mention_groups"):
        assert sections[key]["status"] == "withheld", key
        assert sections[key]["data"] is None
    assert sections["labels"]["status"] == "included"


def test_credentials_are_named_not_served(owner: Any, project: Project) -> None:
    body = _settings(_client(owner), project)
    assert {row["key"] for row in body["not_composed"]} == set(NOT_COMPOSED)
    for row in body["not_composed"]:
        assert _client(owner).options(row["url"]).status_code != 404, row


def test_section_selection(owner: Any, project: Project) -> None:
    client = _client(owner)
    assert list(_settings(client, project, "webhooks,labels")["sections"]) == ["labels", "webhooks"]
    resp = client.get(f"/api/v1/projects/{project.pk}/settings/", {"sections": "labels,nope"})
    assert resp.status_code == 400
    assert "nope" in resp.json()["sections"]


def test_the_query_string_does_not_filter_a_section(owner: Any, project: Project) -> None:
    resp = _client(owner).get(
        f"/api/v1/projects/{project.pk}/settings/", {"sections": "labels", "search": "zzz"}
    )
    assert resp.json()["sections"]["labels"]["count"] == 1


def test_non_members_are_refused(project: Project) -> None:
    outsider = User.objects.create_user(username="outsider", password="pw")
    url = f"/api/v1/projects/{project.pk}/settings/"
    assert _client(outsider).get(url).status_code in (403, 404)
    Project.objects.filter(pk=project.pk).update(visibility="WORKSPACE")
    assert _client(outsider).get(url).status_code in (403, 404)
    assert APIClient().get(url).status_code == 401


def test_a_project_that_refused_agents_is_closed_to_them(project: Project) -> None:
    client = _token_client(_member(project, Role.OWNER), SCOPE_MCP_READ)
    Project.objects.filter(pk=project.pk).update(mcp_enabled=False)
    resp = client.get(f"/api/v1/projects/{project.pk}/settings/")
    assert resp.status_code in (403, 404)


def test_query_count_does_not_grow_with_rows(owner: Any, project: Project) -> None:
    client = _client(owner)

    def count_after_adding(rows: int) -> int:
        for _ in range(rows):
            name = secrets.token_hex(4)
            Label.objects.create(project=project, name=name, color="red", position=1)
            _member(project, Role.MEMBER)
            _webhook(project, owner)
        with CaptureQueriesContext(connection) as ctx:
            _settings(client, project, sections=None)
        return len(ctx)

    count_after_adding(1)  # also creates the lazily made policy rows
    few = count_after_adding(1)
    assert count_after_adding(8) == few
    assert few <= 45, few


def test_settings_alone_is_cheap(owner: Any, project: Project) -> None:
    client = _client(owner)
    with CaptureQueriesContext(connection) as ctx:
        _settings(client, project)
    assert len(ctx) <= 12, [q["sql"][:120] for q in ctx]


# Project-scoped collection reads that are plan data, activity, computed results or the
# caller's own state, not configuration.
_NOT_CONFIGURATION = {
    "allocation-check", "api-token-audit", "assets", "assignment-check", "attention",
    "baseline-decisions", "baselines", "batch-operations", "blocked", "board-views", "burn",
    "changelog", "changeset", "cost", "critical-downstream", "decisions", "expenses", "export",
    "flow-metrics", "forecast", "forecast-snapshots", "history", "imports", "integrations-summary",
    "methodology-provenance", "milestones", "my-tasks", "overview", "phases", "presence",
    "product-backlog", "resource-allocation", "risks", "roster-load", "scheduler-runs",
    "settings", "sprint-forecast", "sprint-health", "sprints", "standup", "status-summary",
    "status-updates", "sync", "task-runs", "teams", "template-divergence", "unscheduled",
    "utilization", "velocity", "views",
}  # fmt: skip


def _project_reads() -> set[str]:
    """The segment after ``projects/<id>/`` of every one-segment GET route."""
    found: set[str] = set()

    def walk(patterns: Any, prefix: str) -> None:
        for p in patterns:
            route = prefix + str(p.pattern).replace("^", "")
            if isinstance(p, URLResolver):
                walk(p.url_patterns, route)
            elif isinstance(p, URLPattern):
                hit = re.search(r"projects/(?:<[^>]+>|\(\?P<[^/]+/\.\]\+\))/([a-z-]+)/\$?$", route)
                view = getattr(p.callback, "cls", None)
                actions = getattr(p.callback, "actions", None)
                reads = "get" in actions if actions else hasattr(view, "get")
                if hit and reads:
                    integration = "integrations/projects/" in route
                    found.add(("integrations/" if integration else "") + hit.group(1))

    walk(get_resolver().url_patterns, "")
    return found


def test_a_new_project_settings_route_must_be_classified() -> None:
    """The issue's failure was silence: a new section shipped and nothing noticed.

    A new ``projects/<id>/<name>/`` read must be composed, listed as left out, or added
    to ``_NOT_CONFIGURATION``.
    """
    reads = _project_reads()
    assert "labels" in reads and "guardrail-policy" in reads  # the walk found the routes
    known = {*SETTINGS_SECTIONS.values(), *NOT_COMPOSED.values(), *_NOT_CONFIGURATION}
    assert reads - known == set()
    assert known - reads == set()  # a stale name would hide the route that reuses it


def test_calendar_source_uses_the_shared_word_for_nothing_set(owner: Any, project: Project) -> None:
    row = _settings(_client(owner), project)["settings"]["calendar"]
    assert (row["value"], row["source"]) == (None, "default")
    project.calendar = Calendar.objects.create(name="Site")
    project.save()
    row = _settings(_client(owner), project)["settings"]["calendar"]
    assert (row["value"]["name"], row["inherited_value"], row["source"]) == (
        "Site",
        None,
        "project",
    )
