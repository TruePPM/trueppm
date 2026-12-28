"""Manual pin order (ADR-1740, #2663): ``POST /me/pinned/reorder/`` and its reads."""

from __future__ import annotations

import datetime as dt
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.profiles.models import UserPin
from trueppm_api.apps.profiles.pin_order import _display_key, ordered_pins, reorder_pin
from trueppm_api.apps.projects.models import Calendar, Program, Project

User = get_user_model()

PINNED_URL = "/api/v1/me/pinned/"
REORDER_URL = "/api/v1/me/pinned/reorder/"


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _pin(user: object, name: str, minutes_ago: int, *, program: bool = False) -> str:
    """Pin a new project (or program) for ``user``; returns the id the API names it by."""
    if program:
        target = Program.objects.create(name=name)
        ProgramMembership.objects.create(program=target, user=user, role=Role.VIEWER)
        pin = UserPin.objects.create(user=user, program=target)
    else:
        target = Project.objects.create(
            name=name, start_date=dt.date(2026, 1, 1), calendar=Calendar.objects.create(name=name)
        )
        ProjectMembership.objects.create(project=target, user=user, role=Role.VIEWER)
        pin = UserPin.objects.create(user=user, project=target)
    UserPin.objects.filter(pk=pin.pk).update(
        pinned_at=timezone.now() - dt.timedelta(minutes=minutes_ago)
    )
    return str(target.pk)


@pytest.fixture
def user(db):
    return User.objects.create_user(username="arranger", password="pw")


@pytest.fixture
def pins(user):
    """A, B, C, D, newest first; B is a program, so the list mixes kinds."""
    return {
        "A": _pin(user, "A", 1),
        "B": _pin(user, "B", 2, program=True),
        "C": _pin(user, "C", 3),
        "D": _pin(user, "D", 4),
    }


def _names(user: object) -> list[str]:
    return [row["name"] for row in _client(user).get(PINNED_URL).data]


@pytest.mark.django_db
def test_unarranged_pins_are_newest_first_with_null_positions(user, pins):
    rows = _client(user).get(PINNED_URL).data
    assert [(r["name"], r["position"]) for r in rows] == [
        ("A", None),
        ("B", None),
        ("C", None),
        ("D", None),
    ]


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("item", "anchor", "expected"),
    [
        ("D", {"before_id": "B"}, "ADBC"),
        ("A", {"after_id": "C"}, "BCAD"),
        ("B", {"to_end": True}, "ACDB"),
        ("C", {"before_id": "A"}, "CABD"),
        # `to_end: false` is "not given", so the other anchor stands alone.
        ("A", {"after_id": "B", "to_end": False}, "BACD"),
    ],
)
def test_each_anchor_form_moves_the_pin_and_persists(user, pins, item, anchor, expected):
    body = {k: pins.get(v, v) if isinstance(v, str) else v for k, v in anchor.items()}
    resp = _client(user).post(REORDER_URL, {"id": pins[item], **body}, format="json")
    assert resp.status_code == 200
    assert "".join(r["name"] for r in resp.data) == expected
    assert [r["position"] for r in resp.data] == [1, 2, 3, 4]
    assert "".join(_names(user)) == expected


@pytest.mark.django_db
@pytest.mark.parametrize(
    "body",
    [
        {},
        {"to_end": False},
        {"before_id": "B", "after_id": "C"},
        {"before_id": "B", "to_end": True},
        {"before_id": "not-a-uuid"},
        {"after_id": 7},
        {"before_id": None},
        # Itself.
        {"before_id": "A"},
    ],
)
def test_malformed_anchor_is_a_400_and_moves_nothing(user, pins, body):
    sent = {k: pins.get(v, v) if isinstance(v, str) else v for k, v in body.items()}
    resp = _client(user).post(REORDER_URL, {"id": pins["A"], **sent}, format="json")
    assert resp.status_code == 400
    assert not UserPin.objects.filter(user=user, position__isnull=False).exists()


@pytest.mark.django_db
@pytest.mark.parametrize("body", [[], "x", {"to_end": True}, {"id": "nope", "to_end": True}])
def test_malformed_body_is_a_400(user, pins, body):
    assert _client(user).post(REORDER_URL, body, format="json").status_code == 400


@pytest.mark.django_db
def test_an_anchor_the_caller_has_not_pinned_is_a_400(user, pins):
    other = User.objects.create_user(username="other", password="pw")
    theirs = _pin(other, "Theirs", 1)
    for anchor in (theirs, str(uuid.uuid4())):
        resp = _client(user).post(REORDER_URL, {"id": pins["A"], "after_id": anchor}, format="json")
        assert resp.status_code == 400
        assert resp.data == {"after_id": ["Not one of your pinned items."]}


