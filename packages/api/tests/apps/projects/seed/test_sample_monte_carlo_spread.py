"""Every bundled sample project with work left forecasts a real P50 < P80 < P95 (#5394).

The engine only samples tasks that carry an optimistic / most-likely / pessimistic
triple (ADR-0093) or story points against a closed-sprint velocity history with
variance (ADR-1412); every other task is held at its scheduled duration. A seed whose
finish-driving work has neither reads P50 = P80 = P95, which looks like a broken
simulation. This pins the bundled seeds so a future edit cannot flatten them again.

Determinism: a sample is anchored on its import day and the engine's random stream is
seeded from its inputs (#4307), so the forecast depends on the calendar day the test
runs. Each assertion is therefore made at several pinned days (a weekend, a midweek
day, a day months later), so the test proves the spread holds across anchors and
cannot pass today and fail on some later day.
"""

from __future__ import annotations

import datetime as dt
import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone as django_timezone

from trueppm_api.apps.projects.models import Project, Task
from trueppm_api.apps.projects.seed import importer as seed_importer
from trueppm_api.apps.projects.seed.samples import SAMPLES, load_sample
from trueppm_api.apps.scheduling.models import ProjectForecastSnapshot
from trueppm_api.apps.scheduling.views import simulate_and_record_monte_carlo

pytestmark = pytest.mark.django_db

User = get_user_model()

#: The days each sample is loaded on (its anchor) and forecast from (its data date).
PINNED_DAYS = (dt.date(2026, 12, 19), dt.date(2027, 1, 6), dt.date(2027, 3, 15))

#: Finished projects: nothing left to sample, so the forecast is the one actual finish.
#: Named, so a project that goes flat for any other reason fails instead of passing.
COMPLETE_PROJECTS = {("ga-launch", "Platform Hardening & Scale")}

#: Velocity-only projects whose upper tail is an atom: the shared-capacity draw
#: (ADR-1412) puts the 80th and 95th percentile runs on the same day, so only
#: P50 < P80 <= P95 (and P50 < P95) is asserted for them.
UPPER_TAIL_ATOM = {("aurora-mobile-app", "Aurora App")}

#: Criterion 3 tolerance: on each pinned day the live P50 must sit within this many days
#: of the last seeded snapshot's own P50. The snapshots carry a +/-1 day jitter and the
#: live run varies a few days with the anchor's weekday; a history two or three weeks off
#: the live forecast must fail.
HISTORY_TOLERANCE_DAYS = 7

N_SIMULATIONS = 1000


@contextmanager
def _pinned_today(monkeypatch: pytest.MonkeyPatch, day: dt.date) -> Iterator[None]:
    """Make ``day`` both the seed anchor (import day) and every project's "today"."""

    class _Date(dt.date):
        @classmethod
        def today(cls) -> _Date:  # type: ignore[override]
            return cls(day.year, day.month, day.day)

    # Midday UTC is the same calendar day in every zone the samples use.
    now = dt.datetime(day.year, day.month, day.day, 15, 0, tzinfo=dt.UTC)
    with monkeypatch.context() as patch:
        patch.setattr(seed_importer, "date", _Date)
        patch.setattr(django_timezone, "now", lambda: now)
        yield


def _forecast(project: Project, user: Any) -> tuple[dt.date, dt.date, dt.date]:
    result = simulate_and_record_monte_carlo(
        str(project.id), n_simulations=N_SIMULATIONS, n_explicit=True, user=user, persist=False
    )
    assert isinstance(result, dict), f"{project.name}: refused: {result!r}"
    return tuple(  # type: ignore[return-value]
        dt.date.fromisoformat(str(result[p])[:10]) for p in ("p50", "p80", "p95")
    )


def _has_open_work(project: Project) -> bool:
    return (
        Task.objects.filter(project=project, is_deleted=False).exclude(status="COMPLETE").exists()
    )


@pytest.mark.parametrize("day", PINNED_DAYS, ids=str)
@pytest.mark.parametrize("key", sorted(SAMPLES))
def test_sample_projects_forecast_a_strict_spread(
    monkeypatch: pytest.MonkeyPatch, key: str, day: dt.date
) -> None:
    user = User.objects.create_user(username=f"mc-{key}", password="x")
    with _pinned_today(monkeypatch, day):
        program = load_sample(key, owner=user, create_users=True)
        projects = list(Project.objects.filter(program=program).order_by("name"))
        assert projects
        bad: list[str] = []
        for project in projects:
            p50, p80, p95 = _forecast(project, user)
            label = f"{project.name}: {p50} / {p80} / {p95}"
            if (key, project.name) in COMPLETE_PROJECTS:
                # Flat because it is finished, not merely flat.
                assert not _has_open_work(project), f"{key}/{project.name} has open work"
                if not p50 == p80 == p95:
                    bad.append(f"{label} (complete, expected one date)")
                continue
            assert _has_open_work(project), f"{key}/{project.name} is complete: name it"
            if (key, project.name) in UPPER_TAIL_ATOM:
                if not (p50 < p80 <= p95 and p50 < p95):
                    bad.append(f"{label} (expected P50 < P80 <= P95)")
            elif not p50 < p80 < p95:
                bad.append(label)
    assert not bad, f"{key} @ {day}: forecast is not a P50 < P80 < P95 spread: {bad}"


@pytest.mark.parametrize("day", PINNED_DAYS, ids=str)
@pytest.mark.parametrize("key", sorted(SAMPLES))
def test_seeded_forecast_history_ends_near_the_live_forecast(
    monkeypatch: pytest.MonkeyPatch, key: str, day: dt.date
) -> None:
    """Criterion 3: the seeded trend ends where the live Monte Carlo run lands.

    For every project that seeds a ``forecast_history``, the live P50 on each pinned
    day is within :data:`HISTORY_TOLERANCE_DAYS` of the newest snapshot's P50. A
    finished project must not seed one at all: a trend ending after its actual finish
    would chart a forecast for work that is already done.
    """
    document = json.loads(SAMPLES[key].path.read_text(encoding="utf-8"))
    with_history = {p["name"] for p in document["projects"] if p.get("forecast_history")}
    user = User.objects.create_user(username=f"mc-history-{key}", password="x")
    with _pinned_today(monkeypatch, day):
        program = load_sample(key, owner=user, create_users=True)
        bad: list[str] = []
        for project in Project.objects.filter(program=program):
            if not _has_open_work(project):
                assert project.name not in with_history, (
                    f"{key}/{project.name} is complete but seeds a forecast_history"
                )
                continue
            if project.name not in with_history:
                continue
            last = (
                ProjectForecastSnapshot.objects.filter(project=project)
                .order_by("-captured_at")
                .first()
            )
            assert last is not None, project.name
            assert last.mc_p50_finish, project.name
            p50, _p80, _p95 = _forecast(project, user)
            gap = abs((p50 - last.mc_p50_finish).days)
            if gap > HISTORY_TOLERANCE_DAYS:
                bad.append(
                    f"{project.name}: live P50 {p50} is {gap}d from history {last.mc_p50_finish}"
                )
    assert not bad, f"{key} @ {day}: {bad}"


def test_named_projects_exist() -> None:
    for key, name in COMPLETE_PROJECTS | UPPER_TAIL_ATOM:
        document = json.loads(SAMPLES[key].path.read_text(encoding="utf-8"))
        assert name in {p["name"] for p in document["projects"]}, (key, name)
