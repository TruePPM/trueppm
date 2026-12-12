"""Every Celery connection to Valkey carries a socket bound, in both topologies (#5253).

The failover drill measured ~138 s from killing the Valkey primary to a Celery
verdict, while Sentinel had promoted within 11-23 s: kombu sets no socket
timeouts, Celery's result backend has no connect timeout, and a connect to the
vanished address waits on kernel SYN retries. These tests assert the bound
reaches the objects Celery and kombu actually build, not only the settings
dict: a key that the consumer does not read would pass a dict-only check.

``base`` is reloaded under a controlled environment so its module-level
``env()`` expressions re-evaluate (the pattern of ``test_email_settings.py``);
the autouse fixture reloads it again afterwards so other tests see a clean
module.
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Iterator
from types import ModuleType
from unittest import mock

import pytest
from celery import Celery
from kombu.transport.redis import Channel, SentinelChannel, Transport

from trueppm_api.settings import base

_SENTINEL_ENV = {
    "TRUEPPM_VALKEY_SENTINELS": "s0:26379,s1:26379",
    "TRUEPPM_VALKEY_MASTER_NAME": "trueppm",
}
_VALKEY_KEYS = (
    "TRUEPPM_VALKEY_SENTINELS",
    "TRUEPPM_VALKEY_MASTER_NAME",
    "TRUEPPM_VALKEY_PASSWORD",
    "TRUEPPM_VALKEY_SENTINEL_PASSWORD",
)


@pytest.fixture(autouse=True)
def _restore_base() -> Iterator[None]:
    yield
    importlib.reload(base)


def _reload(env: dict[str, str]) -> ModuleType:
    with mock.patch.dict(os.environ, {}, clear=False):
        for key in _VALKEY_KEYS:
            os.environ.pop(key, None)
        os.environ.update(env)
        return importlib.reload(base)


def _celery_app(settings: ModuleType) -> Celery:
    app = Celery("t5253", set_as_current=False)
    app.config_from_object(settings, namespace="CELERY")
    return app


def test_the_bounds_are_shorter_than_the_drill_window() -> None:
    # The drill's FAILOVER_WINDOW is 90 s; a bound at or above it cannot let a
    # retry reach the new primary inside the window.
    assert 0 < base.VALKEY_CELERY_SOCKET_CONNECT_TIMEOUT < 90
    assert 0 < base.VALKEY_CELERY_SOCKET_TIMEOUT < 90
    # Kombu's worker BRPOP asks the server to block for brpop_timeout; a read
    # timeout at or below it would fail every idle poll.
    assert Transport.brpop_timeout < base.VALKEY_CELERY_SOCKET_TIMEOUT


@pytest.mark.parametrize("env", [{}, _SENTINEL_ENV], ids=["single-endpoint", "sentinel"])
def test_broker_transport_options_carry_bounds_kombu_reads(env: dict[str, str]) -> None:
    settings = _reload(env)
    opts = settings.CELERY_BROKER_TRANSPORT_OPTIONS
    assert opts["socket_timeout"] == settings.VALKEY_CELERY_SOCKET_TIMEOUT
    assert opts["socket_connect_timeout"] == settings.VALKEY_CELERY_SOCKET_CONNECT_TIMEOUT
    # Kombu copies only the names in from_transport_options onto the channel.
    channel_cls = SentinelChannel if env else Channel
    assert {"socket_timeout", "socket_connect_timeout"} <= set(channel_cls.from_transport_options)


def test_single_endpoint_result_backend_is_bounded() -> None:
    settings = _reload({})
    backend = _celery_app(settings).backend
    assert type(backend).__name__ == "RedisBackend"
    assert backend.connparams["socket_timeout"] == settings.VALKEY_CELERY_SOCKET_TIMEOUT
    assert (
        backend.connparams["socket_connect_timeout"]
        == settings.VALKEY_CELERY_SOCKET_CONNECT_TIMEOUT
    )
    # The non-Sentinel visibility bound (#3188) survives the merge.
    assert settings.CELERY_BROKER_TRANSPORT_OPTIONS["visibility_timeout"] == 900


@pytest.mark.parametrize("sentinel_password", ["", "s3cret"])
def test_sentinel_result_backend_bounds_data_and_sentinel_connections(
    sentinel_password: str,
) -> None:
    env = dict(_SENTINEL_ENV)
    if sentinel_password:
        env["TRUEPPM_VALKEY_SENTINEL_PASSWORD"] = sentinel_password
    settings = _reload(env)
    backend = _celery_app(settings).backend
    assert type(backend).__name__ == "SentinelBackend"

    # Building the Sentinel object does not connect, so this inspects the real
    # kwargs redis-py will use without a live Valkey.
    sentinel = backend._get_sentinel_instance(**backend.connparams)
    expected = {
        "socket_timeout": settings.VALKEY_CELERY_SOCKET_TIMEOUT,
        "socket_connect_timeout": settings.VALKEY_CELERY_SOCKET_CONNECT_TIMEOUT,
    }
    # Data-node (master_for) connections.
    for key, value in expected.items():
        assert sentinel.connection_kwargs[key] == value
    # Sentinel connections: Celery passes sentinel_kwargs={} when unset, which
    # would stop redis-py inheriting the socket_* options, so they must be here.
    for sentinel_conn in sentinel.sentinels:
        kwargs = sentinel_conn.connection_pool.connection_kwargs
        for key, value in expected.items():
            assert kwargs[key] == value
        assert kwargs.get("password") == (sentinel_password or None)


def test_sentinel_broker_sentinel_kwargs_keep_the_password_and_the_bounds() -> None:
    settings = _reload({**_SENTINEL_ENV, "TRUEPPM_VALKEY_SENTINEL_PASSWORD": "pw"})
    sentinel_kwargs = settings.CELERY_BROKER_TRANSPORT_OPTIONS["sentinel_kwargs"]
    assert sentinel_kwargs == {
        "socket_timeout": settings.VALKEY_CELERY_SOCKET_TIMEOUT,
        "socket_connect_timeout": settings.VALKEY_CELERY_SOCKET_CONNECT_TIMEOUT,
        "password": "pw",
    }
    # Broker and result backend must both see Sentinel (ADR-0716).
    assert (
        settings.CELERY_RESULT_BACKEND_TRANSPORT_OPTIONS == settings.CELERY_BROKER_TRANSPORT_OPTIONS
    )
