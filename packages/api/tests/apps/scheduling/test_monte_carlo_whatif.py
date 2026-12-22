"""Tests for GET /api/v1/projects/<pk>/monte-carlo/whatif/ (#993).

The what-if endpoint perturbs one task's duration and recomputes the CPM + Monte
Carlo forecast entirely in memory, returning the current vs perturbed forecast,
whether the critical path changed, and the signed deltas — persisting nothing.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient
from rest_framework.throttling import ScopedRateThrottle

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    DeliveryMode,
    Dependency,
    Project,
    Sprint,
    SprintState,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.scheduling.models import MonteCarloRun, ProjectForecastSnapshot
from trueppm_api.apps.scheduling.views import mc_latest_cache_key

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _clear_throttle_cache() -> object:
    """The what-if throttle history lives in the LocMem cache; clear it around each
    test so the 6/min scope never leaves a later test pre-throttled."""
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="whatif_user", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(
        name="What-If Project", start_date=date(2026, 1, 5), calendar=calendar
    )


@pytest.fixture
def long_task(project: Project) -> Task:
    """The critical (longest) task — a deterministic 10-day task with no successors."""
    return Task.objects.create(project=project, name="Long", duration=10)


@pytest.fixture
def short_task(project: Project) -> Task:
    """A parallel, non-critical 3-day task."""
    return Task.objects.create(project=project, name="Short", duration=3)


@pytest.fixture
def member_client(user: object, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/monte-carlo/whatif/"


# ---------------------------------------------------------------------------
# Happy path
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestWhatIfLagDeltaCap:
    def test_lag_delta_table_over_request_cap_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
        settings: object,
    ) -> None:
        """Both what-if simulations run under MC_LAG_DELTA_CELL_CAP (#4129)."""
        tasks = [long_task, short_task]
        for i in range(4):
            tasks.append(Task.objects.create(project=project, name=f"X{i}", duration=5))
        for i in range(1, len(tasks)):
            Dependency.objects.create(predecessor=tasks[i - 1], successor=tasks[i], lag=i)
        settings.MC_LAG_DELTA_CELL_CAP = 10  # type: ignore[attr-defined]
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 10},
        )
        assert r.status_code == 400, r.data
        assert "lag-delta table would exceed 10 cells" in str(r.data)

    def test_engine_sample_cell_cap_returns_400_not_an_upsell(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
    ) -> None:
        """The engine's sampled-duration cell cap is a hard ceiling on the what-if too.

        No tier raises it, so the what-if must not answer with the 402 ``tier``
        upsell; the engine's own message reaches the client as a 400 detail.
        """
        from unittest import mock

        with mock.patch("trueppm_scheduler.engine.montecarlo.run._MAX_SAMPLE_CELLS", 5):
            r = member_client.get(
                _url(project),
                {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 10},
            )
        assert r.status_code == 400, r.data
        assert "tier" not in r.data
        assert r.data["detail"].startswith("Monte Carlo sampled durations would exceed 5 cells")


