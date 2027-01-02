"""``GET /me/time-entries/`` read by an agent (``mcp:read``) token (#5668).

Opening the weekly read to agents must change nothing for any other credential, must
apply the team's opt-out before every total and not only to the rows, and must withhold
the personal free text (ADR-1495 §4) that a person's own session still sees.
"""

from __future__ import annotations

import secrets
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents.models import AgentAction
from trueppm_api.apps.projects.agent_scope import AGENT_AREA_COVERS
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_API_READ,
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Calendar,
    Program,
    Project,
    Task,
)
from trueppm_api.apps.timetracking import views
from trueppm_api.apps.timetracking.models import TimeEntry, TimesheetStatus, TimesheetSubmission

User = get_user_model()

URL = "/api/v1/me/time-entries/"
TODAY = timezone.localdate()
MONDAY = TODAY - timedelta(days=TODAY.weekday())
WEEK = {"start": MONDAY.isoformat(), "end": (MONDAY + timedelta(days=6)).isoformat()}


def _mint(owner: Any, scopes: list[str], **binding: Any) -> str:
    """Mint a token; with no ``project``/``program`` binding it is ``owner``'s personal one."""
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        name="t",
        token_hash=sha256_hex(raw),
        token_prefix=raw[:8],
        created_by=owner,
        owner=None if binding else owner,
        scopes=scopes,
        expires_at=timezone.now() + timedelta(days=30),
        **binding,
    )
    return raw


