"""Tests for trueppm_api.settings.dev._assert_dev_environment_safe (#256).

The guard prevents the dev settings module — which sets AllowAny and
ALLOWED_HOSTS=['*'] — from being loaded outside a developer workstation
or test runner.
"""

from __future__ import annotations

import pytest

from trueppm_api.settings.dev import _assert_dev_environment_safe


def test_pytest_marker_in_env_allows_load() -> None:
    """PYTEST_CURRENT_TEST in env permits dev settings (test runner case)."""
    _assert_dev_environment_safe(env={"PYTEST_CURRENT_TEST": "1"}, modules={})


def test_pytest_module_loaded_allows_load() -> None:
    """pytest already imported in process permits dev settings (test runner case)."""
    _assert_dev_environment_safe(env={}, modules={"pytest": object()})


def test_mypy_module_loaded_allows_load() -> None:
    """mypy already imported permits dev settings (django-stubs introspection)."""
    _assert_dev_environment_safe(env={}, modules={"mypy": object()})


def test_explicit_opt_in_allows_load() -> None:
    """TRUEPPM_ALLOW_DEV_SETTINGS=1 permits dev settings (developer workstation)."""
    _assert_dev_environment_safe(env={"TRUEPPM_ALLOW_DEV_SETTINGS": "1"}, modules={})


def test_no_marker_and_no_pytest_raises() -> None:
    """Loading dev settings outside dev or pytest raises — prod/staging must not boot."""
    with pytest.raises(RuntimeError, match="outside local dev"):
        _assert_dev_environment_safe(env={}, modules={})


def test_empty_opt_in_value_does_not_count() -> None:
    """An empty TRUEPPM_ALLOW_DEV_SETTINGS does not opt in."""
    with pytest.raises(RuntimeError):
        _assert_dev_environment_safe(env={"TRUEPPM_ALLOW_DEV_SETTINGS": ""}, modules={})


def test_jwt_key_required_flag_without_key_raises() -> None:
    """Compose sets the flag; an overridden command that drops the key must fail loudly."""
    from django.core.exceptions import ImproperlyConfigured

    from trueppm_api.settings.dev import _assert_jwt_signing_key_set

    with pytest.raises(ImproperlyConfigured, match="JWT_SIGNING_KEY"):
        _assert_jwt_signing_key_set(env={"TRUEPPM_REQUIRE_JWT_SIGNING_KEY": "1"})
    with pytest.raises(ImproperlyConfigured):
        _assert_jwt_signing_key_set(
            env={"TRUEPPM_REQUIRE_JWT_SIGNING_KEY": "1", "JWT_SIGNING_KEY": ""}
        )


def test_jwt_key_required_flag_with_key_or_without_flag_passes() -> None:
    """The guard is inert outside compose and satisfied once the key is exported."""
    from trueppm_api.settings.dev import _assert_jwt_signing_key_set

    _assert_jwt_signing_key_set(
        env={"TRUEPPM_REQUIRE_JWT_SIGNING_KEY": "1", "JWT_SIGNING_KEY": "k"}
    )
    _assert_jwt_signing_key_set(env={})


def test_jwt_key_loaded_from_key_file_for_exec_shells(tmp_path) -> None:  # type: ignore[no-untyped-def]
    """`compose exec` never sees the command's exports; the key file stands in."""
    from trueppm_api.settings.dev import _assert_jwt_signing_key_set

    key_file = tmp_path / "jwt"
    key_file.write_text("generated-key\n")
    env = {
        "TRUEPPM_REQUIRE_JWT_SIGNING_KEY": "1",
        "TRUEPPM_JWT_SIGNING_KEY_FILE": str(key_file),
    }
    _assert_jwt_signing_key_set(env=env)
    assert env["JWT_SIGNING_KEY"] == "generated-key"


def test_jwt_key_file_missing_or_empty_still_raises(tmp_path) -> None:  # type: ignore[no-untyped-def]
    """A missing or empty key file must not satisfy the guard (fail closed)."""
    from django.core.exceptions import ImproperlyConfigured

    from trueppm_api.settings.dev import _assert_jwt_signing_key_set

    empty = tmp_path / "empty"
    empty.write_text("\n")
    for path in (tmp_path / "absent", empty):
        env = {
            "TRUEPPM_REQUIRE_JWT_SIGNING_KEY": "1",
            "TRUEPPM_JWT_SIGNING_KEY_FILE": str(path),
        }
        with pytest.raises(ImproperlyConfigured, match="TRUEPPM_JWT_SIGNING_KEY_FILE"):
            _assert_jwt_signing_key_set(env=env)
        assert "JWT_SIGNING_KEY" not in env