@pytest.mark.django_db
class TestWhatIfHappyPath:
    def test_slipping_critical_task_pushes_forecast_later(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
    ) -> None:
        """A positive duration_delta on the critical task pushes every percentile and
        the CPM finish later; the critical path (a single longest task) is unchanged."""
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 5, "n_simulations": 100},
        )
        assert r.status_code == 200, r.data
        body = r.data
        assert body["task_id"] == str(long_task.pk)
        long_task.refresh_from_db()
        assert body["qualified_id"] == format_qualified_task_ref(long_task)
        leg = body["current"]
        position = leg["critical_path"].index(str(long_task.pk))
        assert leg["critical_path_qualified_ids"][position] == body["qualified_id"]
        assert body["applied"] == {
            "base_duration_days": 10,
            "duration_delta_days": 5,
            "new_duration_days": 15,
        }
        # Deterministic tasks => flat MC band equal to the CPM finish; a +5-day slip
        # moves all of them later (positive = worse).
        for key in ("p50", "p80", "p95", "cpm_finish"):
            assert body["delta_vs_current"][key] > 0
        assert body["whatif"]["cpm_finish"] > body["current"]["cpm_finish"]
        assert body["critical_path_changed"] is False
        assert body["runs"] == 100
        assert body["n_simulations"] == body["runs"]  # #4663
        assert str(long_task.pk) in body["current"]["critical_path"]

    def test_new_duration_absolute_form(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
    ) -> None:
        """new_duration sets the absolute duration; the endpoint reports the implied
        signed delta versus the task's current duration."""
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "new_duration": 4, "n_simulations": 50},
        )
        assert r.status_code == 200, r.data
        assert r.data["applied"] == {
            "base_duration_days": 10,
            "duration_delta_days": -6,
            "new_duration_days": 4,
        }
        # Shrinking the critical task from 10 to 4 pulls the finish in (negative delta).
        assert r.data["delta_vs_current"]["cpm_finish"] < 0

    def test_critical_path_flips_when_short_task_overtakes(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
    ) -> None:
        """Slipping the short parallel task past the long one flips the critical path,
        so critical_path_changed is True."""
        r = member_client.get(
            _url(project),
            {"task_id": str(short_task.pk), "duration_delta": 20, "n_simulations": 50},
        )
        assert r.status_code == 200, r.data
        assert r.data["critical_path_changed"] is True
        # The short task now dominates the finish.
        assert str(short_task.pk) in r.data["whatif"]["critical_path"]

    def test_viewer_can_read(
        self,
        db: object,
        project: Project,
        long_task: Task,
    ) -> None:
        """Read access (Viewer) is sufficient — this is a non-mutating compute."""
        viewer = User.objects.create_user(username="whatif_viewer", password="pw")
        ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
        c = APIClient()
        c.force_authenticate(user=viewer)
        r = c.get(_url(project), {"task_id": str(long_task.pk), "duration_delta": 1})
        assert r.status_code == 200


# ---------------------------------------------------------------------------
# CPM and the Monte Carlo bands move together, on every sampling branch (#3533)
# ---------------------------------------------------------------------------


def _velocity_history(project: Project) -> None:
    """Four closed sprints, mean 30 points over a two-week cadence.

    Gives the project the velocity signal a SCRUM task with story points needs to
    take the engine's *first* sampling branch, which reads neither ``duration`` nor
    the PERT triple.
    """
    rows = [
        (20, date(2025, 10, 6), date(2025, 10, 17)),
        (40, date(2025, 10, 20), date(2025, 10, 31)),
        (25, date(2025, 11, 3), date(2025, 11, 14)),
        (35, date(2025, 11, 17), date(2025, 11, 28)),
    ]
    for i, (points, start, finish) in enumerate(rows, start=1):
        Sprint.objects.create(
            project=project,
            name=f"Sprint {i}",
            state=SprintState.COMPLETED,
            start_date=start,
            finish_date=finish,
            committed_points=32,
            completed_points=points,
        )


