"""Non-labor expenses: occurrences, cost rollup, RBAC, soft delete (ADR-1462, #4905)."""

from __future__ import annotations

import datetime
import secrets
from decimal import Decimal
from typing import Any

import pytest
from rest_framework.test import APIClient

from tests.apps.projects import cost_helpers as h
from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.cost import program_cost_kpis, project_cost_facts
from trueppm_api.apps.projects.expenses import (
    MAX_OCCURRENCES,
    project_expense_totals,
    recurring_dates,
)
from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken, Expense

D = datetime.date


# -- Occurrence math (no database) ---------------------------------------------
def test_monthly_from_the_31st_clamps_and_returns() -> None:
    dates = list(recurring_dates(D(2026, 1, 31), D(2026, 4, 30), "monthly"))
    assert dates == [D(2026, 1, 31), D(2026, 2, 28), D(2026, 3, 31), D(2026, 4, 30)]


def test_weekly_and_quarterly() -> None:
    assert list(recurring_dates(D(2026, 1, 1), D(2026, 1, 15), "weekly")) == [
        D(2026, 1, 1),
        D(2026, 1, 8),
        D(2026, 1, 15),
    ]
    assert list(recurring_dates(D(2026, 1, 15), D(2026, 12, 31), "quarterly")) == [
        D(2026, 1, 15),
        D(2026, 4, 15),
        D(2026, 7, 15),
        D(2026, 10, 15),
    ]


def test_recurring_dates_stop_at_the_cap() -> None:
    assert len(list(recurring_dates(D(2000, 1, 1), D(9999, 1, 1), "weekly"))) == MAX_OCCURRENCES


# -- Fixtures --------------------------------------------------------------------
@pytest.fixture
def world(db: object) -> dict[str, Any]:
    admin, owner, scheduler, member, viewer, outsider = (
        h.user(n) for n in ("padmin", "pown", "sched", "mem", "view", "out")
    )
    p = h.project("Spendy", budget="1000.00")
    h.member(p, admin, Role.ADMIN)
    h.member(p, owner, Role.OWNER)
    h.member(p, scheduler, Role.SCHEDULER)
    h.member(p, member, Role.MEMBER)
    h.member(p, viewer, Role.VIEWER)
    r = h.resource("Rated", member, "100.00")
    t = h.task(p, percent=50)
    h.assign(t, r)
    h.log(t, member, 60)  # 1 hour x 100 = 100.00 labor
    return {
        "p": p,
        "t": t,
        "admin": admin,
        "owner": owner,
        "scheduler": scheduler,
        "member": member,
        "viewer": viewer,
        "outsider": outsider,
    }


def _url(p: Any, pk: Any = None) -> str:
    base = f"/api/v1/projects/{p.pk}/expenses/"
    return base if pk is None else f"{base}{pk}/"


def _one_time(p: Any, amount: str, day: D, **kw: Any) -> Expense:
    return Expense.objects.create(
        project=p, category="rental", kind="one_time", amount=Decimal(amount), date=day, **kw
    )


# -- Cost rollup -----------------------------------------------------------------
def test_totals_split_past_and_future(world: dict[str, Any]) -> None:
    p = world["p"]
    _one_time(p, "50.00", D(2026, 1, 10))
    _one_time(p, "70.00", D(2027, 1, 10))
    Expense.objects.create(
        project=p,
        category="cloud",
        kind="recurring",
        amount=Decimal("10.00"),
        start=D(2026, 1, 1),
        end=D(2026, 12, 1),
        cadence="monthly",
    )
    _one_time(p, "999.00", D(2026, 1, 1), is_deleted=True)  # soft-deleted: never counts
    totals = project_expense_totals([p.pk], today=D(2026, 6, 15))[p.pk]
    assert totals.to_date == Decimal("110.00")  # 50 + 6 x 10
    assert totals.at_completion == Decimal("240.00")  # 50 + 70 + 12 x 10
    assert len(totals.occurrences) == 14


def test_expenses_reach_actual_cost_and_evm_but_not_labor_actual(world: dict[str, Any]) -> None:
    p = world["p"]
    _one_time(p, "100.00", D(2020, 1, 1))
    _one_time(p, "500.00", D(2999, 1, 1))  # future: at completion only
    cost = project_cost_facts([p.pk])[p.pk]
    assert cost.actual == Decimal("100.00")  # labor only; lines still add up
    assert cost.expenses_to_date == Decimal("100.00")
    assert cost.expenses_at_completion == Decimal("600.00")
    assert cost.actual_cost == Decimal("200.00")
    assert cost.budget_utilization == 0.2  # 200 / 1000
    assert cost.cost_variance == Decimal("300.00")  # EV 500 - AC 200
    assert cost.cpi_result() == (2.5, None)
    rollup = program_cost_kpis([cost], "USD")
    assert rollup["budget_utilization"]["value"] == 0.2


def test_cost_summary_carries_expense_fields_and_explain(world: dict[str, Any]) -> None:
    p = world["p"]
    e = _one_time(p, "40.00", D(2020, 2, 2))
    c = h.client(world["admin"])
    body = c.get(f"/api/v1/projects/{p.pk}/cost/").json()
    assert body["expenses_to_date"] == "40.00"
    assert body["expenses_at_completion"] == "40.00"
    assert body["actual"] == "100.00"
    assert body["actual_cost"] == "140.00"
    assert "expense_occurrences" not in body
    assert "expenses_to_date" in body["definitions"]
    prov = body["provenance"]
    assert prov["contract_version"] == "2"
    assert prov["inputs"]["expense_source"] == (
        "computed occurrences, Workspace.currency, soft-deleted excluded"
    )
    for figure in ("actual_cost", "expenses_to_date", "expenses_at_completion"):
        assert prov["figures"][figure] == {"status": "computed"}, figure
    explained = c.get(f"/api/v1/projects/{p.pk}/cost/?explain=1").json()
    assert explained["expense_occurrences"] == [
        {"expense_id": str(e.pk), "date": "2020-02-02", "amount": "40.00"}
    ]


