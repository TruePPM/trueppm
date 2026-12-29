"""Cost on share links (#4810): the "Show cost on share links" setting and its leaks.

A share page needs no sign-in, and cost is project Admin+ (ADR-1324 section 4), so each
test here closes one way a figure could reach the wrong reader: a link made earlier, a
cached body, a browser's stored copy, the member-readable snapshot, a board or schedule
link, a token, or a total that can be divided back into one person's rate.
"""

from __future__ import annotations

import datetime
import json
import secrets
from decimal import Decimal
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from tests.apps.projects import cost_helpers as h
from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects import share_services
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.cost import (
    CostLine,
    ProjectCost,
    _labor_mix_is_publishable,
    _public_amount,
    _run_cost_is_publishable,
)
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    ApiToken,
    Expense,
    Project,
    ShareContentKind,
    ShareLink,
    Task,
)
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.scheduling.models import MonteCarloRun

pytestmark = pytest.mark.django_db

BUDGET = "48500.25"
FIELD = "show_cost_on_share_links"
RATES = ("118.37", "91.11", "77.77")


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    """A project with three rated people who logged time, so its cost is publishable."""
    admin = h.user("padmin")
    p = h.project("Costed", budget=BUDGET)
    p.public_sharing = True
    p.save()
    h.member(p, admin, Role.ADMIN)
    t = h.task(p, percent=10)
    people = []
    for i, rate in enumerate(RATES):
        u = h.user(f"mem{i}")
        h.member(p, u, Role.MEMBER)
        h.resource(f"Person {i}", u, rate)
        h.log(t, u, 6000)
        people.append(u)
    return {"p": p, "admin": admin, "people": people, "task": t, "client": h.client(admin)}


def _set(client: APIClient, p: Project, value: bool) -> Any:
    return client.patch(f"/api/v1/projects/{p.pk}/", {FIELD: value}, format="json")


def _update(client: APIClient, p: Project) -> str:
    resp = client.post(f"/api/v1/projects/{p.pk}/status-updates/", {"rag": "green"}, format="json")
    assert resp.status_code == 201, resp.content
    return str(resp.json()["id"])