@pytest.mark.django_db
class TestWhatIfMovesCpmAndBandsTogether:
    """The deterministic finish and the probabilistic bands must agree that the
    perturbation happened (#3533).

    The engine picks a task's sampled duration by priority — velocity, then the
    three-point PERT triple, then the deterministic duration — and the what-if used
    to shift only the last two. For a SCRUM task on a project with velocity signal
    the CPM finish moved while P50/P80/P95 returned a flat zero delta, and the
    response reported both: an MCP client reads that as ground truth that a proposed
    slip carries no schedule risk. One test per branch, because the shipped bug was
    exactly "two of the three branches covered".
    """

    def test_velocity_sampled_scrum_task(self, member_client: APIClient, project: Project) -> None:
        """The branch that was silently unreachable.

        ``duration=1`` against a ~55-point backlog keeps the sampled-column floor
        (which clamps every sample up to the deterministic duration) well clear of
        the velocity draws, so the bands here can only move if the perturbation
        reached the input the velocity branch actually reads.
        """
        _velocity_history(project)
        task = Task.objects.create(
            project=project,
            name="Story",
            duration=1,
            story_points=55,
            delivery_mode=DeliveryMode.SCRUM,
        )

        r = member_client.get(
            _url(project),
            {"task_id": str(task.pk), "duration_delta": 20, "n_simulations": 400},
        )
        assert r.status_code == 200, r.data
        deltas = r.data["delta_vs_current"]
        assert deltas["cpm_finish"] > 0, deltas
        for band in ("p50", "p80", "p95"):
            assert deltas[band] > 0, f"{band} did not move with the CPM finish: {deltas}"

    def test_three_point_estimated_task(self, member_client: APIClient, project: Project) -> None:
        task = Task.objects.create(
            project=project,
            name="Estimated",
            duration=10,
            optimistic_duration=8,
            most_likely_duration=10,
            pessimistic_duration=20,
        )

        r = member_client.get(
            _url(project),
            {"task_id": str(task.pk), "duration_delta": 10, "n_simulations": 400},
        )
        assert r.status_code == 200, r.data
        deltas = r.data["delta_vs_current"]
        assert deltas["cpm_finish"] > 0, deltas
        for band in ("p50", "p80", "p95"):
            assert deltas[band] > 0, f"{band} did not move with the CPM finish: {deltas}"

    def test_deterministic_task(
        self, member_client: APIClient, project: Project, long_task: Task
    ) -> None:
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 10, "n_simulations": 400},
        )
        assert r.status_code == 200, r.data
        deltas = r.data["delta_vs_current"]
        assert deltas["cpm_finish"] > 0, deltas
        for band in ("p50", "p80", "p95"):
            assert deltas[band] > 0, f"{band} did not move with the CPM finish: {deltas}"

    def test_a_zero_delta_moves_neither(self, member_client: APIClient, project: Project) -> None:
        """The other half of the invariant. Both runs share a fixed seed, so a flat
        band here is the absence of a perturbation, not RNG noise cancelling out."""
        _velocity_history(project)
        task = Task.objects.create(
            project=project,
            name="Story",
            duration=1,
            story_points=55,
            delivery_mode=DeliveryMode.SCRUM,
        )

        r = member_client.get(
            _url(project),
            {"task_id": str(task.pk), "duration_delta": 0, "n_simulations": 400},
        )
        assert r.status_code == 200, r.data
        assert r.data["delta_vs_current"] == {"p50": 0, "p80": 0, "p95": 0, "cpm_finish": 0}

    def test_pulling_in_all_remaining_work_keeps_the_critical_path(
        self, member_client: APIClient, project: Project
    ) -> None:
        """A pull-in of the last day must not read as completion. Pinning the task at
        invented actuals moved the finish two working days on a one-day pull-in and
        reported its predecessor as no longer critical."""
        project.start_date = date(2027, 3, 1)  # Monday
        project.status_date = date(2027, 3, 8)
        project.save()
        pred = Task.objects.create(project=project, name="Pred", duration=5)
        target = Task.objects.create(project=project, name="Last", duration=1, percent_complete=50)
        succ = Task.objects.create(project=project, name="Succ", duration=3)
        Dependency.objects.create(predecessor=pred, successor=target, lag=0)
        Dependency.objects.create(predecessor=target, successor=succ, lag=0)

        r = member_client.get(
            _url(project),
            {"task_id": str(target.pk), "duration_delta": -1, "n_simulations": 100},
        )

        assert r.status_code == 200, r.data
        assert r.data["critical_path_changed"] is False
        assert str(pred.pk) in r.data["whatif"]["critical_path"]
        assert r.data["delta_vs_current"]["cpm_finish"] == -1
        task = Task.objects.get(pk=target.pk)
        assert task.actual_finish is None
        assert task.percent_complete == 50

    @pytest.mark.parametrize(
        ("delta", "expected"),
        [(2, 7), (-1, 4), (-2, 3), (-3, 0), (-4, 0), (-9, 0)],
        ids=["slip", "pull-in", "one-day-left", "exhausted", "past-exhausted", "far-past"],
    )
    def test_applied_reports_the_duration_the_forecast_used(
        self, member_client: APIClient, project: Project, delta: int, expected: int
    ) -> None:
        """5d at 40% has 2 elapsed and 3 remaining days. ``base + delta`` read 2 and 1 at
        -3 and -4, describing a duration the engine never simulated."""
        task = Task.objects.create(project=project, name="Task", duration=5, percent_complete=40)

        r = member_client.get(
            _url(project),
            {"task_id": str(task.pk), "duration_delta": delta, "n_simulations": 100},
        )

        assert r.status_code == 200, r.data
        assert r.data["applied"] == {
            "base_duration_days": 5,
            "duration_delta_days": delta,
            "new_duration_days": expected,
        }

    def test_a_bigger_pull_in_across_a_start_to_start_link_never_finishes_later(
        self, member_client: APIClient, project: Project
    ) -> None:
        """#4819: once a pull-in uses up the remaining work, the SS link out of the task
        still reads its recorded start (ADR-1474), so pulling in more never moves the
        what-if finish later."""
        project.status_date = date(2027, 3, 8)
        project.save()
        pred = Task.objects.create(project=project, name="Pred", duration=5)
        target = Task.objects.create(
            project=project,
            name="Started",
            duration=5,
            percent_complete=40,
            actual_start=date(2027, 3, 5),
        )
        succ = Task.objects.create(project=project, name="Succ", duration=3)
        Dependency.objects.create(predecessor=pred, successor=target, lag=0)
        Dependency.objects.create(predecessor=target, successor=succ, lag=2, dep_type="SS")

        finishes = []
        for delta in (-2, -3, -4):
            r = member_client.get(
                _url(project),
                {"task_id": str(target.pk), "duration_delta": delta, "n_simulations": 100},
            )
            assert r.status_code == 200, r.data
            finishes.append(r.data["whatif"]["cpm_finish"])
        assert finishes[1] <= finishes[0]
        assert finishes[2] == finishes[1]


