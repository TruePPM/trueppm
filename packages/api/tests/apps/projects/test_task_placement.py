"""``place_by_dependencies`` on ``POST /projects/{id}/tasks/bulk/`` (ADR-1485 D5, D10.3).

The engine places; this action only writes ``planned_start`` floors (and, for
``chain_in_list_order``, finish-to-start edges) and queues one recalculation. So these
tests pin what is written and reported, not computed dates.
"""

from __future__ import annotations

import secrets
from datetime import date
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents.models import AgentAction, AgentActionVerdict
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    ApiToken,
    Calendar,
    Dependency,
    Project,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.task_bulk import TASK_BULK_MAX_OPERATIONS

User = get_user_model()

FLOOR = date(2026, 3, 2)  # Monday
SPRINT_START = date(2026, 1, 5)
SPRINT_END = date(2026, 1, 16)


@pytest.fixture(autouse=True)
def recalc() -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as views_enqueue,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
    ):
        yield views_enqueue


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Place", start_date=date(2026, 1, 1), calendar=cal)


def _user(project: Project, name: str, role: int) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def admin(project: Project) -> Any:
    return _user(project, "place_admin", Role.ADMIN)


@pytest.fixture
def member(project: Project) -> Any:
    return _user(project, "place_member", Role.MEMBER)


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _task(project: Project, name: str, **kw: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=2, **kw)


def _link(pred: Task, succ: Task) -> Dependency:
    return Dependency.objects.create(predecessor=pred, successor=succ, dep_type="FS", lag=0)


def _place(
    client: APIClient, project: Project, tasks: list[Any], unlinked: str, **extra: Any
) -> Any:
    body = {
        "place_by_dependencies": {
            "task_ids": [str(getattr(t, "pk", t)) for t in tasks],
            "floor_date": FLOOR.isoformat(),
            "unlinked": unlinked,
            **extra,
        }
    }
    return client.post(f"/api/v1/projects/{project.pk}/tasks/bulk/", body, format="json")


def _ids(rows: list[dict[str, Any]]) -> list[str]:
    return [r["id"] for r in rows]


# --------------------------------------------------------------------------- #
# The three unlinked modes
# --------------------------------------------------------------------------- #


def test_leave_places_linked_and_leaves_unlinked_undated(
    project: Project, admin: Any, recalc: MagicMock
) -> None:
    a, b, loose = _task(project, "A"), _task(project, "B"), _task(project, "Loose")
    _link(a, b)
    res = _place(_client(admin), project, [a, b, loose], "leave")
    assert res.status_code == 207, res.content
    placement = res.json()["placement"]
    assert _ids(placement["placed"]) == [str(a.pk), str(b.pk)]
    assert all(p["linked"] and not p["chained"] for p in placement["placed"])
    assert placement["left_undated"] == [
        {"id": str(loose.pk), "name": "Loose", "planned_start": None}
    ]
    assert placement["unplaceable"] == []
    for t in (a, b):
        t.refresh_from_db()
        assert t.planned_start == FLOOR
    loose.refresh_from_db()
    assert loose.planned_start is None
    # The per-row buckets stay empty: the request had no `operations` to index into.
    assert res.json()["applied"] == [] and res.json()["rejected"] == []
    assert recalc.call_count == 1


def test_start_on_floor_places_unlinked_on_the_floor(project: Project, admin: Any) -> None:
    x, y = _task(project, "X"), _task(project, "Y")
    res = _place(_client(admin), project, [x, y], "start_on_floor")
    placement = res.json()["placement"]
    assert _ids(placement["placed"]) == [str(x.pk), str(y.pk)]
    assert placement["left_undated"] == []
    assert not Dependency.objects.filter(predecessor__in=[x, y]).exists()
    x.refresh_from_db()
    assert x.planned_start == FLOOR


def test_chain_in_list_order_links_unlinked_tasks_in_request_order(
    project: Project, admin: Any, recalc: MagicMock
) -> None:
    first, second, third = _task(project, "1"), _task(project, "2"), _task(project, "3")
    # Request order, not creation order, decides the chain.
    res = _place(_client(admin), project, [third, first, second], "chain_in_list_order")
    assert res.status_code == 207, res.content
    body = res.json()
    assert all(p["chained"] for p in body["placement"]["placed"])
    edges = set(
        Dependency.objects.filter(is_deleted=False).values_list("predecessor_id", "successor_id")
    )
    assert edges == {(third.pk, first.pk), (first.pk, second.pk)}
    assert len(body["dependencies"]["applied"]) == 2
    assert body["capabilities_denied"] == []
    # Floors, edges and their recalculation still collapse to one enqueue.
    assert recalc.call_count == 1


