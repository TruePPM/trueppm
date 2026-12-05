"""A program deleted while a program action is running answers 404 (#5260).

The sample actions, ``destroy``, ``split``, ``close``, ``reopen`` and
``transfer-sponsorship`` read the program without a lock
(``get_object``) and lock the row later. A concurrent teardown, sample reload or
program delete can commit in between; the nightly ``api:fuzz`` run (four workers)
hit exactly that as a ``Program.DoesNotExist`` 500 on ``shift-sample-dates``.

The race is reproduced deterministically: the delete runs immediately before a
chosen query is sent, either the locking ``SELECT`` on the program row or
the sample actions' earlier ``is_sample`` check.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Callable
from io import StringIO
from typing import Any

import pytest
from django.core.management import CommandError, call_command
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.access.services import delete_program_cascade, hard_delete_program
from trueppm_api.apps.projects.models import Program, Project

pytestmark = pytest.mark.django_db


def _hard_delete(program: Program) -> None:
    hard_delete_program(program.pk)


def _soft_delete(program: Program) -> None:
    # What a program delete leaves behind: the tombstone, with its projects detached.
    Project.objects.filter(program=program).update(program=None)
    Program.objects.filter(pk=program.pk).update(is_deleted=True)


def _is_program_lock(sql: str) -> bool:
    locks = "FOR UPDATE" in sql or "FOR NO KEY UPDATE" in sql
    return locks and 'FROM "projects_program"' in sql


def _is_sample_check(sql: str) -> bool:
    # The bare EXISTS only: the program queryset also mentions is_sample in an annotation.
    return sql.startswith('SELECT %s AS "a" FROM "projects_project"') and "is_sample" in sql


def _delete_before(
    matches: Callable[[str], bool], program: Program, delete: Callable[[Program], None]
) -> Any:
    fired: list[bool] = []

    def wrapper(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:
        if not fired and matches(sql):
            fired.append(True)
            delete(program)
        return execute(sql, params, many, context)

    return connection.execute_wrapper(wrapper), fired


@pytest.fixture
def owner(django_user_model: Any) -> Any:
    return django_user_model.objects.create_user(username="race-owner", password="pw")


@pytest.fixture
def sample_program(owner: Any) -> Program:
    anchor = timezone.localdate() - dt.timedelta(days=49)
    program = Program.objects.create(name="Demo", sample_anchor_date=anchor)
    ProgramMembership.objects.create(program=program, user=owner, role=Role.OWNER)
    Project.objects.create(name="P", program=program, start_date=anchor, is_sample=True)
    return program


def _call(client: APIClient, program: Program, action: str) -> Any:
    url = f"/api/v1/programs/{program.pk}/"
    if action == "destroy":
        return client.delete(url)
    body: dict[str, Any] | None = None
    if action == "split":
        body = {"splits": [{"name": "Sub", "project_ids": []}]}
    elif action == "transfer-sponsorship":
        successor = ProgramMembership.objects.get(program=program, role=Role.ADMIN).user_id
        body = {"new_owner_user_id": successor}
    return client.post(f"{url}{action}/", body, format="json")


@pytest.mark.parametrize("delete", [_hard_delete, _soft_delete])
@pytest.mark.parametrize(
    "action",
    [
        "shift-sample-dates",
        "remove-sample",
        "destroy",
        "split",
        "close",
        "reopen",
        "transfer-sponsorship",
    ],
)
def test_delete_before_the_row_lock_is_404(
    owner: Any,
    django_user_model: Any,
    sample_program: Program,
    action: str,
    delete: Callable[[Program], None],
) -> None:
    if action == "reopen":
        Program.objects.filter(pk=sample_program.pk).update(is_closed=True)
    elif action == "transfer-sponsorship":
        successor = django_user_model.objects.create_user(username="race-admin", password="pw")
        ProgramMembership.objects.create(program=sample_program, user=successor, role=Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=owner)
    racing_delete, fired = _delete_before(_is_program_lock, sample_program, delete)

    with racing_delete:
        response = _call(client, sample_program, action)

    assert fired, "the action never locked the program row, so no race was exercised"
    assert response.status_code == 404, response.content
    assert response.json() == {"detail": "No Program matches the given query."}
    assert not Program.objects.filter(name="Sub").exists()


@pytest.mark.parametrize("delete", [_hard_delete, _soft_delete])
@pytest.mark.parametrize("action", ["shift-sample-dates", "remove-sample"])
def test_delete_before_the_sample_check_is_404(
    owner: Any, sample_program: Program, action: str, delete: Callable[[Program], None]
) -> None:
    client = APIClient()
    client.force_authenticate(user=owner)
    racing_delete, fired = _delete_before(_is_sample_check, sample_program, delete)

    with racing_delete:
        response = _call(client, sample_program, action)

    assert fired, "the action never ran the sample check, so no race was exercised"
    assert response.status_code == 404, response.content
    assert response.json() == {"detail": "No Program matches the given query."}


@pytest.mark.parametrize("action", ["shift-sample-dates", "remove-sample"])
def test_live_non_sample_program_is_still_400(
    owner: Any, sample_program: Program, action: str
) -> None:
    Project.objects.filter(program=sample_program).update(is_sample=False)
    client = APIClient()
    client.force_authenticate(user=owner)

    response = _call(client, sample_program, action)

    assert response.status_code == 400, response.content
    assert Program.objects.filter(pk=sample_program.pk, is_deleted=False).exists()


def test_command_skips_a_program_deleted_during_the_run(sample_program: Program) -> None:
    racing_delete, fired = _delete_before(_is_program_lock, sample_program, _hard_delete)
    out = StringIO()

    with racing_delete:
        call_command("shift_sample_dates", stdout=out)

    assert fired
    assert "deleted during this run; skipped" in out.getvalue()


def test_command_rejects_a_trashed_program_id(sample_program: Program) -> None:
    delete_program_cascade(sample_program.pk)

    with pytest.raises(CommandError, match="No program with id"):
        call_command("shift_sample_dates", program=str(sample_program.pk))
