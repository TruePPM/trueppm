"""Every Compose ``db`` healthcheck tolerates PostgreSQL crash recovery (#5646).

After an unclean stop PostgreSQL rejects connections until recovery ends. Without
a ``start_period`` those rejections use up ``retries``, the container is marked
unhealthy, and ``docker compose up`` aborts before starting the services that
depend on it, although the database comes up moments later.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml

_REPO = Path(__file__).resolve().parents[3]
_COMPOSE_FILES = (
    "docker-compose.yml",
    "docker-compose.prod.yml",
    "docker-compose.demo.yml",
    "packages/api/perf/capacity/docker-compose.capacity.yml",
)
_MIN_START_PERIOD_S = 300


@pytest.mark.parametrize("compose_file", _COMPOSE_FILES)
def test_db_healthcheck_allows_for_crash_recovery(compose_file: str) -> None:
    services = yaml.safe_load((_REPO / compose_file).read_text())["services"]
    start_period = str(services["db"]["healthcheck"].get("start_period", ""))
    match = re.fullmatch(r"(\d+)s", start_period)
    assert match, f"{compose_file}: db healthcheck needs a start_period in seconds"
    assert int(match.group(1)) >= _MIN_START_PERIOD_S


def test_every_compose_file_with_a_postgres_healthcheck_is_listed() -> None:
    """A new Compose file with its own database must join ``_COMPOSE_FILES``."""
    candidates = [*_REPO.glob("*compose*.y*ml"), *_REPO.glob("packages/api/perf/**/*compose*.y*ml")]
    found = {str(p.relative_to(_REPO)) for p in candidates if "pg_isready" in p.read_text()}
    assert found == set(_COMPOSE_FILES)