# ---------------------------------------------------------------------------
# Non-mutation guarantee
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestWhatIfNonMutating:
    def test_nothing_is_persisted(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
    ) -> None:
        """The DB and cache are untouched: the task keeps its duration, no
        MonteCarloRun / ProjectForecastSnapshot rows are written, and the mc_latest
        cache stays empty."""
        assert MonteCarloRun.objects.count() == 0
        assert ProjectForecastSnapshot.objects.count() == 0
        cache_key = mc_latest_cache_key(project.pk)
        assert cache.get(cache_key) is None

        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 7, "n_simulations": 50},
        )
        assert r.status_code == 200

        long_task.refresh_from_db()
        assert long_task.duration == 10  # unchanged
        assert MonteCarloRun.objects.count() == 0
        assert ProjectForecastSnapshot.objects.count() == 0
        assert cache.get(cache_key) is None

    def test_story_points_are_not_persisted(
        self,
        member_client: APIClient,
        project: Project,
    ) -> None:
        """A velocity-sampled task is perturbed through its ``story_points`` (#3533),
        which is a *committed backlog* number a team reads off the board — so the
        in-memory shift must not reach the row."""
        _velocity_history(project)
        task = Task.objects.create(
            project=project,
            name="Story",
            duration=1,
            story_points=55,
            delivery_mode=DeliveryMode.SCRUM,
        )

        r = member_client.get(
            _url(project),
            {"task_id": str(task.pk), "duration_delta": 20, "n_simulations": 50},
        )
        assert r.status_code == 200, r.data

        task.refresh_from_db()
        assert task.story_points == 55
        assert task.duration == 1


