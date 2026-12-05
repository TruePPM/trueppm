"""A program deleted while a sample action is running answers 404, not 500 (#5260).

Both actions read the program without a lock (``get_object``) and lock the row
later. A concurrent teardown, sample reload or program delete can commit in
between; the nightly ``api:fuzz`` run (four workers) hit exactly that as a
``Program.DoesNotExist`` 500 on ``shift-sample-dates``.

The race is reproduced deterministically: the delete runs immediately before the
``SELECT ... FOR UPDATE`` on the program row is sent.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Callable
from io import StringIO
from typing import Any

import pytest
from django.core.management import call_command
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.access.services import hard_delete_program
from trueppm_api.apps.projects.models import Program, Project

pytestmark = pytest.mark.django_db


def _hard_delete(program: Program) -> None:
    hard_delete_program(program.pk)


def _soft_delete(program: Program) -> None:
    # What a program delete leaves behind: the tombstone, with its projects detached.
    Project.objects.filter(program=program).update(program=None)
    Program.objects.filter(pk=program.pk).update(is_deleted=True)


def _delete_before_program_lock(program: Program, delete: Callable[[Program], None]) -> Any:
    fired: list[bool] = []

    def wrapper(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:
        if not fired and "FOR UPDATE" in sql and 'FROM "projects_program"' in sql:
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


@pytest.mark.parametrize("delete", [_hard_delete, _soft_delete])
@pytest.mark.parametrize("action", ["shift-sample-dates", "remove-sample"])
def test_delete_before_the_row_lock_is_404(
    owner: Any, sample_program: Program, action: str, delete: Callable[[Program], None]
) -> None:
    client = APIClient()
    client.force_authenticate(user=owner)
    racing_delete, fired = _delete_before_program_lock(sample_program, delete)

    with racing_delete:
        response = client.post(f"/api/v1/programs/{sample_program.pk}/{action}/")

    assert fired, "the action never locked the program row, so no race was exercised"
    assert response.status_code == 404, response.content
    assert response.json() == {"detail": "No Program matches the given query."}


def test_command_skips_a_program_deleted_during_the_run(sample_program: Program) -> None:
    racing_delete, fired = _delete_before_program_lock(sample_program, _hard_delete)
    out = StringIO()

    with racing_delete:
        call_command("shift_sample_dates", stdout=out)

    assert fired
    assert "deleted during this run; skipped" in out.getvalue()