def test_chain_skips_linked_tasks_and_a_single_unlinked_task_needs_no_edge(
    project: Project, admin: Any
) -> None:
    a, b, solo = _task(project, "A"), _task(project, "B"), _task(project, "Solo")
    _link(a, b)
    res = _place(_client(admin), project, [a, solo, b], "chain_in_list_order")
    placed = res.json()["placement"]["placed"]
    assert _ids(placed) == [str(a.pk), str(solo.pk), str(b.pk)]
    assert not any(p["chained"] for p in placed)
    assert Dependency.objects.filter(is_deleted=False).count() == 1


def test_member_chain_is_refused_not_silently_floored(project: Project, member: Any) -> None:
    x = _task(project, "X", assignee=member)
    y = _task(project, "Y", assignee=member)
    res = _place(_client(member), project, [x, y], "chain_in_list_order")
    assert res.status_code == 207, res.content
    body = res.json()
    assert body["placement"]["placed"] == []
    assert {u["code"] for u in body["placement"]["unplaceable"]} == {"chain_forbidden"}
    assert body["capabilities_denied"] == ["dependencies"]
    assert body["placement"]["recalculation_enqueued"] is False
    x.refresh_from_db()
    assert x.planned_start is None


def test_predecessor_undated_and_unselected_still_places_successor(
    project: Project, admin: Any
) -> None:
    # An undated task still runs through CPM (from the project start), so the edge
    # keeps driving the successor: it is placed, not refused.
    upstream, succ = _task(project, "Upstream"), _task(project, "Succ")
    _link(upstream, succ)
    res = _place(_client(admin), project, [succ], "leave")
    assert _ids(res.json()["placement"]["placed"]) == [str(succ.pk)]


# --------------------------------------------------------------------------- #
# Unplaceable reasons
# --------------------------------------------------------------------------- #


def test_unplaceable_reasons(project: Project, admin: Any) -> None:
    import uuid

    phase = _task(project, "Phase", wbs_path="9")
    _task(project, "Child", wbs_path="9.1")
    started = _task(project, "Started", actual_start=date(2026, 1, 2))
    other = Project.objects.create(name="Elsewhere", start_date=date(2026, 1, 1))
    foreign = _task(other, "Foreign")
    missing = uuid.uuid4()
    ok = _task(project, "Ok")
    res = _place(_client(admin), project, [phase, started, foreign, missing, ok], "start_on_floor")
    assert res.status_code == 207, res.content
    placement = res.json()["placement"]
    codes = {u["id"]: u["code"] for u in placement["unplaceable"]}
    assert codes == {
        str(phase.pk): "phase",
        str(started.pk): "started",
        str(foreign.pk): "id_unavailable",
        str(missing): "not_found",
    }
    # Request order is kept, and a refused id never leaks another project's name.
    assert _ids(placement["unplaceable"]) == [
        str(phase.pk),
        str(started.pk),
        str(foreign.pk),
        str(missing),
    ]
    assert next(u for u in placement["unplaceable"] if u["id"] == str(foreign.pk))["name"] is None
    assert _ids(placement["placed"]) == [str(ok.pk)]
    started.refresh_from_db()
    assert started.planned_start is None


def test_member_cannot_place_a_task_they_may_not_edit(project: Project, member: Any) -> None:
    theirs = _task(project, "Theirs")  # not assigned to the Member
    mine = _task(project, "Mine", assignee=member)
    res = _place(_client(member), project, [theirs, mine], "start_on_floor")
    placement = res.json()["placement"]
    assert [(u["id"], u["code"]) for u in placement["unplaceable"]] == [
        (str(theirs.pk), "forbidden")
    ]
    assert _ids(placement["placed"]) == [str(mine.pk)]


# --------------------------------------------------------------------------- #
# Commitment-slip gate (ADR-1485 D1)
# --------------------------------------------------------------------------- #


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 4",
        start_date=SPRINT_START,
        finish_date=SPRINT_END,
        state=SprintState.ACTIVE,
    )


def test_member_placement_past_sprint_end_records_one_pending_batch(
    project: Project, sprint: Sprint, member: Any
) -> None:
    c1 = _task(project, "C1", sprint=sprint, planned_start=SPRINT_START, assignee=member)
    c2 = _task(project, "C2", sprint=sprint, planned_start=SPRINT_START, assignee=member)
    free = _task(project, "Free", assignee=member)
    res = _place(_client(member), project, [c1, c2, free], "start_on_floor")
    assert res.status_code == 207, res.content
    placement = res.json()["placement"]
    slips = [
        u for u in placement["unplaceable"] if u["code"] == "commitment_slip_requires_acceptance"
    ]
    assert _ids(slips) == [str(c1.pk), str(c2.pk)]
    assert len({u["batch_id"] for u in slips}) == 1
    assert _ids(placement["placed"]) == [str(free.pk)]
    rows = SprintScopeChange.objects.filter(status=ScopeChangeStatus.PENDING)
    assert rows.count() == 2 and len({r.batch_id for r in rows}) == 1
    c1.refresh_from_db()
    assert c1.planned_start == SPRINT_START  # not applied


