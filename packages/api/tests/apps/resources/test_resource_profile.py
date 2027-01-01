"""The non-human resource profile: kinds, review limit, validation, who reads what (ADR-1751)."""

from __future__ import annotations

import datetime
import secrets
import threading
import time
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents.control import agent_tokens
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.cost import project_cost_facts
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Calendar,
    Project,
    Task,
)
from trueppm_api.apps.resources.models import (
    ProjectResource,
    Resource,
    ResourceKind,
    TaskResource,
    UsageCeilingUnit,
)
from trueppm_api.apps.resources.profile import linkable_agents, review_limit
from trueppm_api.apps.resources.profile_rules import KIND_LABELS
from trueppm_api.apps.resources.services import apply_task_owners
from trueppm_api.apps.timetracking.models import TimeEntry
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()

pytestmark = pytest.mark.django_db

URL = "/api/v1/resources/"


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _token(owner: Any, scopes: list[str], **extra: Any) -> tuple[ApiToken, str]:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        owner=owner,
        name=extra.pop("name", "Planner bot"),
        token_hash=sha256_hex(raw),
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        scopes=scopes,
        **extra,
    )
    return token, raw


@pytest.fixture
def admin() -> Any:
    user = User.objects.create_user(username="ws_admin", password="pw")
    workspace = Workspace.objects.first() or Workspace.objects.create()
    WorkspaceMembership.objects.create(workspace=workspace, user=user, role=WorkspaceRole.ADMIN)
    return user


@pytest.fixture
def account() -> Any:
    return User.objects.create_user(username="priya", password="pw", email="priya@x.test")


@pytest.fixture
def reviewer(account: Any) -> Resource:
    return Resource.objects.create(name="Priya", user=account)


def _bot(**extra: Any) -> Resource:
    values: dict[str, Any] = {
        "name": "Planner bot",
        "resource_kind": ResourceKind.AI_AGENT,
        "max_units": Decimal("3.00"),
        "throughput": Decimal("12"),
        "review_hours_per_day": Decimal("2"),
        "review_minutes_per_unit": Decimal("15"),
    }
    return Resource.objects.create(**{**values, **extra})


# --- the review verdict ------------------------------------------------------


@pytest.mark.parametrize(
    ("throughput", "hours", "minutes", "status", "reason", "review_rate", "effective"),
    [
        # The design's own example: 2 h a day at 15 minutes a unit clears 8, not 12.
        ("12", "2", "15", "review_bound", None, "8.00", "8.00"),
        ("8", "2", "15", "not_review_bound", None, "8.00", "8.00"),
        ("4", "2", "15", "not_review_bound", None, "8.00", "4.00"),
        ("12", "0", "15", "review_bound", None, "0.00", "0.00"),
        ("12", None, "0", "not_review_bound", None, None, "12.00"),
        (None, "2", "15", "not_computable", "no_throughput", None, None),
        ("12", "2", None, "not_computable", "no_review_minutes", None, None),
        ("12", None, "15", "not_computable", "no_review_hours", None, None),
        ("12", None, None, "not_computable", "no_review_minutes", None, None),
        # 1000/3 a day against 333.34: equal-looking rates are compared unrounded.
        ("333.34", "5", "0.90", "review_bound", None, "333.33", "333.33"),
    ],
)
def test_review_limit(
    throughput: str | None,
    hours: str | None,
    minutes: str | None,
    status: str,
    reason: str | None,
    review_rate: str | None,
    effective: str | None,
) -> None:
    def dec(value: str | None) -> Decimal | None:
        return None if value is None else Decimal(value)

    verdict = review_limit(
        Resource(
            resource_kind=ResourceKind.MACHINE,
            throughput=dec(throughput),
            review_hours_per_day=dec(hours),
            review_minutes_per_unit=dec(minutes),
        )
    )
    assert verdict is not None
    assert (verdict["status"], verdict["reason"]) == (status, reason)
    assert (verdict["review_rate"], verdict["effective_rate"]) == (review_rate, effective)


def test_the_plain_rules_name_the_same_kinds() -> None:
    assert dict(ResourceKind.choices) == KIND_LABELS


def test_a_person_has_no_verdict() -> None:
    assert review_limit(Resource(name="Ana")) is None


# --- create and read ---------------------------------------------------------


