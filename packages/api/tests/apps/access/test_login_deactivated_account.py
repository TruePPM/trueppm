"""The login error does not reveal that an account is deactivated (#4297).

Decided: ``POST /api/v1/auth/token/`` answers a deactivated account exactly as it
answers a wrong password. See "The login error does not reveal account status" in
``architecture/auth.md``.
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient

User = get_user_model()

_PASSWORD = "correct-horse-battery-staple"
_WRONG_PASSWORD = "another-correct-horse-battery"


@pytest.fixture(autouse=True)
def _clear_throttle_cache() -> Iterator[None]:
    """Both login throttles are cache-backed; start each test with empty buckets."""
    cache.clear()
    yield
    cache.clear()


@pytest.mark.django_db
@pytest.mark.parametrize("identifier", ["skhoury", "sarah.khoury@example.com"])
def test_deactivated_account_gets_the_wrong_password_response(identifier: str) -> None:
    user = User.objects.create_user(
        username="skhoury", email="sarah.khoury@example.com", password=_PASSWORD
    )

    def login(password: str) -> tuple[int, bytes]:
        resp = APIClient().post(
            "/api/v1/auth/token/",
            {"username": identifier, "password": password},
            format="json",
        )
        return resp.status_code, resp.content

    assert login(_PASSWORD)[0] == 200, "fixture premise: the credentials work while active"
    wrong_password = login(_WRONG_PASSWORD)

    user.is_active = False
    user.save(update_fields=["is_active"])

    assert wrong_password[0] == 401
    assert login(_PASSWORD) == wrong_password