def _mint(client: APIClient, p: Project, update_id: str) -> dict[str, Any]:
    resp = client.post(
        f"/api/v1/projects/{p.pk}/share-links/",
        {"content_kind": "status_update", "status_update": update_id},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    body: dict[str, Any] = resp.json()
    return body


def _open(token: str, **headers: Any) -> Any:
    return APIClient().get(f"/api/v1/share/status-update/{token}/", **headers)


def test_off_by_default_and_the_page_has_no_cost(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    assert c.get(f"/api/v1/projects/{p.pk}/").json()[FIELD] is False
    minted = _mint(c, p, _update(c, p))
    assert minted["show_cost"] is False
    resp = _open(minted["token"])
    assert resp.json()["cost"] is None
    assert BUDGET not in resp.content.decode()
    assert resp["Cache-Control"] == "private, max-age=30"


def test_on_publishes_rounded_project_totals_only(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    assert _set(c, p, True).status_code == 200
    minted = _mint(c, p, _update(c, p))
    assert minted["show_cost"] is True
    resp = _open(minted["token"])
    cost = resp.json()["cost"]
    # 100 h x (118.37 + 91.11 + 77.77) = 28,725.00, published to two digits.
    assert set(cost) == {
        "currency",
        "as_of",
        "budget",
        "actual_cost",
        "p80_cost",
        "p80_as_of",
    }
    assert cost["budget"] == BUDGET
    assert cost["actual_cost"] == "29000.00"
    assert cost["p80_cost"] is None  # no costed simulation has run
    text = resp.content.decode()
    for secret in (*RATES, "28725", "11837", "9111", "7777", "Person 0", "mem0"):
        assert secret not in text, secret
    # Never stored by the reader's browser, so "off" applies to the very next request.
    assert resp["Cache-Control"] == "private, no-store"


def test_a_link_made_before_the_setting_never_gains_cost(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    old = _mint(c, p, _update(c, p))
    _set(c, p, True)
    cache.clear()
    assert _open(old["token"]).json()["cost"] is None


def test_off_hides_cost_at_once_and_on_again_does_not_restore_it(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    _set(c, p, True)
    minted = _mint(c, p, _update(c, p))
    before = _open(minted["token"])  # fills the server's 30 s payload cache
    assert before.json()["cost"] is not None

    assert _set(c, p, False).status_code == 200
    # No cache.clear(): the cached body with cost must be unreachable, by ETag too.
    after = _open(minted["token"], HTTP_IF_NONE_MATCH=before["ETag"])
    assert after.status_code == 200
    assert after.json()["cost"] is None
    listed = c.get(f"/api/v1/projects/{p.pk}/share-links/").json()
    assert [row["show_cost"] for row in listed] == [False]
    assert not ShareLink.objects.filter(cost_snapshot__isnull=False).exists()

    _set(c, p, True)
    assert _open(minted["token"]).json()["cost"] is None


def test_the_setting_is_checked_again_on_every_serve(world: dict[str, Any]) -> None:
    """Off written without the serializer (a shell, an old pod) still hides the figures."""
    c, p = world["client"], world["p"]
    _set(c, p, True)
    minted = _mint(c, p, _update(c, p))
    assert _open(minted["token"]).json()["cost"] is not None
    Project.objects.filter(pk=p.pk).update(**{FIELD: False})
    assert ShareLink.objects.get(pk=minted["id"]).cost_snapshot is not None
    assert _open(minted["token"]).json()["cost"] is None


def test_figures_are_frozen_so_polling_cannot_show_a_rate(world: dict[str, Any]) -> None:
    """A live total would move by hours x rate each time one person logs time."""
    c, p = world["client"], world["p"]
    _set(c, p, True)
    token = _mint(c, p, _update(c, p))["token"]
    first = _open(token).json()["cost"]
    h.log(world["task"], world["people"][0], 60000)
    cache.clear()
    assert _open(token).json()["cost"] == first


def test_withheld_when_fewer_than_three_people_are_priced(world: dict[str, Any]) -> None:
    """With two, either one subtracts their own cost and divides out the other's rate."""
    from trueppm_api.apps.timetracking.models import TimeEntry

    c, p = world["client"], world["p"]
    TimeEntry.objects.filter(user=world["people"][2]).delete()
    _set(c, p, True)
    minted = _mint(c, p, _update(c, p))
    assert minted["show_cost"] is False
    body = _open(minted["token"]).json()
    assert body["cost"] is None  # and no reason, which would itself be a disclosure


def test_withheld_when_the_server_cannot_compute_cost(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    extra = h.user("unrated")
    h.member(p, extra, Role.MEMBER)
    h.resource("Unrated", extra, None)
    h.log(world["task"], extra, 60)
    _set(c, p, True)
    assert _mint(c, p, _update(c, p))["show_cost"] is False


def test_board_and_schedule_links_never_carry_cost(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    _set(c, p, True)
    for kind in (ShareContentKind.BOARD, ShareContentKind.SCHEDULE):
        link, raw = share_services.mint_share_link(
            Project.objects.get(pk=p.pk), world["admin"], content_kind=kind
        )
        assert link.cost_snapshot is None
        resp = APIClient().get(f"/api/v1/share/{kind}/{raw}/")
        assert resp.status_code == 200
        text = resp.content.decode()
        assert '"cost"' not in text and BUDGET not in text and "29000" not in text


def test_members_never_receive_cost_through_the_update(world: dict[str, Any]) -> None:
    """The snapshot, the PDF and the project row stay free of cost while sharing is on."""
    c, p = world["client"], world["p"]
    _set(c, p, True)
    update_id = _update(c, p)
    _mint(c, p, update_id)
    member = h.client(world["people"][0])
    for path in (f"status-updates/{update_id}/", "status-updates/", ""):
        body = json.dumps(member.get(f"/api/v1/projects/{p.pk}/{path}").json())
        for needle in ("29000", BUDGET, "cost_snapshot", FIELD, "actual_cost"):
            assert needle not in body, (path, needle)
    assert member.get(f"/api/v1/projects/{p.pk}/share-links/").status_code == 403


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER])
def test_only_a_project_admin_may_change_it(world: dict[str, Any], role: int) -> None:
    p = world["p"]
    who = h.user("other")
    h.member(p, who, role)
    # The unchanged value is refused too, so the answer does not reveal the setting.
    for value in (True, False):
        assert _set(h.client(who), p, value).status_code in (400, 403)
    p.refresh_from_db()
    assert p.show_cost_on_share_links is False


def test_an_api_token_cannot_change_it_even_for_the_admin(world: dict[str, Any]) -> None:
    p = world["p"]
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=world["admin"],
        name="full",
        scopes=[SCOPE_LEGACY_FULL],
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=world["admin"],
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    resp = _set(c, p, True)
    assert resp.status_code == 400, resp.content
    assert "tokens cannot change" in str(resp.json()[FIELD])
    # Positive control: the same token may write another field, so the refusal is this one's.
    other = c.patch(f"/api/v1/projects/{p.pk}/", {"description": "x"}, format="json")
    assert other.status_code == 200, other.content


def test_a_new_project_cannot_start_with_it_on(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    body = {"name": "New", "start_date": "2026-01-01", "calendar": str(p.calendar_id)}
    assert c.post("/api/v1/projects/", {**body, FIELD: True}, format="json").status_code == 400
    _set(c, p, True)
    copied = c.post("/api/v1/projects/", {**body, "copy_settings_from": str(p.pk)}, format="json")
    assert copied.status_code == 201, copied.content
    assert copied.json()[FIELD] is False


def test_each_flip_is_on_the_history_record_with_who_did_it(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    _set(c, p, True)
    _set(c, p, False)
    rows = list(p.history.order_by("-history_date")[:2])
    assert [r.show_cost_on_share_links for r in rows] == [False, True]
    changelog = json.dumps(c.get(f"/api/v1/projects/{p.pk}/history/").json(), default=str)
    assert FIELD in changelog


@pytest.mark.parametrize(
    ("raw", "shown"),
    [
        ("0", "0.00"),
        ("7.4", "7.40"),
        ("118.37", "120.00"),
        ("28725", "29000.00"),
        ("995", "1000.00"),
    ],
)
def test_public_amount_keeps_two_significant_digits(raw: str, shown: str) -> None:
    assert _public_amount(Decimal(raw)) == shown


# --- One person carrying most of the cost -------------------------------------------


@pytest.mark.parametrize(
    ("amounts", "ok"),
    [
        (("1", "1", "1"), True),
        (("50", "25", "25"), True),  # the largest at exactly 50%
        (("50.01", "25", "24.99"), False),
        (("40", "40", "20"), True),  # the two largest at exactly 80%
        (("40.01", "40", "19.99"), False),
        (("41", "39.5", "10", "9.5"), False),
        (("30", "30", "20", "20"), True),
        (("50", "50"), False),
        (("50", "50", "0"), False),  # a person at zero cost hides nobody
        ((), False),
    ],
)
def test_labor_mix_limits(amounts: tuple[str, ...], ok: bool) -> None:
    pairs = [(Decimal(a), Decimal(a)) for a in amounts]
    assert _labor_mix_is_publishable(pairs) is ok
    assert _labor_mix_is_publishable(reversed(pairs)) is ok


@pytest.mark.parametrize(
    ("highs", "ok"),
    [
        (("20", "10", "10"), True),  # 20 of 20 + 20: exactly half
        (("20.02", "10", "10"), False),
        (("20", "20", "10"), True),  # 40 of 40 + 10: exactly 80%
        (("20.1", "20", "10"), False),
    ],
)
def test_labor_mix_tests_the_largest_at_their_high_estimate(
    highs: tuple[str, ...], ok: bool
) -> None:
    assert _labor_mix_is_publishable([(Decimal(10), Decimal(h)) for h in highs]) is ok


def _dominate(world: dict[str, Any]) -> None:
    """The first person ends on 16,667 h against 100 h for each of the others."""
    h.log(world["task"], world["people"][0], 1_000_020 - 6000)


def _shared(world: dict[str, Any]) -> Any:
    """What the public page of a link made now says about cost."""
    c, p = world["client"], world["p"]
    assert _set(c, p, True).status_code == 200
    return _open(_mint(c, p, _update(c, p))["token"]).json()["cost"]


def test_withheld_when_one_person_carries_the_cost(world: dict[str, Any]) -> None:
    """Published, the total over that person's hours would be within 2% of their rate."""
    _dominate(world)
    assert _shared(world) is None


def test_expenses_do_not_make_a_dominated_total_publishable(world: dict[str, Any]) -> None:
    _dominate(world)
    Expense.objects.create(
        project=world["p"],
        category="rental",
        kind="one_time",
        amount=Decimal("9000000.00"),
        date=datetime.date(2026, 1, 5),
    )
    assert _shared(world) is None


# --- P80 cost has its own mix: the work still to do ---------------------------------


def _plan(world: dict[str, Any], *days: int) -> None:
    """Give each person one open task of that many days."""
    for i, duration in enumerate(days):
        task = Task.objects.create(project=world["p"], name=f"Left {i}", duration=duration)
        h.assign(task, Resource.objects.get(user=world["people"][i]))


def _simulate(world: dict[str, Any]) -> MonteCarloRun:
    p = world["p"]
    resp = world["client"].post(
        f"/api/v1/projects/{p.pk}/monte-carlo/", {"n_simulations": 100}, format="json"
    )
    assert resp.status_code == 200, resp.content
    assert "publishable" not in resp.content.decode()
    run: MonteCarloRun = MonteCarloRun.objects.filter(project=p).latest("taken_at")
    assert run.cost_forecast is not None and run.cost_forecast["p80"] is not None
    return run


def test_p80_is_published_when_the_remaining_work_is_spread(world: dict[str, Any]) -> None:
    _plan(world, 5, 5, 5)
    _simulate(world)
    cost = _shared(world)
    # 28,725 + 5 d x 8 h x (118.37 + 91.11 + 77.77) = 40,215.
    assert cost["p80_cost"] == "40000.00"
    assert cost["p80_as_of"] is not None


@pytest.mark.parametrize("days", [(200, 1, 1), (5, 5), (5,)])
def test_p80_is_withheld_when_few_people_hold_the_remaining_work(
    world: dict[str, Any], days: tuple[int, ...]
) -> None:
    """Logged time is spread, but P80 minus actual cost is one person's plan x rate."""
    _plan(world, *days)
    _simulate(world)
    cost = _shared(world)
    assert cost["actual_cost"] == "29000.00"
    assert cost["p80_cost"] is None
    assert cost["p80_as_of"] is None


def test_p80_is_judged_on_the_time_logged_when_it_ran(world: dict[str, Any]) -> None:
    _plan(world, 5, 5, 5)
    _dominate(world)
    _simulate(world)
    for person in world["people"][1:]:  # by now the logged time is spread again
        h.log(world["task"], person, 1_200_000)
    cost = _shared(world)
    assert cost["actual_cost"] is not None
    assert cost["p80_cost"] is None


def test_p80_is_withheld_for_a_run_recorded_without_the_verdict(world: dict[str, Any]) -> None:
    _plan(world, 5, 5, 5)
    run = _simulate(world)
    record = dict(run.cost_forecast or {})
    assert record.pop("publishable") is True
    MonteCarloRun.objects.filter(pk=run.pk).update(cost_forecast=record)
    assert _shared(world)["p80_cost"] is None


def _assigned(world: dict[str, Any], person: int, days: int, **fields: Any) -> None:
    """Give ``person`` one more open task of ``days`` days."""
    name = f"Left {person}-{Task.objects.filter(project=world['p']).count()}"
    task = Task.objects.create(project=world["p"], name=name, duration=days, **fields)
    h.assign(task, Resource.objects.get(user=world["people"][person]))


def _simulated_p80(world: dict[str, Any]) -> tuple[bool, str | None]:
    """The verdict stored with a new run, and the P80 cost a link made after it shows."""
    run = _simulate(world)
    cost = _shared(world)
    assert cost["actual_cost"] == "29000.00"
    return (run.cost_forecast or {})["publishable"], cost["p80_cost"]


@pytest.mark.parametrize(("days", "published"), [(200, False), (10, True)])
def test_p80_weighs_the_plan_when_the_estimates_sit_below_it(
    world: dict[str, Any], days: int, published: bool
) -> None:
    """The engine never draws below the planned duration: 8/10/12 on a 200-day task is 200
    days of one person. Published, P80 less actual over their hours was about 126 an hour
    against a rate of 118.37."""
    estimates = {"optimistic_duration": 8, "most_likely_duration": 10, "pessimistic_duration": 12}
    _assigned(world, 0, days, **estimates)
    _assigned(world, 1, 10)
    _assigned(world, 2, 10)
    verdict, p80 = _simulated_p80(world)
    assert verdict is published
    # 28,725 + (10 to 12 d, 10 d, 10 d) x 8 h x the three rates: 51,705 to 53,599.
    assert (p80 is not None) is published
    if p80 is not None:
        assert Decimal("52000") <= Decimal(p80) <= Decimal("54000")


@pytest.mark.parametrize(("count", "published"), [(20, False), (2, True)])
def test_p80_weighs_nearly_finished_tasks_by_the_days_still_priced(
    world: dict[str, Any], count: int, published: bool
) -> None:
    """The engine takes off whole elapsed days: a 1-day task at 90% is priced for the day.
    Twenty of them are 20 days of one person, 83% of what remains, not 2 days."""
    for _ in range(count):
        _assigned(world, 0, 1, percent_complete=90)
    _assigned(world, 1, 2)
    _assigned(world, 2, 2)
    verdict, p80 = _simulated_p80(world)
    assert verdict is published
    # 28,725 + 2 d x 8 h x (118.37 + 91.11 + 77.77) = 33,321.
    assert p80 == ("33000.00" if published else None)


def _sched_task(tid: str, days: int, **over: Any) -> Any:
    from trueppm_scheduler import Task as SchedTask

    return SchedTask(id=tid, name=tid, duration=datetime.timedelta(days=days), **over)


def _run_ok(tasks: list[Any], *, uses_velocity: bool = False) -> bool:
    """The verdict for one person per task, all on one rate, with logged time spread."""
    cost = ProjectCost(project_id="p", budget=None, percent_complete=None)
    cost.lines = [CostLine(None, i, "", 60, Decimal(100)) for i in range(3)]
    rows = [(t.id, f"r{i}", Decimal(1), Decimal(100), i) for i, t in enumerate(tasks)]
    return _run_cost_is_publishable(cost, tasks, rows, uses_velocity=uses_velocity)


def _est(low: int, likely: int, high: int) -> dict[str, datetime.timedelta]:
    return {
        "optimistic_duration": datetime.timedelta(days=low),
        "most_likely_duration": datetime.timedelta(days=likely),
        "pessimistic_duration": datetime.timedelta(days=high),
    }


def test_run_verdict_weighs_only_what_is_left() -> None:
    a, b, c = (_sched_task(x, 10) for x in "abc")
    assert _run_ok([a, b, c]) is True
    # Nearly finished work leaves the other two holding almost all of what remains.
    assert _run_ok([a, b, _sched_task("c", 10, percent_complete=90.0)]) is False
    assert _run_ok([a, b, _sched_task("c", 10, percent_complete=100.0)]) is False
    # Nothing left for anyone: P80 is the logged cost, which passed on its own.
    assert _run_ok([_sched_task(x, 10, percent_complete=100.0) for x in "abc"]) is True


def test_run_verdict_uses_pessimistic_estimates() -> None:
    b, c = _sched_task("b", 10), _sched_task("c", 10)
    assert _run_ok([_sched_task("a", 10, **_est(8, 10, 12)), b, c]) is True
    assert _run_ok([_sched_task("a", 10, **_est(8, 10, 90)), b, c]) is False


def test_run_verdict_refuses_velocity_sized_work() -> None:
    from trueppm_scheduler import DeliveryMode

    story = _sched_task("a", 10, delivery_mode=DeliveryMode.SCRUM, story_points=5)
    tasks = [story, _sched_task("b", 10), _sched_task("c", 10)]
    assert _run_ok(tasks) is True  # no velocity history: the engine uses the duration
    assert _run_ok(tasks, uses_velocity=True) is False


def test_one_person_with_two_resources_counts_once() -> None:
    cost = ProjectCost(project_id="p", budget=None, percent_complete=None)
    cost.lines = [CostLine(None, i, "", 60, Decimal(100)) for i in range(3)]
    tasks = [_sched_task(x, 10) for x in "abc"]
    rows = [(t.id, f"r{i}", Decimal(1), Decimal(100), i // 2) for i, t in enumerate(tasks)]
    assert _run_cost_is_publishable(cost, tasks, rows, uses_velocity=False) is False


# --- Edits that overlap a change of the setting -------------------------------------


def _during(target: str, action: Any) -> Any:
    """Run ``action`` once, after the request loaded its project and before it saves."""
    import importlib

    module, name = target.rsplit(".", 1)
    real = getattr(importlib.import_module(module), name)
    state = SimpleNamespace(ran=False)

    def hook(*args: Any, **kwargs: Any) -> Any:
        if not state.ran:
            state.ran = True
            action()
        return real(*args, **kwargs)

    return patch(target, side_effect=hook)


_BEFORE_SAVE = "trueppm_api.apps.projects.views.relock_for_write"


def test_an_edit_that_overlaps_off_does_not_turn_it_on_again(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    _set(c, p, True)
    minted = _mint(c, p, _update(c, p))
    with _during(_BEFORE_SAVE, lambda: _set(c, p, False)) as hook:
        resp = c.patch(f"/api/v1/projects/{p.pk}/", {"description": "x"}, format="json")
    assert hook.call_count == 2 and resp.status_code == 200, resp.content
    p.refresh_from_db()
    assert p.description == "x"
    assert p.show_cost_on_share_links is False
    assert resp.json()[FIELD] is False
    # The unrelated edit's history row does not claim a flip either.
    assert p.history.order_by("-history_id").first().show_cost_on_share_links is False
    assert _open(minted["token"]).json()["cost"] is None


def test_off_that_overlaps_on_still_erases_the_figures(world: dict[str, Any]) -> None:
    """This "off" loaded the project while the setting was already off."""
    c, p = world["client"], world["p"]
    update_id = _update(c, p)
    minted: dict[str, Any] = {}

    def on_and_mint() -> None:
        _set(c, p, True)
        minted.update(_mint(c, p, update_id))

    with _during(_BEFORE_SAVE, on_and_mint):
        assert _set(c, p, False).status_code == 200
    assert minted["show_cost"] is True
    p.refresh_from_db()
    assert p.show_cost_on_share_links is False
    assert not ShareLink.objects.filter(cost_snapshot__isnull=False).exists()
    _set(c, p, True)
    assert _open(minted["token"]).json()["cost"] is None


def test_an_edit_locks_the_project_before_it_reads_the_setting(world: dict[str, Any]) -> None:
    c, p = world["client"], world["p"]
    with CaptureQueriesContext(
        connection,
    ) as ctx:
        c.patch(f"/api/v1/projects/{p.pk}/", {"description": "x"}, format="json")
    sql = [q["sql"] for q in ctx.captured_queries]
    locked = [i for i, s in enumerate(sql) if "FOR UPDATE" in s and FIELD in s]
    saved = [i for i, s in enumerate(sql) if s.startswith("UPDATE") and f'"{FIELD}" = ' in s]
    assert locked and saved and locked[0] < saved[0]


def test_delete_and_restore_do_not_turn_it_on_again(world: dict[str, Any]) -> None:
    from trueppm_api.apps.access.models import ProjectMembership

    c, p = world["client"], world["p"]
    ProjectMembership.objects.filter(project=p, user=world["admin"]).update(role=Role.OWNER)
    _set(c, p, True)
    url = f"/api/v1/projects/{p.pk}/"
    off = Project.objects.filter(pk=p.pk)
    with _during(
        "trueppm_api.apps.projects.program_schedule.capture_escalation",
        lambda: off.update(**{FIELD: False}),
    ) as hook:
        assert c.delete(url).status_code == 204
    assert hook.called
    assert off.get().is_deleted and off.get().show_cost_on_share_links is False

    off.update(**{FIELD: True})
    # The last moment another writer can commit: the restore holds the row from here on.
    with _during(
        "trueppm_api.apps.projects.views.lock_project_for_write",
        lambda: off.update(**{FIELD: False}),
    ) as hook:
        resp = c.post(f"{url}restore/", {}, format="json")
    assert hook.called and resp.status_code == 200, resp.content
    assert not off.get().is_deleted and off.get().show_cost_on_share_links is False