def test_admin_creates_an_agent_and_reads_every_field(admin: Any, reviewer: Resource) -> None:
    agent, _ = _token(admin, [SCOPE_MCP_READ])
    resp = _client(admin).post(
        URL,
        {
            "name": "Planner bot",
            "resource_kind": "ai_agent",
            "throughput": "12",
            "concurrency": 3,
            "review_hours_per_day": "2",
            "review_minutes_per_unit": "15",
            "reviewer": str(reviewer.pk),
            "agent": str(agent.pk),
            "usage_ceiling": 2_000_000,
            "usage_ceiling_unit": "tokens",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.content
    body = resp.json()
    assert {k: v for k, v in body.items() if k not in ("id", "server_version")} == {
        "name": "Planner bot",
        "email": "",
        "job_role": "",
        "employee_id": "",
        "calendar": None,
        "max_units": "3.00",
        "resource_kind": "ai_agent",
        "throughput": "12.00",
        "concurrency": 3,
        "review_hours_per_day": "2.00",
        "review_minutes_per_unit": "15.00",
        "reviewer": str(reviewer.pk),
        "reviewer_name": "Priya",
        "agent": str(agent.pk),
        "agent_name": "Planner bot",
        "usage_ceiling": 2_000_000,
        "usage_ceiling_unit": "tokens",
        "review": {
            "status": "review_bound",
            "reason": None,
            "throughput": "12.00",
            "review_hours_per_day": "2.00",
            "review_minutes_per_unit": "15.00",
            "review_rate": "8.00",
            "effective_rate": "8.00",
        },
        "task_kinds": [],
        "cost_rate": None,
        "user": None,
        "skills": [],
        "is_me": False,
        "is_deleted": False,
    }


def test_a_resource_is_a_person_unless_told_otherwise(admin: Any) -> None:
    body = _client(admin).post(URL, {"name": "Ana", "max_units": "0.50"}, format="json").json()
    assert body["resource_kind"] == "person"
    assert body["max_units"] == "0.50"
    for field in ("concurrency", "throughput", "review", "reviewer", "agent", "usage_ceiling"):
        assert body[field] is None, field


@pytest.mark.parametrize("kind", ["machine", "crew"])
def test_a_machine_or_crew_holds_the_same_numbers(admin: Any, kind: str) -> None:
    resp = _client(admin).post(
        URL,
        {"name": "Rig", "resource_kind": kind, "throughput": "6", "review_minutes_per_unit": 0},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    # Nothing said about concurrency: the stored default is one task at a time.
    assert resp.json()["concurrency"] == 1
    assert resp.json()["review"]["effective_rate"] == "6.00"


def test_what_was_read_can_be_sent_back(admin: Any, reviewer: Resource) -> None:
    agent, _ = _token(admin, [SCOPE_MCP_READ])
    bot = _bot(reviewer=reviewer, agent=agent)
    client = _client(admin)
    body = client.get(f"{URL}{bot.pk}/").json()
    # Both references have since gone stale; an unrelated edit must still save.
    ApiToken.objects.filter(pk=agent.pk).update(revoked_at=timezone.now())
    Resource.objects.filter(pk=reviewer.pk).update(is_deleted=True)
    body.pop("cost_rate")
    resp = client.put(f"{URL}{bot.pk}/", {**body, "name": "Renamed"}, format="json")
    assert resp.status_code == 200, resp.content
    assert resp.json()["name"] == "Renamed"
    assert resp.json()["agent"] == str(agent.pk)


def test_list_filters_by_kind(admin: Any) -> None:
    _bot()
    Resource.objects.create(name="Ana")
    client = _client(admin)
    names = [r["name"] for r in client.get(URL, {"resource_kind": "person"}).json()["results"]]
    assert names == ["Ana"]
    refused = client.get(URL, {"resource_kind": "robot"})
    assert refused.status_code == 400
    assert refused.json()["code"] == "invalid_filter_value"


# --- refusals ----------------------------------------------------------------


@pytest.mark.parametrize(
    ("body", "field", "code"),
    [
        ({"throughput": "5"}, "throughput", "field_not_for_kind"),
        ({"concurrency": 2}, "concurrency", "field_not_for_kind"),
        ({"review_hours_per_day": "2"}, "review_hours_per_day", "field_not_for_kind"),
        ({"review_minutes_per_unit": "5"}, "review_minutes_per_unit", "field_not_for_kind"),
        (
            {"usage_ceiling": 5, "usage_ceiling_unit": "calls"},
            "usage_ceiling",
            "field_not_for_kind",
        ),
        (
            {"resource_kind": "crew", "usage_ceiling": 5, "usage_ceiling_unit": "calls"},
            "usage_ceiling",
            "field_not_for_kind",
        ),
        (
            {"resource_kind": "machine", "usage_ceiling": 5},
            "usage_ceiling_unit",
            "usage_ceiling_incomplete",
        ),
        (
            {"resource_kind": "machine", "usage_ceiling_unit": "calls"},
            "usage_ceiling",
            "usage_ceiling_incomplete",
        ),
        ({"resource_kind": "machine", "concurrency": None}, "concurrency", "concurrency_required"),
        (
            {"resource_kind": "machine", "concurrency": 2, "max_units": "3"},
            "concurrency",
            "concurrency_conflict",
        ),
        ({"resource_kind": "machine", "max_units": "1.5"}, "max_units", "concurrency_not_whole"),
        ({"resource_kind": "machine", "max_units": "0"}, "max_units", "concurrency_not_whole"),
    ],
)
def test_create_refuses(admin: Any, body: dict[str, Any], field: str, code: str) -> None:
    resp = _client(admin).post(URL, {"name": "X", **body}, format="json")
    assert resp.status_code == 400, resp.content
    assert field in resp.json()
    assert resp.json()["code"] == code
    assert not Resource.objects.filter(name="X").exists()


def test_the_ceiling_is_never_money(admin: Any) -> None:
    assert set(UsageCeilingUnit.values) == {"tokens", "iterations", "calls"}
    for unit in ("USD", "usd", "$", "EUR", "credits", ""):
        resp = _client(admin).post(
            URL,
            {
                "name": "X",
                "resource_kind": "ai_agent",
                "usage_ceiling": 5,
                "usage_ceiling_unit": unit,
            },
            format="json",
        )
        assert resp.status_code == 400
        assert "usage_ceiling_unit" in resp.json()


def test_the_reviewer_must_be_an_active_person(admin: Any, reviewer: Resource) -> None:
    client = _client(admin)
    bot = _bot()
    other = _bot(name="Other bot")
    resp = client.patch(f"{URL}{bot.pk}/", {"reviewer": str(other.pk)}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "reviewer_not_a_person")
    Resource.objects.filter(pk=reviewer.pk).update(is_deleted=True)
    resp = client.patch(f"{URL}{bot.pk}/", {"reviewer": str(reviewer.pk)}, format="json")
    assert resp.status_code == 400
    assert "reviewer" in resp.json()


def test_a_named_reviewer_stays_a_person(admin: Any) -> None:
    lead = Resource.objects.create(name="Lead")
    _bot(reviewer=lead)
    resp = _client(admin).patch(f"{URL}{lead.pk}/", {"resource_kind": "crew"}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "resource_is_reviewer")


def test_a_person_with_an_account_or_a_rate_cannot_become_a_machine(
    admin: Any, reviewer: Resource
) -> None:
    client = _client(admin)
    resp = client.patch(f"{URL}{reviewer.pk}/", {"resource_kind": "machine"}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "resource_linked_to_user")
    rated = Resource.objects.create(name="Rated", cost_rate=Decimal("90"))
    resp = client.patch(f"{URL}{rated.pk}/", {"resource_kind": "machine"}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "resource_has_rate")


def test_changing_the_kind_never_reinterprets_the_capacity(admin: Any) -> None:
    client = _client(admin)
    half = Resource.objects.create(name="Half", max_units=Decimal("0.50"))
    resp = client.patch(f"{URL}{half.pk}/", {"resource_kind": "machine"}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (400, "capacity_not_restated")
    resp = client.patch(
        f"{URL}{half.pk}/", {"resource_kind": "machine", "concurrency": 4}, format="json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["max_units"] == "4.00"

    back = client.patch(f"{URL}{half.pk}/", {"resource_kind": "person"}, format="json")
    assert back.json()["code"] == "capacity_not_restated"
    back = client.patch(
        f"{URL}{half.pk}/", {"resource_kind": "person", "max_units": "1.00"}, format="json"
    )
    assert back.status_code == 200, back.content


def test_becoming_a_person_needs_the_profile_cleared_explicitly(admin: Any) -> None:
    client = _client(admin)
    bot = _bot()
    change = {"resource_kind": "person", "max_units": "1.00"}
    resp = client.patch(f"{URL}{bot.pk}/", change, format="json")
    assert resp.json()["code"] == "field_not_for_kind"
    assert {"throughput", "review_hours_per_day", "review_minutes_per_unit"} <= set(resp.json())
    cleared = dict.fromkeys(("throughput", "review_hours_per_day", "review_minutes_per_unit"))
    resp = client.patch(f"{URL}{bot.pk}/", {**change, **cleared}, format="json")
    assert resp.status_code == 200, resp.content
    assert resp.json()["review"] is None


def test_the_database_refuses_what_the_api_refuses(account: Any) -> None:
    for values in (
        {"resource_kind": "machine", "user": account},
        {"resource_kind": "machine", "cost_rate": Decimal("1")},
        {"resource_kind": "person", "throughput": Decimal("1")},
    ):
        with pytest.raises(IntegrityError), transaction.atomic():
            Resource.objects.create(name="X", **values)


# --- the account link, the rate and cost -------------------------------------


def test_a_non_human_takes_no_account_and_no_rate(admin: Any, account: Any) -> None:
    client = _client(admin)
    bot = _bot()
    resp = client.post(f"{URL}{bot.pk}/link-user/", {"user": account.pk}, format="json")
    assert (resp.status_code, resp.json()["code"]) == (409, "resource_not_a_person")
    for dry_run in (True, False):
        resp = client.post(
            f"{URL}{bot.pk}/rate/", {"cost_rate": "50.00", "dry_run": dry_run}, format="json"
        )
        assert (resp.status_code, resp.json()["code"]) == (409, "resource_not_costed")
    bot.refresh_from_db()
    assert (bot.user_id, bot.cost_rate) == (None, None)


def test_rate_coverage_and_the_preview_count_people_only(admin: Any) -> None:
    _bot()
    ana = Resource.objects.create(name="Ana")
    client = _client(admin)
    coverage = client.get(f"{URL}rate-coverage/").json()
    assert (coverage["resource_count"], coverage["missing_rate_count"]) == (1, 1)
    preview = client.post(
        f"{URL}{ana.pk}/rate/", {"cost_rate": "50.00", "dry_run": True}, format="json"
    )
    assert preview.json()["missing_rate_count_after"] == 0


def test_a_machine_sharing_an_address_never_prices_a_persons_hours(account: Any) -> None:
    project = Project.objects.create(
        name="P", start_date="2027-01-04", calendar=Calendar.objects.create(name="Std")
    )
    task = Task.objects.create(project=project, name="T", duration=1)
    TimeEntry.objects.create(
        user=account, task=task, minutes=60, entry_date=datetime.date(2027, 1, 4)
    )
    shared = Resource.objects.create(name="Shared", email=account.email)
    before = project_cost_facts([project.pk])[project.pk]
    assert [ln.resource_id for ln in before.lines] == [shared.pk]
    Resource.objects.filter(pk=shared.pk).update(resource_kind="machine")
    after = project_cost_facts([project.pk])[project.pk]
    assert shared.pk not in [ln.resource_id for ln in after.lines]


# --- who reads what ----------------------------------------------------------


def test_the_reviewer_is_read_by_admins_and_the_reviewer_only(
    admin: Any, account: Any, reviewer: Resource
) -> None:
    bot = _bot(reviewer=reviewer)
    outsider = User.objects.create_user(username="outsider", password="pw")
    url = f"{URL}{bot.pk}/"
    assert _client(admin).get(url).json()["reviewer_name"] == "Priya"
    assert _client(account).get(url).json()["reviewer"] == str(reviewer.pk)
    seen = _client(outsider).get(url).json()
    assert not {"reviewer", "reviewer_name", "agent", "agent_name"} & set(seen)
    # The verdict and the figures behind it describe the resource, so anyone reads them.
    assert seen["review"]["status"] == "review_bound"


def test_the_agent_is_read_and_set_only_in_an_admin_session(admin: Any, account: Any) -> None:
    agent, _ = _token(admin, [SCOPE_MCP_READ])
    bot = _bot(agent=agent)
    url = f"{URL}{bot.pk}/"
    assert _client(admin).get(url).json()["agent_name"] == "Planner bot"
    assert "agent" not in _client(account).get(url).json()

    _, raw = _token(admin, [SCOPE_API_FULL], name="Script")
    script = APIClient()
    script.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    seen = script.get(url).json()
    assert seen["reviewer"] is None  # the token does read as a workspace admin
    assert "agent" not in seen
    refused = script.patch(url, {"agent": None}, format="json")
    assert (refused.status_code, refused.json()["code"]) == (400, "agent_requires_session")
    assert script.patch(url, {"throughput": "9"}, format="json").status_code == 200


def test_below_workspace_admin_nothing_is_written(account: Any) -> None:
    project = Project.objects.create(
        name="P", start_date="2027-01-04", calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(user=account, project=project, role=Role.OWNER)
    client = _client(account)
    bot = _bot()
    body = {"name": "X", "resource_kind": "machine"}
    assert client.post(URL, body, format="json").status_code == 403
    patched = client.patch(f"{URL}{bot.pk}/", {"throughput": "1"}, format="json")
    assert patched.status_code == 403


def test_linkable_agents_are_the_agents_page(admin: Any) -> None:
    past = timezone.now() - datetime.timedelta(days=1)
    live, _ = _token(admin, [SCOPE_MCP_READ])
    _token(admin, [SCOPE_MCP_READ], revoked_at=past)
    _token(admin, [SCOPE_MCP_READ], expires_at=past)
    _token(admin, [SCOPE_API_FULL])
    hook, _ = _token(admin, [SCOPE_WEBHOOKS_MANAGE])
    assert set(linkable_agents()) == set(agent_tokens()) == {live}

    resp = _client(admin).post(
        URL, {"name": "X", "resource_kind": "ai_agent", "agent": str(hook.pk)}, format="json"
    )
    assert resp.status_code == 400
    assert "agent" in resp.json()
    resp = _client(admin).post(
        URL, {"name": "X", "resource_kind": "machine", "agent": str(live.pk)}, format="json"
    )
    assert resp.json()["code"] == "field_not_for_kind"


# --- reads that carry the kind -----------------------------------------------


def test_concurrency_is_the_capacity_the_load_reads_use(admin: Any) -> None:
    start = timezone.localdate()
    start += datetime.timedelta(days=7 - start.weekday())
    project = Project.objects.create(
        name="P", start_date=start, calendar=Calendar.objects.create(name="Std")
    )
    # Resource Manager: above it, per-person task load is the team's to share (ADR-0104).
    ProjectMembership.objects.create(user=admin, project=project, role=Role.SCHEDULER)
    bot = _bot()
    ProjectResource.objects.create(project=project, resource=bot)
    for name in ("A", "B", "C"):
        task = Task.objects.create(
            project=project,
            name=name,
            duration=5,
            early_start=start,
            early_finish=start + datetime.timedelta(days=4),
        )
        TaskResource.objects.create(task=task, resource=bot, units=Decimal("1"))
    client = _client(admin)
    base = f"/api/v1/projects/{project.pk}"
    row = client.get(f"{base}/roster-load/", {"start": start.isoformat()}).json()["people"][0]
    assert row["resource_kind"] == "ai_agent"
    assert row["review"]["status"] == "review_bound"
    # Three tasks at once on a resource that holds three is full, not over.
    assert (row["ceiling_pct"], row["peak_pct"], row["over"]) == (300.0, 300.0, False)

    window = {"start": start.isoformat(), "end": (start + datetime.timedelta(days=6)).isoformat()}
    allocation = client.get(f"{base}/resource-allocation/", window).json()
    assert allocation["resources"][0]["resource_kind"] == "ai_agent"
    use = client.get(f"{base}/utilization/", window).json()
    assert use["resources"][0]["resource_kind"] == "ai_agent"
    heat = client.get(f"{base}/resources/heatmap/", {"weeks_start": start.isoformat()}).json()
    assert heat["resources"][0]["resource_kind"] == "ai_agent"
    ProjectResource.objects.create(project=project, resource=Resource.objects.create(name="Ana"))
    assert client.get(f"{base}/resources/summary/").json()["headcount"] == 1
    people = client.get("/api/v1/me/people-load/").json()["people"]
    assert {p["name"]: p["resource_kind"] for p in people} == {
        "Planner bot": "ai_agent",
        "Ana": "person",
    }


def test_the_list_does_not_query_per_row(admin: Any, reviewer: Resource) -> None:
    agent, _ = _token(admin, [SCOPE_MCP_READ])
    client = _client(admin)

    def count() -> int:
        with CaptureQueriesContext(
            connection,
        ) as queries:
            assert client.get(URL).status_code == 200
        return len(queries)

    _bot(reviewer=reviewer, agent=agent)
    count()
    one = count()
    for i in range(5):
        _bot(name=f"Bot {i}", reviewer=reviewer, agent=agent)
    assert count() == one


# --- roster overrides and self-review ----------------------------------------


@pytest.fixture
def rostered() -> Any:
    calendar = Calendar.objects.create(name="Std")
    return Project.objects.create(
        name="Roster", start_date=datetime.date(2026, 1, 5), calendar=calendar
    )


def _scheduler(user: Any, project: Any) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
    return _client(user)


ROSTER_URL = "/api/v1/project-resources/"


def _codes(response: Any, field: str) -> list[str]:
    return [detail.code for detail in response.data[field]]


def test_a_roster_override_on_a_non_human_is_whole(admin: Any, rostered: Any) -> None:
    client = _scheduler(admin, rostered)
    bot = _bot()
    body = {"project": str(rostered.pk), "resource": str(bot.pk)}
    refused = client.post(ROSTER_URL, {**body, "units_override": "1.50"}, format="json")
    assert refused.status_code == 400
    assert _codes(refused, "units_override") == ["concurrency_not_whole"]
    row = client.post(ROSTER_URL, {**body, "units_override": "3"}, format="json")
    assert row.status_code == 201, row.data
    url = f"{ROSTER_URL}{row.data['id']}/"
    refused = client.patch(url, {"units_override": "1.50"}, format="json")
    assert _codes(refused, "units_override") == ["concurrency_not_whole"]
    assert client.patch(url, {"units_override": "0"}, format="json").status_code == 200


def test_a_roster_row_cannot_be_repointed_at_a_non_human_with_half_a_task(
    admin: Any, rostered: Any
) -> None:
    client = _scheduler(admin, rostered)
    person = Resource.objects.create(name="Sam")
    row = ProjectResource.objects.create(
        project=rostered, resource=person, units_override=Decimal("0.50")
    )
    refused = client.patch(f"{ROSTER_URL}{row.pk}/", {"resource": str(_bot().pk)}, format="json")
    assert _codes(refused, "units_override") == ["concurrency_not_whole"]


@pytest.mark.parametrize(
    ("kind", "override", "code"),
    [
        ("person", "0.50", "concurrency_not_whole"),
        ("person", "2.00", "capacity_not_restated"),
        ("machine", "3.00", "capacity_not_restated"),
    ],
)
def test_a_kind_change_never_reinterprets_a_roster_override(
    admin: Any, rostered: Any, kind: str, override: str, code: str
) -> None:
    resource = Resource.objects.create(name="Rig", resource_kind=kind)
    row = ProjectResource.objects.create(
        project=rostered, resource=resource, units_override=Decimal(override)
    )
    to = "machine" if kind == "person" else "person"
    body = {"resource_kind": to}
    refused = _client(admin).patch(f"{URL}{resource.pk}/", body, format="json")
    assert refused.status_code == 400
    assert _codes(refused, "resource_kind") == [code]
    row.units_override = Decimal("1")
    row.save()
    assert _client(admin).patch(f"{URL}{resource.pk}/", body, format="json").status_code == 200


def test_a_removed_roster_row_loses_its_override_with_the_kind(admin: Any, rostered: Any) -> None:
    person = Resource.objects.create(name="Sam")
    row = ProjectResource.objects.create(
        project=rostered, resource=person, units_override=Decimal("0.50"), is_deleted=True
    )
    changed = _client(admin).patch(
        f"{URL}{person.pk}/", {"resource_kind": "machine"}, format="json"
    )
    assert changed.status_code == 200, changed.data
    row.refresh_from_db()
    assert row.units_override is None


def _book(project: Project, resource: Resource, *, ends_in: int, **extra: Any) -> ProjectResource:
    today = timezone.localdate()
    return ProjectResource.objects.create(
        project=project,
        resource=resource,
        share_pct=60,
        share_start=today - datetime.timedelta(days=30),
        share_end=today + datetime.timedelta(days=ends_in),
        **extra,
    )


def _assign(project: Project, resource: Resource, **task: Any) -> TaskResource:
    row = Task.objects.create(project=project, name="Secret plan", duration=1, **task)
    return TaskResource.objects.create(task=row, resource=resource, units=Decimal("0.50"))


def _change_kind(user: Any, resource: Resource, to: str) -> Any:
    return _client(user).patch(f"{URL}{resource.pk}/", {"resource_kind": to}, format="json")


@pytest.mark.parametrize(("kind", "to"), [("person", "machine"), ("machine", "person")])
@pytest.mark.parametrize("ends_in", [0, 30])
def test_a_kind_change_is_refused_while_a_booking_is_current(
    admin: Any, rostered: Any, kind: str, to: str, ends_in: int
) -> None:
    resource = Resource.objects.create(name="Rig", resource_kind=kind)
    booking = _book(rostered, resource, ends_in=ends_in)
    refused = _change_kind(admin, resource, to)
    assert refused.status_code == 400
    assert _codes(refused, "resource_kind") == ["resource_has_current_work"]
    message = str(refused.data["resource_kind"][0])
    assert "1 current booking, which" in message
    assert rostered.name not in message
    resource.refresh_from_db()
    assert resource.resource_kind == kind
    booking.share_pct = booking.share_start = booking.share_end = None
    booking.save()
    assert _change_kind(admin, resource, to).status_code == 200


@pytest.mark.parametrize(("kind", "to"), [("person", "machine"), ("machine", "person")])
def test_a_kind_change_is_refused_while_a_task_is_unfinished(
    admin: Any, rostered: Any, kind: str, to: str
) -> None:
    resource = Resource.objects.create(name="Rig", resource_kind=kind)
    rows = [_assign(rostered, resource), _assign(rostered, resource, status="IN_PROGRESS")]
    _book(rostered, resource, ends_in=5)
    refused = _change_kind(admin, resource, to)
    assert refused.status_code == 400
    assert _codes(refused, "resource_kind") == ["resource_has_current_work"]
    message = str(refused.data["resource_kind"][0])
    assert "1 current booking and 2 assignments on unfinished tasks" in message
    assert "Secret plan" not in message
    ProjectResource.objects.filter(resource=resource).update(share_pct=None)
    for row in rows:
        row.delete()
    assert _change_kind(admin, resource, to).status_code == 200


def test_finished_history_does_not_block_a_kind_change(admin: Any, rostered: Any) -> None:
    person = Resource.objects.create(name="Sam")
    _book(rostered, person, ends_in=-1)
    _assign(rostered, person, status="COMPLETE")
    _assign(rostered, person, is_deleted=True)
    gone = Project.objects.create(
        name="Gone", start_date=rostered.start_date, calendar=rostered.calendar, is_deleted=True
    )
    _book(gone, person, ends_in=30)
    _assign(gone, person)
    removed = Project.objects.create(
        name="Left", start_date=rostered.start_date, calendar=rostered.calendar
    )
    _book(removed, person, ends_in=30, is_deleted=True)
    changed = _change_kind(admin, person, "machine")
    assert changed.status_code == 200, changed.data


@pytest.mark.parametrize(
    ("override", "code", "told"),
    [
        (None, "resource_has_current_work", "Restore the resource, then remove them."),
        # Any refused override will do; the booking is not reached first.
        (Decimal("0.50"), None, "Restore the resource, then clear"),
    ],
)
def test_deactivating_does_not_get_round_the_kind_change_refusal(
    admin: Any, rostered: Any, override: Decimal | None, code: str | None, told: str
) -> None:
    person = Resource.objects.create(name="Sam")
    if override is None:
        _book(rostered, person, ends_in=30)
    else:
        ProjectResource.objects.create(project=rostered, resource=person, units_override=override)
    client = _client(admin)
    assert client.delete(f"{URL}{person.pk}/").status_code == 204
    refused = client.patch(
        f"{URL}{person.pk}/?include_deleted=true", {"resource_kind": "machine"}, format="json"
    )
    assert refused.status_code == 400, refused.data
    if code is not None:
        assert _codes(refused, "resource_kind") == [code]
    assert told in str(refused.data["resource_kind"][0])
    assert client.post(f"{URL}{person.pk}/restore/").status_code == 200
    person.refresh_from_db()
    assert person.resource_kind == "person"
    row = ProjectResource.objects.get(resource=person)
    assert not row.is_deleted
    assert row.units_override == override


def test_a_booking_in_an_archived_project_is_current_work(admin: Any, rostered: Any) -> None:
    person = Resource.objects.create(name="Sam")
    _book(rostered, person, ends_in=30)
    _assign(rostered, person)
    Project.objects.filter(pk=rostered.pk).update(is_archived=True)
    refused = _change_kind(admin, person, "machine")
    assert refused.status_code == 400
    assert "1 current booking and 1 assignment on" in str(refused.data["resource_kind"][0])


def test_a_change_between_non_human_kinds_keeps_its_work(admin: Any, rostered: Any) -> None:
    rig = Resource.objects.create(name="Rig", resource_kind="machine")
    _book(rostered, rig, ends_in=30)
    _assign(rostered, rig)
    assert _change_kind(admin, rig, "crew").status_code == 200
    # Nor does current work block an edit that leaves the kind alone.
    assert _change_kind(admin, rig, "crew").status_code == 200


def test_who_may_change_the_kind_is_unchanged(rostered: Any) -> None:
    """A caller who may not write is refused before the count of work is computed."""
    outsider = User.objects.create_user(username="outsider", password="pw")
    person = Resource.objects.create(name="Sam")
    _book(rostered, person, ends_in=30)
    refused = _change_kind(outsider, person, "machine")
    assert refused.status_code == 403
    assert "booking" not in str(refused.data)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("path", ["assignment", "repoint", "owners"])
def test_a_kind_change_waits_for_an_assignment_being_written(
    admin: Any, rostered: Any, path: str
) -> None:
    """The foreign key check runs only at COMMIT, so the writer has to hold the row."""
    client = _scheduler(admin, rostered)
    person = Resource.objects.create(name="Sam")
    ProjectResource.objects.create(project=rostered, resource=person)
    task = Task.objects.create(project=rostered, name="Build", duration=1)
    moved = None
    if path == "repoint":
        other = Resource.objects.create(name="Kim")
        moved = TaskResource.objects.create(task=task, resource=other, units=Decimal("0.50"))
    written = threading.Event()
    statuses: list[int] = []

    def _blocked() -> bool:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT count(*) FROM pg_stat_activity "
                "WHERE wait_event_type = 'Lock' AND datname = current_database()"
            )
            return bool(cursor.fetchone()[0])

    def _write() -> None:
        try:
            with transaction.atomic():
                if path == "assignment":
                    body = {"task": str(task.pk), "resource": str(person.pk), "units": "0.50"}
                    resp = client.post("/api/v1/task-resources/", body, format="json")
                    statuses.append(resp.status_code)
                elif moved is not None:
                    url = f"/api/v1/task-resources/{moved.pk}/"
                    resp = client.patch(url, {"resource": str(person.pk)}, format="json")
                    statuses.append(resp.status_code)
                else:
                    apply_task_owners(
                        task, [{"resource": person, "units": Decimal("0.50")}], actor=None
                    )
                    statuses.append(201)
                written.set()
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not _blocked():
                    time.sleep(0.02)
        finally:
            written.set()
            connections.close_all()

    writer = threading.Thread(target=_write)
    writer.start()
    assert written.wait(10)
    refused = _change_kind(admin, person, "machine")
    writer.join(10)
    assert statuses == [200 if path == "repoint" else 201]
    assert refused.status_code == 400, refused.data
    assert _codes(refused, "resource_kind") == ["resource_has_current_work"]


def test_a_person_cannot_become_its_own_reviewer(admin: Any) -> None:
    person = Resource.objects.create(name="Sam")
    refused = _client(admin).patch(
        f"{URL}{person.pk}/",
        {"resource_kind": "machine", "reviewer": str(person.pk)},
        format="json",
    )
    assert refused.status_code == 400
    assert _codes(refused, "reviewer") == ["reviewer_not_a_person"]