@pytest.mark.django_db
def test_another_users_pin_is_a_404_indistinguishable_from_no_such_item(user, pins):
    """The answer must not say whether somebody else pinned it (ADR-0627 §D5)."""
    other = User.objects.create_user(username="other", password="pw")
    theirs = _pin(other, "Theirs", 1)
    c = _client(user)
    foreign = c.post(REORDER_URL, {"id": theirs, "to_end": True}, format="json")
    missing = c.post(REORDER_URL, {"id": str(uuid.uuid4()), "to_end": True}, format="json")
    assert (foreign.status_code, missing.status_code) == (404, 404)
    assert foreign.data == missing.data
    assert UserPin.objects.get(user=other).position is None


@pytest.mark.django_db
def test_two_people_arrange_the_same_items_independently(user, pins):
    other = User.objects.create_user(username="other", password="pw")
    for minutes, name in enumerate("AC"):
        project = Project.objects.get(pk=pins[name])
        ProjectMembership.objects.create(project=project, user=other, role=Role.VIEWER)
        pin = UserPin.objects.create(user=other, project=project)
        UserPin.objects.filter(pk=pin.pk).update(
            pinned_at=timezone.now() - dt.timedelta(minutes=minutes)
        )
    _client(user).post(REORDER_URL, {"id": pins["C"], "before_id": pins["A"]}, format="json")
    assert _names(user) == ["C", "A", "B", "D"]
    assert _names(other) == ["A", "C"]


@pytest.mark.django_db
def test_a_pin_added_after_arranging_lands_at_the_end(user, pins):
    c = _client(user)
    c.post(REORDER_URL, {"id": pins["D"], "before_id": pins["A"]}, format="json")
    _pin(user, "E", 0)
    _pin(user, "F", 5)
    assert _names(user) == ["D", "A", "B", "C", "E", "F"]


@pytest.mark.django_db
def test_reorder_requires_auth():
    assert APIClient().post(REORDER_URL, {}, format="json").status_code == 401


@pytest.mark.django_db
def test_position_is_absent_from_every_shared_payload(user, pins):
    c = _client(user)
    c.post(REORDER_URL, {"id": pins["D"], "before_id": pins["A"]}, format="json")
    bodies = [
        c.get(f"/api/v1/projects/{pins['A']}/").data,
        c.get(f"/api/v1/programs/{pins['B']}/").data,
        c.get("/api/v1/projects/").data["results"][0],
        c.get("/api/v1/programs/").data["results"][0],
    ]
    for body in bodies:
        assert "is_pinned" in body
        assert not {"position", "pin_position", "pinned_at"} & set(body)


@pytest.mark.django_db
def test_python_sort_key_matches_the_sql_order(user, pins):
    c = _client(user)
    c.post(REORDER_URL, {"id": pins["D"], "before_id": pins["A"]}, format="json")
    _pin(user, "E", 9)
    _pin(user, "F", 0)
    sql = [p.pk for p in ordered_pins(user)]
    python = [p.pk for p in sorted(UserPin.objects.filter(user=user), key=_display_key)]
    assert python == sql


@pytest.mark.django_db
def test_query_count_does_not_grow_with_the_list(user, pins, django_assert_num_queries):
    # Savepoint, lock and read, one bulk update, release.
    with django_assert_num_queries(4):
        reorder_pin(user, uuid.UUID(pins["D"]), before_id=uuid.UUID(pins["A"]))
    with django_assert_num_queries(1):
        list(ordered_pins(user))


@pytest.mark.django_db(transaction=True)
def test_a_reorder_that_waited_ranks_what_the_first_one_wrote():
    """Two tabs: the second blocks on the lock, then builds on the first's order.

    Sorting in SQL would fail this: after a lock wait PostgreSQL returns fresh values in
    the order they had before the wait.
    """
    user = User.objects.create_user(username="two-tabs", password="pw")
    ids = {n: uuid.UUID(_pin(user, n, i)) for i, n in enumerate("ABCD")}
    errors: list[BaseException] = []

    def second() -> None:
        try:
            reorder_pin(user, ids["C"], after_id=ids["D"])
        except BaseException as exc:  # surfaced on the main thread
            errors.append(exc)
        finally:
            connection.close()

    thread = threading.Thread(target=second)
    with transaction.atomic():
        reorder_pin(user, ids["D"], before_id=ids["A"])  # D A B C
        thread.start()
        thread.join(timeout=0.5)
        assert thread.is_alive(), "the second reorder should be waiting on the row lock"
    thread.join(timeout=10)
    assert not thread.is_alive()
    assert errors == []
    names = {pk: n for n, pk in ids.items()}
    assert "".join(names[p.project_id] for p in ordered_pins(user)) == "DCAB"