def _bearer(raw: str) -> APIClient:
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def _session(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _agent(user: Any) -> APIClient:
    return _bearer(_mint(user, [SCOPE_MCP_READ]))


def _read(client: APIClient, **params: str) -> dict[str, Any]:
    resp = client.get(URL, params or WEEK)
    assert resp.status_code == 200, resp.data
    return dict(resp.json())


def _project(name: str, user: Any, program: Program | None = None) -> Project:
    calendar, _ = Calendar.objects.get_or_create(name="Standard")
    project = Project.objects.create(
        name=name, start_date=date(2026, 1, 1), calendar=calendar, program=program
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return project


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def world(owner: Any) -> dict[str, Any]:
    """Two projects with time today, plus task-less PTO; 30 + 60 + 120 minutes."""
    program = Program.objects.create(name="Atlas")
    opened, closed = _project("Open", owner, program), _project("Closed", owner)
    open_task = Task.objects.create(project=opened, name="Build", duration=1)
    closed_task = Task.objects.create(project=closed, name="Secret", duration=1)
    TimeEntry.objects.create(
        task=open_task, user=owner, minutes=30, entry_date=TODAY, note="poured"
    )
    TimeEntry.objects.create(task=closed_task, user=owner, minutes=60, entry_date=TODAY)
    TimeEntry.objects.create(
        task=None, user=owner, minutes=120, entry_date=TODAY, category="pto", note="dentist"
    )
    return {
        "program": program,
        "open": opened,
        "closed": closed,
        "open_task": open_task,
        "closed_task": closed_task,
    }


# ---------------------------------------------------------------------------
# Who may call the route
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("credential", "get_status", "post_status"),
    [
        ("session", 200, 201),
        ("personal api:full", 200, 201),
        ("personal legacy:full", 200, 201),
        ("personal webhooks:manage", 401, 401),
        ("project api:full", 401, 401),
        ("project legacy:full", 401, 401),
        ("project api:read", 401, 401),
        ("project mcp:read", 401, 401),
        ("program api:full", 401, 401),
        ("anonymous", 401, 401),
    ],
)
def test_every_other_credential_keeps_what_it_could_do(
    world: dict[str, Any], owner: Any, credential: str, get_status: int, post_status: int
) -> None:
    """Pinned on the code before the read was opened; only the agent row below moved."""
    kind, _, scope = credential.partition(" ")
    binding = {"project": {"project": world["open"]}, "program": {"program": world["program"]}}
    if kind == "session":
        client = _session(owner)
    elif kind == "anonymous":
        client = APIClient()
    else:
        client = _bearer(_mint(owner, [scope], **binding.get(kind, {})))
    before = TimeEntry.objects.count()
    assert client.get(URL, WEEK).status_code == get_status
    body = {"minutes": 15, "entry_date": TODAY.isoformat(), "category": "admin"}
    assert client.post(URL, body, format="json").status_code == post_status
    assert TimeEntry.objects.count() == before + (post_status == 201)


def test_the_credential_matrix_covers_every_scope() -> None:
    """A scope added later needs a row above, so its access here is a decision."""
    from trueppm_api.apps.projects.models import API_TOKEN_SCOPES

    assert set(API_TOKEN_SCOPES) == {
        SCOPE_API_FULL,
        SCOPE_LEGACY_FULL,
        SCOPE_MCP_READ,
        SCOPE_WEBHOOKS_MANAGE,
        SCOPE_API_READ,
    }


@pytest.mark.django_db
def test_agent_token_reads_and_cannot_write(world: dict[str, Any], owner: Any) -> None:
    agent = _agent(owner)
    assert _read(agent)["totals"]["week_minutes"] == 210
    entry = TimeEntry.objects.filter(task=world["open_task"]).get()
    body = {"minutes": 15, "entry_date": TODAY.isoformat(), "category": "admin"}
    assert agent.post(URL, body, format="json").status_code == 403
    assert agent.patch(f"{URL}{entry.pk}/", {"minutes": 1}, format="json").status_code == 401
    assert agent.delete(f"{URL}{entry.pk}/").status_code == 401
    assert TimeEntry.objects.filter(is_deleted=False).count() == 3
    entry.refresh_from_db()
    assert entry.minutes == 30


@pytest.mark.django_db
@pytest.mark.parametrize("path", ["me/timer/", "me/reports/"])
def test_the_timer_and_the_review_routes_stay_closed(owner: Any, path: str) -> None:
    """ADR-1495: opening the weekly read opens none of its neighbors."""
    assert _agent(owner).get(f"/api/v1/{path}").status_code == 401


@pytest.mark.django_db
def test_no_parameter_names_another_person(world: dict[str, Any], owner: Any) -> None:
    other = User.objects.create_user(username="other", password="pw")
    ProjectMembership.objects.create(project=world["open"], user=other, role=Role.MEMBER)
    TimeEntry.objects.create(task=world["open_task"], user=other, minutes=999, entry_date=TODAY)
    agent = _agent(owner)
    plain = _read(agent)
    assert _read(agent, **WEEK, user=str(other.pk), user_id=str(other.pk)) == plain
    assert 999 not in [row["minutes"] for row in plain["results"]]


@pytest.mark.django_db
def test_agent_without_the_resources_area_is_refused(world: dict[str, Any], owner: Any) -> None:
    raw = _mint(owner, [SCOPE_MCP_READ])
    ApiToken.objects.update(
        agent_scope={
            "schedule": "read",
            "dependencies": "read",
            "resources": "none",
            "baselines": "read",
        }
    )
    refused = _bearer(raw).get(URL, WEEK)
    assert refused.status_code == 403
    assert refused.data["refusal"]["constraint"] == "capability_scope"
    assert "resources" in str(refused.data["detail"]).lower()
    # The area is the only thing missing: the same grant with Resources can read.
    ApiToken.objects.update(agent_scope=None)
    assert _bearer(raw).get(URL, WEEK).status_code == 200


def test_the_resources_area_names_logged_time() -> None:
    assert "logged time" in AGENT_AREA_COVERS["resources"]


@pytest.mark.django_db
def test_paused_agent_and_switched_off_workspace_are_refused(
    world: dict[str, Any], owner: Any
) -> None:
    """The levers that still cover entries with no project, which no project can opt out."""
    raw = _mint(owner, [SCOPE_MCP_READ])
    with override_settings(TRUEPPM_MCP_ENABLED=False):
        assert _bearer(raw).get(URL, WEEK).status_code == 403
    ApiToken.objects.update(agent_paused_at=timezone.now())
    assert _bearer(raw).get(URL, WEEK).status_code == 403


# ---------------------------------------------------------------------------
# What an agent sees
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_opted_out_project_is_left_out_of_rows_and_every_total(
    world: dict[str, Any], owner: Any
) -> None:
    Project.objects.filter(pk=world["closed"].pk).update(mcp_enabled=False)
    iso = TODAY.isoformat()
    seen = _read(_agent(owner))
    assert {row["project_name"] for row in seen["results"]} == {"Open", None}
    assert seen["totals"] == {
        "by_day": {iso: 150},
        "by_cell": {f"{world['open_task'].pk}|{iso}": 30, f"|{iso}": 120},
        "today_minutes": 150,
        "week_minutes": 150,
    }
    assert seen["total_count"] == 2
    assert "Secret" not in str(seen)
    assert str(world["closed"].pk) not in str(seen)
    # The audit trail records that consent narrowed the read.
    assert "consent-scoped" in AgentAction.objects.latest("occurred_at").summary
    # A person, and their own full-access token, still see all of it.
    for client in (_session(owner), _bearer(_mint(owner, [SCOPE_API_FULL]))):
        assert _read(client)["totals"]["week_minutes"] == 210


@pytest.mark.django_db
@pytest.mark.parametrize("how", ["left", "trashed"])
def test_a_project_the_caller_cannot_open_stays_excluded(
    world: dict[str, Any], owner: Any, how: str
) -> None:
    if how == "left":
        ProjectMembership.objects.filter(project=world["closed"]).update(is_deleted=True)
    else:
        Project.objects.filter(pk=world["closed"].pk).update(is_deleted=True)
    seen = _read(_agent(owner))
    assert {row["project_name"] for row in seen["results"]} == {"Open", None}
    assert seen["totals"]["week_minutes"] == 150


@pytest.mark.django_db
def test_entries_with_no_project_are_returned_and_counted(
    world: dict[str, Any], owner: Any
) -> None:
    seen = _read(_agent(owner))
    (pto,) = [row for row in seen["results"] if row["category"] == "pto"]
    assert (pto["minutes"], pto["project"], pto["task"]) == (120, None, None)
    assert seen["totals"]["by_cell"][f"|{TODAY.isoformat()}"] == 120


@pytest.mark.django_db
@pytest.mark.parametrize("category", ["pto", "admin", "training"])
@pytest.mark.parametrize("with_task", [True, False])
def test_non_project_notes_are_withheld_from_an_agent_only(
    world: dict[str, Any], owner: Any, category: str, with_task: bool
) -> None:
    TimeEntry.objects.filter(category="pto").delete()
    TimeEntry.objects.create(
        task=world["open_task"] if with_task else None,
        user=owner,
        minutes=45,
        entry_date=TODAY,
        category=category,
        note="chemo",
    )
    seen = _read(_agent(owner))
    assert "chemo" not in str(seen)
    rows = {row["category"]: row for row in seen["results"] if row["minutes"] != 60}
    assert rows[category]["minutes"] == 45
    assert rows[category]["note"] == ""
    assert rows[category]["note_withheld"] is True
    # Notes on project work are returned, and nothing claims one was withheld.
    assert rows["task"]["note"] == "poured"
    assert "note_withheld" not in rows["task"]
    for client in (_session(owner), _bearer(_mint(owner, [SCOPE_API_FULL]))):
        mine = {row["category"]: row for row in _read(client)["results"]}
        assert mine[category]["note"] == "chemo"
        assert all("note_withheld" not in row for row in mine.values())


@pytest.mark.django_db
def test_a_note_stays_withheld_after_the_entry_becomes_project_work(
    world: dict[str, Any], owner: Any
) -> None:
    """Switching the category does not rewrite the note, so the category now is not enough."""
    entry = TimeEntry.objects.create(
        task=world["open_task"],
        user=owner,
        minutes=45,
        entry_date=TODAY,
        category="pto",
        note="chemo",
    )
    mine = _session(owner)
    for body in ({"category": "task"}, {"minutes": 46}):
        assert mine.patch(f"{URL}{entry.pk}/", body, format="json").status_code == 200
    seen = _read(_agent(owner))
    assert "chemo" not in str(seen)
    (row,) = [row for row in seen["results"] if row["id"] == str(entry.pk)]
    assert (row["category"], row["note"], row["note_withheld"]) == ("task", "", True)
    assert (row["original"]["note"], row["original"]["note_withheld"]) == ("", True)
    # An entry that was always project work keeps its note, edited or not.
    poured = TimeEntry.objects.get(note="poured")
    assert mine.patch(f"{URL}{poured.pk}/", {"minutes": 31}, format="json").status_code == 200
    (kept,) = [r for r in _read(_agent(owner))["results"] if r["id"] == str(poured.pk)]
    assert (kept["note"], kept["original"]["note"]) == ("poured", "poured")
    (own,) = [r for r in _read(mine)["results"] if r["id"] == str(entry.pk)]
    assert own["note"] == "chemo"


@pytest.mark.django_db
def test_an_agents_read_costs_the_same_for_one_entry_or_many(
    world: dict[str, Any], owner: Any, django_assert_num_queries: Any
) -> None:
    def edited(count: int) -> None:
        for _ in range(count):
            entry = TimeEntry.objects.create(
                task=world["open_task"], user=owner, minutes=5, entry_date=TODAY, category="pto"
            )
            entry.category = "task"
            entry.save()

    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    agent = _agent(owner)
    edited(1)
    _read(agent)  # the first read of a token also stamps its use
    with CaptureQueriesContext(connection) as few:
        _read(agent)
    edited(6)
    with django_assert_num_queries(len(few)):
        _read(agent)


@pytest.mark.django_db
def test_an_entry_with_no_note_is_not_reported_as_withheld(owner: Any) -> None:
    TimeEntry.objects.create(
        task=None, user=owner, minutes=5, entry_date=TODAY, category="admin", note=""
    )
    (row,) = _read(_agent(owner))["results"]
    assert "note_withheld" not in row


@pytest.mark.django_db
def test_submission_status_is_returned_without_the_reviewers_words(
    world: dict[str, Any], owner: Any
) -> None:
    """A reviewer may write about hidden time: an opted-out project, or a PTO reason."""
    TimesheetSubmission.objects.create(
        user=owner,
        week_start=MONDAY,
        submitted_at=timezone.now(),
        reviewed_at=timezone.now(),
        reviewer=owner,
        status=TimesheetStatus.RETURNED,
        return_reason="Too long on Secret",
    )
    seen = _read(_agent(owner))["submission"]
    assert (seen["status"], seen["submitted"]) == ("returned", False)
    assert seen["week_start"] == MONDAY.isoformat()
    assert seen["return_reason"] == ""
    assert seen["return_reason_withheld"] is True
    mine = _read(_session(owner))["submission"]
    assert mine["return_reason"] == "Too long on Secret"
    assert "return_reason_withheld" not in mine


@pytest.mark.django_db
def test_an_empty_week(owner: Any) -> None:
    seen = _read(_agent(owner))
    assert seen["results"] == []
    assert seen["totals"] == {
        "by_day": {},
        "by_cell": {},
        "today_minutes": 0,
        "week_minutes": 0,
    }
    assert seen["submission"]["status"] == "draft"
    assert (seen["total_count"], seen["truncated"]) == (0, False)


@pytest.mark.django_db
def test_a_date_range_and_the_default_week(world: dict[str, Any], owner: Any) -> None:
    last_month = TODAY - timedelta(days=30)
    TimeEntry.objects.create(task=world["open_task"], user=owner, minutes=7, entry_date=last_month)
    agent = _agent(owner)
    default = agent.get(URL)
    assert default.status_code == 200
    assert default.json()["totals"]["week_minutes"] == 210
    day = last_month.isoformat()
    seen = _read(agent, start=day, end=day)
    assert seen["totals"]["by_day"] == {day: 7}
    assert seen["totals"]["today_minutes"] == 0


@pytest.mark.django_db
def test_a_wide_range_is_cut_for_an_agent_and_says_so(
    world: dict[str, Any], owner: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The rows and their cells are bounded; the sums still cover the whole range."""
    monkeypatch.setattr(views, "AGENT_TIME_ENTRY_ROWS", 2)
    for back in (1, 2, 3):
        TimeEntry.objects.create(
            task=world["open_task"],
            user=owner,
            minutes=back,
            entry_date=TODAY - timedelta(days=back),
        )
    wide = {"start": "2000-01-01", "end": "2100-01-01"}
    seen = _read(_agent(owner), **wide)
    assert [row["minutes"] for row in seen["results"]] == [3, 2]
    assert (seen["truncated"], seen["total_count"]) == (True, 6)
    assert len(seen["totals"]["by_cell"]) == 2
    assert seen["totals"]["week_minutes"] == 216
    assert sum(seen["totals"]["by_day"].values()) == 216
    assert seen["totals"]["today_minutes"] == 210
    # A person's read, and their own script's, is not cut.
    for client in (_session(owner), _bearer(_mint(owner, [SCOPE_API_FULL]))):
        mine = _read(client, **wide)
        assert len(mine["results"]) == 6
        assert len(mine["totals"]["by_cell"]) == 6
        assert not {"truncated", "total_count"} & set(mine)