# ---------------------------------------------------------------------------
# Validation / permission errors
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestWhatIfErrors:
    def test_unauthenticated_returns_401(self, project: Project, long_task: Task) -> None:
        c = APIClient()
        r = c.get(_url(project), {"task_id": str(long_task.pk), "duration_delta": 1})
        assert r.status_code == 401

    def test_non_member_returns_403(self, db: object, project: Project, long_task: Task) -> None:
        outsider = User.objects.create_user(username="whatif_outsider", password="pw")
        c = APIClient()
        c.force_authenticate(user=outsider)
        r = c.get(_url(project), {"task_id": str(long_task.pk), "duration_delta": 1})
        assert r.status_code == 403

    def test_missing_project_returns_404(self, member_client: APIClient) -> None:
        r = member_client.get(
            "/api/v1/projects/00000000-0000-0000-0000-000000000000/monte-carlo/whatif/",
            {"task_id": "00000000-0000-0000-0000-000000000001", "duration_delta": 1},
        )
        assert r.status_code == 404

    def test_unknown_task_id_returns_400(
        self, member_client: APIClient, project: Project, long_task: Task
    ) -> None:
        r = member_client.get(
            _url(project),
            {"task_id": "00000000-0000-0000-0000-000000000009", "duration_delta": 1},
        )
        assert r.status_code == 400
        assert "committed task" in r.data["detail"]

    def test_task_from_another_project_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        calendar: Calendar,
    ) -> None:
        """A task id that belongs to a different project is rejected — single-project
        scope (ADR-0090), and no cross-project leakage."""
        other = Project.objects.create(name="Other", start_date=date(2026, 1, 5), calendar=calendar)
        other_task = Task.objects.create(project=other, name="Other T", duration=4)
        r = member_client.get(_url(project), {"task_id": str(other_task.pk), "duration_delta": 1})
        assert r.status_code == 400

    def test_both_delta_and_new_duration_returns_400(
        self, member_client: APIClient, project: Project, long_task: Task
    ) -> None:
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 2, "new_duration": 5},
        )
        assert r.status_code == 400

    def test_neither_delta_nor_new_duration_returns_400(
        self, member_client: APIClient, project: Project, long_task: Task
    ) -> None:
        r = member_client.get(_url(project), {"task_id": str(long_task.pk)})
        assert r.status_code == 400

    @pytest.mark.parametrize("delta", [10**9, 10**12, 10**400])
    def test_absurd_duration_delta_returns_400_not_500(
        self, member_client: APIClient, project: Project, long_task: Task, delta: int
    ) -> None:
        """``duration_delta`` is an unbounded signed integer on the wire, so the
        perturbation is the first thing a hostile value reaches.

        Each magnitude overflows at a different layer — ``timedelta``'s day cap, the
        C int behind it, and float conversion of the story-point shift — and all three
        must surface as the documented 400, not an unhandled 500. This is why the
        perturbation runs inside the view's ``OverflowError`` guard rather than ahead
        of it.
        """
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": delta, "n_simulations": 10},
        )
        assert r.status_code == 400, r.data

    def test_milestone_target_returns_400(self, member_client: APIClient, project: Project) -> None:
        milestone = Task.objects.create(project=project, name="Gate", duration=0, is_milestone=True)
        r = member_client.get(_url(project), {"task_id": str(milestone.pk), "duration_delta": 3})
        assert r.status_code == 400
        assert "milestone" in r.data["detail"].lower()

    @pytest.mark.parametrize(
        "done",
        [{"percent_complete": 100}, {"actual_finish": date(2026, 1, 9)}],
        ids=["percent_complete_100", "actual_finish"],
    )
    def test_completed_target_returns_400(
        self, member_client: APIClient, project: Project, done: dict[str, object]
    ) -> None:
        """A done task's dates are actuals: the what-if would report "no impact" for a
        change it cannot apply (#4515), so it is refused like a milestone."""
        task = Task.objects.create(project=project, name="Done", duration=5, **done)
        r = member_client.get(_url(project), {"task_id": str(task.pk), "duration_delta": 3})
        assert r.status_code == 400
        assert "complete" in r.data["detail"].lower()

    def test_completed_target_400_wins_over_admission_and_busy_gates(
        self,
        member_client: APIClient,
        project: Project,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Like the milestone/summary refusals, the completed-task 400 fires before
        run admission and the simulation slot, so a done task never reads as 402/503."""
        from trueppm_api.apps.scheduling import views

        def _refuse(*_a: object, **_k: object) -> object:
            raise AssertionError("admission must not be reached")

        monkeypatch.setattr(views, "admit_runs", _refuse)
        monkeypatch.setattr(views, "simulation_slot", _refuse)
        task = Task.objects.create(project=project, name="Done", duration=5, percent_complete=100)
        r = member_client.get(_url(project), {"task_id": str(task.pk), "duration_delta": 3})
        assert r.status_code == 400
        assert "complete" in r.data["detail"].lower()

    def test_cap_exceeded_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        settings: object,
    ) -> None:
        settings.MC_SIMULATION_CAP = 100  # type: ignore[attr-defined]
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 101},
        )
        assert r.status_code == 400
        assert r.data["error"] == "simulation_cap_exceeded"
        assert r.data["max_runs"] == 100
        assert "max_tasks" in r.data
        assert "tier" not in r.data

    def test_raising_the_cap_admits_the_same_whatif(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        settings: object,
    ) -> None:
        """#4652: raising the operator cap lets the refused what-if through."""
        params = {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 150}
        settings.MC_SIMULATION_CAP = 100  # type: ignore[attr-defined]
        assert member_client.get(_url(project), params).status_code == 400
        settings.MC_SIMULATION_CAP = 200  # type: ignore[attr-defined]
        assert member_client.get(_url(project), params).status_code == 200

    def test_cap_envelope_carries_both_vocabularies(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        settings: object,
    ) -> None:
        """The what-if refusal answers to `error`/`message` and `code`/`detail` alike."""
        settings.MC_SIMULATION_CAP = 100  # type: ignore[attr-defined]
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 101},
        )
        assert r.status_code == 400
        assert r.data["code"] == r.data["error"] == "simulation_cap_exceeded"
        assert r.data["detail"] == r.data["message"]
        assert r.data["detail"]
        assert r.data["max_runs"] == 100
        assert "max_tasks" in r.data
        assert "tier" not in r.data

    def test_cell_cap_400_envelope_carries_both_vocabularies(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
        settings: object,
    ) -> None:
        settings.MC_CELL_CAP = 10  # type: ignore[attr-defined]
        r = member_client.get(
            _url(project),
            {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 100},
        )
        assert r.status_code == 400, r.data
        assert r.data["code"] == r.data["error"] == "simulation_cell_cap_exceeded"
        assert r.data["detail"] == r.data["message"]
        assert r.data["detail"]