def test_admin_placement_past_sprint_end_needs_a_reason(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    c1 = _task(project, "C1", sprint=sprint, planned_start=SPRINT_START)
    res = _place(_client(admin), project, [c1], "start_on_floor")
    refusal = res.json()["placement"]["unplaceable"][0]
    # A dedicated code, so the sheet can ask for the reason rather than say "refused".
    assert refusal["code"] == "slip_reason_required"
    assert refusal["id"] == str(c1.pk)
    res = _place(_client(admin), project, [c1], "start_on_floor", slip_reason="Vendor slipped")
    assert _ids(res.json()["placement"]["placed"]) == [str(c1.pk)]
    assert SprintScopeChange.objects.filter(status=ScopeChangeStatus.ACCEPTED).count() == 1


# --------------------------------------------------------------------------- #
# Idempotency, caps, validation
# --------------------------------------------------------------------------- #


def test_idempotency_replay_and_body_mismatch(project: Project, admin: Any) -> None:
    x, y = _task(project, "X"), _task(project, "Y")
    client = _client(admin)
    client.credentials(HTTP_IDEMPOTENCY_KEY="place-once")
    first = _place(client, project, [x], "start_on_floor")
    assert first.status_code == 207
    x.refresh_from_db()
    version = x.server_version
    replay = _place(client, project, [x], "start_on_floor")
    assert replay.status_code == 207
    assert replay.json() == first.json()
    x.refresh_from_db()
    assert x.server_version == version  # the replay wrote nothing
    mismatch = _place(client, project, [x, y], "start_on_floor")
    assert mismatch.status_code == 422


def test_cap_duplicates_and_mixing_are_400(project: Project, admin: Any) -> None:
    import uuid

    client = _client(admin)
    x = _task(project, "X")
    too_many = [uuid.uuid4() for _ in range(TASK_BULK_MAX_OPERATIONS + 1)]
    assert _place(client, project, too_many, "leave").status_code == 400
    assert _place(client, project, [x, x], "leave").status_code == 400
    mixed = {
        "operations": [{"op": "update", "id": str(x.pk), "data": {"name": "n"}}],
        "place_by_dependencies": {
            "task_ids": [str(x.pk)],
            "floor_date": FLOOR.isoformat(),
            "unlinked": "leave",
        },
    }
    res = client.post(f"/api/v1/projects/{project.pk}/tasks/bulk/", mixed, format="json")
    assert res.status_code == 400
    empty = client.post(f"/api/v1/projects/{project.pk}/tasks/bulk/", {}, format="json")
    assert empty.status_code == 400


def test_plain_bulk_response_carries_null_placement(project: Project, admin: Any) -> None:
    x = _task(project, "X")
    ops = [{"op": "update", "id": str(x.pk), "data": {"name": "Renamed"}}]
    res = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    assert res.status_code == 207
    assert res.json()["placement"] is None


# --------------------------------------------------------------------------- #
# D10.3: a token placement records one AgentAction per batch
# --------------------------------------------------------------------------- #


def _token_client(owner: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="place-token",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def test_token_placement_records_one_entry_with_per_task_outcomes(
    project: Project, admin: Any
) -> None:
    """One row, not two: the inline placement audit marks the request audited, so the
    token-write choke point (``AgentActionAuditMiddleware``, #4193) adds nothing. With
    ``mark_request_audited`` disabled this request records two rows."""
    a, b, loose = _task(project, "A"), _task(project, "B"), _task(project, "Loose")
    _link(a, b)
    started = _task(project, "Started", actual_start=date(2026, 1, 2))
    res = _place(_token_client(admin), project, [a, b, loose, started], "leave")
    assert res.status_code == 207, res.content
    rows = list(AgentAction.objects.all())
    assert len(rows) == 1
    row = rows[0]
    assert row.verdict == AgentActionVerdict.ALLOWED
    assert row.capability_used == "api:full"
    assert str(row.project_id) == str(project.pk)
    for t in (a, b, loose):
        assert str(t.pk) in row.summary
    assert f"{started.pk}:started" in row.summary


def test_token_placement_with_a_slip_is_one_requires_approval_entry(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    c1 = _task(project, "C1", sprint=sprint, planned_start=SPRINT_START)
    c2 = _task(project, "C2", sprint=sprint, planned_start=SPRINT_START)
    res = _place(_token_client(admin), project, [c1, c2], "start_on_floor")
    assert res.status_code == 207, res.content
    rows = list(AgentAction.objects.all())
    assert len(rows) == 1
    assert rows[0].verdict == AgentActionVerdict.REQUIRES_APPROVAL


def test_session_placement_records_no_agent_action(project: Project, admin: Any) -> None:
    x = _task(project, "X")
    _place(_client(admin), project, [x], "start_on_floor")
    assert not AgentAction.objects.exists()
