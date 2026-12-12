"""Concurrent links of one account to two resources: exactly one wins (#5237).

There is no unique constraint behind "one resource per account", so the only thing
that stops two simultaneous links is the ``select_for_update`` on the target user row
in ``set_resource_user``. A ``transaction=True`` test is required because the lock is
only observable across real, separately committed connections.
"""

from __future__ import annotations

import threading
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connections
from rest_framework.test import APIClient

from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()


@pytest.mark.django_db(transaction=True)
def test_concurrent_links_of_one_user_to_two_resources_allow_exactly_one() -> None:
    admin = User.objects.create_user(username="race_admin", password="pw", email="a@x.test")
    ws = Workspace.objects.first() or Workspace.objects.create()
    WorkspaceMembership.objects.create(workspace=ws, user=admin, role=WorkspaceRole.ADMIN)
    person = User.objects.create_user(username="race_maria", password="pw", email="m@x.test")
    resources = [Resource.objects.create(name=f"Maria {i}") for i in range(2)]

    barrier = threading.Barrier(2)
    results: list[Any] = []

    def _link(resource: Resource) -> None:
        try:
            client = APIClient()
            client.force_authenticate(user=admin)
            barrier.wait(timeout=10)
            resp = client.post(
                f"/api/v1/resources/{resource.pk}/link-user/",
                {"user": person.pk},
                format="json",
            )
            code = resp.json().get("code") if resp.status_code >= 400 else None
            results.append((resp.status_code, code))
        finally:
            connections.close_all()

    threads = [threading.Thread(target=_link, args=(r,)) for r in resources]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)

    assert sorted(status for status, _ in results) == [200, 409], results
    assert [code for status, code in results if status == 409] == ["user_already_linked"]
    assert Resource.objects.filter(user_id=person.pk).count() == 1