def test_no_expenses_leaves_existing_figures_unchanged(world: dict[str, Any]) -> None:
    cost = project_cost_facts([world["p"].pk])[world["p"].pk]
    assert cost.expenses_to_date == Decimal("0.00")
    assert cost.actual_cost == cost.actual


# -- API: create, validate, RBAC -------------------------------------------------
def test_admin_and_owner_create_update_and_soft_delete(world: dict[str, Any]) -> None:
    p = world["p"]
    for who in ("admin", "owner"):
        c = h.client(world[who])
        resp = c.post(
            _url(p),
            {"category": "license", "kind": "one_time", "amount": "12.50", "date": "2026-03-01"},
            format="json",
        )
        assert resp.status_code == 201, resp.json()
        pk = resp.json()["id"]
        assert resp.json()["amount"] == "12.50"
        patched = c.patch(_url(p, pk), {"amount": "13.00", "note": "renewal"}, format="json")
        assert patched.status_code == 200, patched.json()
        assert patched.json()["note"] == "renewal"
        assert c.delete(_url(p, pk)).status_code == 204
        row = Expense.objects.get(pk=pk)
        assert row.is_deleted is True
        assert c.get(_url(p, pk)).status_code == 404


def test_below_admin_cannot_write(world: dict[str, Any]) -> None:
    p = world["p"]
    e = _one_time(p, "5.00", D(2026, 1, 1))
    body = {"category": "travel", "kind": "one_time", "amount": "1.00", "date": "2026-01-01"}
    for who in ("scheduler", "member", "viewer", "outsider"):
        c = h.client(world[who])
        assert c.post(_url(p), body, format="json").status_code == 403, who
        assert c.patch(_url(p, e.pk), {"amount": "0.00"}, format="json").status_code in (
            403,
            404,
        ), who
        assert c.delete(_url(p, e.pk)).status_code in (403, 404), who
    e.refresh_from_db()
    assert e.amount == Decimal("5.00") and not e.is_deleted


def test_members_see_that_expenses_exist_but_not_amounts(world: dict[str, Any]) -> None:
    p = world["p"]
    _one_time(p, "77.77", D(2026, 1, 1), note="secret vendor")
    for who in ("scheduler", "member", "viewer"):
        rows = h.client(world[who]).get(_url(p)).json()
        rows = rows["results"] if isinstance(rows, dict) else rows
        assert len(rows) == 1, who
        assert rows[0]["category"] == "rental"
        assert "amount" not in rows[0] and "note" not in rows[0], who
        assert "77.77" not in str(rows), who
    admin_rows = h.client(world["admin"]).get(_url(p)).json()
    admin_rows = admin_rows["results"] if isinstance(admin_rows, dict) else admin_rows
    assert admin_rows[0]["amount"] == "77.77"
    assert h.client(world["outsider"]).get(_url(p)).status_code == 403


def test_validation(world: dict[str, Any]) -> None:
    p = world["p"]
    c = h.client(world["admin"])
    other = h.task(h.project("Other"))
    cases = [
        {"category": "rental", "kind": "one_time", "amount": "1.00"},  # no date
        {"category": "rental", "kind": "one_time", "amount": "-1.00", "date": "2026-01-01"},
        {"category": "rental", "kind": "recurring", "amount": "1.00", "start": "2026-01-01"},
        {
            "category": "rental",
            "kind": "recurring",
            "amount": "1.00",
            "start": "2026-02-01",
            "end": "2026-01-01",
            "cadence": "monthly",
        },
        {
            "category": "rental",
            "kind": "recurring",
            "amount": "1.00",
            "start": "2000-01-01",
            "end": "2099-01-01",
            "cadence": "weekly",
        },
        {
            "category": "rental",
            "kind": "one_time",
            "amount": "1.00",
            "date": "2026-01-01",
            "task": str(other.pk),
        },
        {"category": "bogus", "kind": "one_time", "amount": "1.00", "date": "2026-01-01"},
    ]
    for body in cases:
        assert c.post(_url(p), body, format="json").status_code == 400, body
    ok = c.post(
        _url(p),
        {
            "category": "agent_tokens",
            "kind": "recurring",
            "amount": "20.00",
            "start": "2026-01-01",
            "end": "2026-03-01",
            "cadence": "monthly",
            "task": str(world["t"].pk),
        },
        format="json",
    )
    assert ok.status_code == 201, ok.json()


def test_api_token_cannot_write_expenses(world: dict[str, Any]) -> None:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=world["admin"],
        name="mcp",
        scopes=[SCOPE_MCP_READ],
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=world["admin"],
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    resp = c.post(
        _url(world["p"]),
        {"category": "cloud", "kind": "one_time", "amount": "1.00", "date": "2026-01-01"},
        format="json",
    )
    assert resp.status_code in (401, 403)
    assert not Expense.objects.exists()


def test_archived_project_refuses_writes(world: dict[str, Any]) -> None:
    p = world["p"]
    p.is_archived = True
    p.save(update_fields=["is_archived"])
    resp = h.client(world["admin"]).post(
        _url(p),
        {"category": "cloud", "kind": "one_time", "amount": "1.00", "date": "2026-01-01"},
        format="json",
    )
    assert resp.status_code == 403
