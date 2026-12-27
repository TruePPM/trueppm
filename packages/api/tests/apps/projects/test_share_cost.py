"""Cost on share links (#4810): the "Show cost on share links" setting and its leaks.

A share page needs no sign-in, and cost is project Admin+ (ADR-1324 section 4), so each
test here closes one way a figure could reach the wrong reader: a link made earlier, a
cached body, a browser's stored copy, the member-readable snapshot, a board or schedule
link, a token, or a total that can be divided back into one person's rate.
"""

from __future__ import annotations

import json
import secrets
from decimal import Decimal
from typing import Any

import pytest
from django.core.cache import cache
from rest_framework.test import APIClient

from tests.apps.projects import cost_helpers as h
from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects import share_services
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.cost import _public_amount
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    ApiToken,
    Project,
    ShareContentKind,
    ShareLink,
)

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