# ---------------------------------------------------------------------------
# Throttle
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestWhatIfThrottle:
    def test_exceeding_rate_returns_429(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """The what-if scope bounds a single member's call rate (it runs 2x CPM + 2x
        MC per call). Patch the rate on the class — DRF binds THROTTLE_RATES at import,
        so a settings override never reaches the already-bound throttle."""
        monkeypatch.setattr(
            ScopedRateThrottle,
            "THROTTLE_RATES",
            {**ScopedRateThrottle.THROTTLE_RATES, "monte_carlo_whatif": "2/min"},
        )
        cache.clear()
        statuses = [
            member_client.get(
                _url(project),
                {"task_id": str(long_task.pk), "duration_delta": 1, "n_simulations": 10},
            ).status_code
            for _ in range(3)
        ]
        assert statuses == [200, 200, 429]


# ---------------------------------------------------------------------------
# No transaction or connection held across the simulations (#5067)
# ---------------------------------------------------------------------------


class TestWhatIfHoldsNoConnection:
    def test_view_is_opted_out_of_atomic_requests(self) -> None:
        """The resolved view callback carries Django's non-atomic marker.

        ``make_view_atomic`` reads ``_non_atomic_requests`` off the URL callback, so a
        decorator that lands on ``dispatch`` but is not copied onto the ``as_view()``
        function would leave the view atomic while reading as opted out.
        """
        from django.urls import resolve

        match = resolve("/api/v1/projects/00000000-0000-0000-0000-000000000000/monte-carlo/whatif/")
        assert "default" in getattr(match.func, "_non_atomic_requests", set())

    @pytest.mark.django_db(transaction=True)
    def test_simulations_run_with_no_transaction_and_no_connection(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
    ) -> None:
        """Both engine calls run outside any transaction with the connection closed.

        Transactional test: the request is not wrapped in a per-test atomic block, so
        what the engine observes is what production observes. The response still
        reads correctly afterwards, which proves nothing after the release needed the
        database the view had handed back.
        """
        from unittest import mock

        from django.db import connection
        from trueppm_scheduler import engine

        observed: list[tuple[bool, bool]] = []
        real = engine.monte_carlo

        def _spy(*args: object, **kwargs: object) -> object:
            observed.append((connection.in_atomic_block, connection.connection is None))
            return real(*args, **kwargs)

        with mock.patch.object(engine, "monte_carlo", _spy):
            r = member_client.get(
                _url(project),
                {"task_id": str(short_task.pk), "duration_delta": 2, "n_simulations": 50},
            )
        assert r.status_code == 200, r.data
        assert observed == [(False, True), (False, True)]
        # Still a pure read: nothing was persisted.
        assert not MonteCarloRun.objects.filter(project=project).exists()


@pytest.mark.django_db
class TestSizePrecheck:
    """An over-cap project is refused from two COUNTs, before rows load or CPM runs (#5450)."""

    def test_over_cap_project_is_refused_without_scheduling(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        short_task: Task,
        settings: object,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import trueppm_scheduler
        import trueppm_scheduler.engine

        settings.MC_TASK_CAP = 1  # type: ignore[attr-defined]
        calls: list[object] = []

        def spy(*args: object, **kwargs: object) -> object:
            calls.append(args)
            raise AssertionError("schedule() must not run for an over-cap project")

        monkeypatch.setattr(trueppm_scheduler, "schedule", spy)
        monkeypatch.setattr(trueppm_scheduler.engine, "schedule", spy)

        resp = member_client.get(_url(project), {"task_id": str(long_task.pk), "duration_delta": 1})

        assert resp.status_code == 400
        assert "more than 1 committed tasks" in str(resp.json())
        assert calls == []


@pytest.mark.django_db
class TestOneBudget:
    """The CPM passes spend the same time budget as the simulations (#5450)."""

    def test_the_deadline_is_set_before_either_cpm_pass(
        self,
        member_client: APIClient,
        project: Project,
        long_task: Task,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Set after them, two slow passes would run unbounded and leave a full budget."""
        import trueppm_scheduler
        import trueppm_scheduler.engine

        from trueppm_api.apps.scheduling import views

        order: list[str] = []

        def spied(name: str, real: Any) -> Any:
            def call(*args: Any, **kwargs: Any) -> Any:
                order.append(name)
                return real(*args, **kwargs)

            return call

        monkeypatch.setattr(
            views, "mc_deadline_kwargs", spied("deadline", views.mc_deadline_kwargs)
        )
        for module in (trueppm_scheduler, trueppm_scheduler.engine):
            monkeypatch.setattr(module, "schedule", spied("schedule", module.schedule))
            monkeypatch.setattr(module, "monte_carlo", spied("monte_carlo", module.monte_carlo))

        resp = member_client.get(_url(project), {"task_id": str(long_task.pk), "duration_delta": 1})

        assert resp.status_code == 200, resp.content
        assert order == ["deadline", "schedule", "schedule", "monte_carlo", "monte_carlo"]
