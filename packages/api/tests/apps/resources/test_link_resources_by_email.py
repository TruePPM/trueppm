"""The 0021 data migration's linking function (#3665), tested via the function it calls."""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.resources.backfill import link_unlinked_resources_by_email
from trueppm_api.apps.resources.models import Resource

pytestmark = pytest.mark.django_db


def _link() -> int:
    return link_unlinked_resources_by_email(Resource, get_user_model())


def test_links_on_a_single_case_insensitive_match() -> None:
    user = get_user_model().objects.create_user(username="a", email="Ann@Example.com", password="x")
    res = Resource.objects.create(name="Ann", email="ann@example.COM")
    assert _link() == 1
    res.refresh_from_db()
    assert res.user_id == user.pk


def test_ambiguous_email_stays_unlinked() -> None:
    User = get_user_model()
    User.objects.create_user(username="a1", email="dup@example.com", password="x")
    User.objects.create_user(username="a2", email="DUP@example.com", password="x")
    res = Resource.objects.create(name="Dup", email="dup@example.com")
    assert _link() == 0
    res.refresh_from_db()
    assert res.user_id is None


def test_unmatched_and_blank_email_stay_unlinked() -> None:
    get_user_model().objects.create_user(username="b", email="", password="x")
    nomatch = Resource.objects.create(name="Nobody", email="nobody@example.com")
    blank = Resource.objects.create(name="Blank", email="")
    assert _link() == 0
    for r in (nomatch, blank):
        r.refresh_from_db()
        assert r.user_id is None


def test_already_linked_resource_is_untouched_and_rerun_is_idempotent() -> None:
    User = get_user_model()
    owner = User.objects.create_user(username="o", email="o@example.com", password="x")
    other = User.objects.create_user(username="p", email="p@example.com", password="x")
    res = Resource.objects.create(name="Owned", email="p@example.com", user=owner)
    free = Resource.objects.create(name="Free", email="p@example.com")
    assert _link() == 1
    assert _link() == 0
    res.refresh_from_db()
    free.refresh_from_db()
    assert res.user_id == owner.pk
    assert free.user_id == other.pk


def test_user_with_an_existing_linked_resource_is_skipped() -> None:
    """The unlinked duplicate stays unlinked so cost pricing for that person is unchanged."""
    user = get_user_model().objects.create_user(username="d", email="d@example.com", password="x")
    linked = Resource.objects.create(name="Primary", email="other@example.com", user=user)
    dup = Resource.objects.create(name="Duplicate", email="D@example.com")
    assert _link() == 0
    linked.refresh_from_db()
    dup.refresh_from_db()
    assert linked.user_id == user.pk
    assert dup.user_id is None


def test_skip_rule_leaves_the_cost_line_unchanged() -> None:
    """A same-email duplicate at another rate stays unlinked, so project cost is stable."""
    from decimal import Decimal

    from tests.apps.projects import cost_helpers as h
    from trueppm_api.apps.projects.cost import project_cost_facts

    user = h.user("pricer")
    user.email = "pricer@example.com"
    user.save()
    p = h.project("Priced", budget="10000.00")
    task = h.task(p, "T1", 50)
    h.resource("Primary", user, "100.00")
    dup = Resource.objects.create(
        name="Duplicate", email="PRICER@example.com", cost_rate=Decimal("200.00")
    )
    h.log(task, user, 60)

    def lines() -> dict[str, Decimal | None]:
        cost = project_cost_facts([p.pk])[p.pk]
        return {ln.name: ln.cost for ln in cost.lines}

    before = lines()
    assert before == {"Primary": Decimal("100.00")}
    assert _link() == 0
    dup.refresh_from_db()
    assert dup.user_id is None
    assert lines() == before
