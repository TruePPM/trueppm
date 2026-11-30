"""Exact vocabulary filters refuse values they cannot match (#4662)."""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient


@pytest.fixture
def client(db: object) -> APIClient:
    user = get_user_model().objects.create_user(username="vocab", password="pw")
    api = APIClient()
    api.force_authenticate(user=user)
    return api


@pytest.mark.parametrize(
    ("url", "good"),
    [
        ("/api/v1/tasks/?status=", "COMPLETE"),
        ("/api/v1/tasks/?type=", "bug"),
        ("/api/v1/dependencies/?dep_type=", "FS"),
    ],
)
def test_unknown_value_is_400_and_known_value_is_200(
    client: APIClient, url: str, good: str
) -> None:
    assert client.get(url + good).status_code == 200
    assert client.get(url + "nonsense").status_code == 400
