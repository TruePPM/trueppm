"""Tests for POST /api/v1/projects/<pk>/monte-carlo/."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient
from rest_framework.throttling import ScopedRateThrottle

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Sprint, SprintState, Task

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="mc_user", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="MC Project", start_date=date(2026, 1, 5), calendar=calendar)


@pytest.fixture
def pert_task(project: Project) -> Task:
    """A task with three-point PERT estimates."""
    return Task.objects.create(
        project=project,
        name="T1",
        duration=5,
        optimistic_duration=3,
        most_likely_duration=5,
        pessimistic_duration=10,
    )


@pytest.fixture
def member_client(user: object, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def viewer_client(db: object, project: Project) -> APIClient:
    viewer = User.objects.create_user(username="mc_viewer", password="pw")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestMonteCarloEndpoint:
    def test_returns_200_with_percentiles(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 100},
            format="json",
        )
        assert r.status_code == 200
        assert "p50" in r.data
        assert "p80" in r.data
        assert "p95" in r.data
        assert r.data["runs"] == 100
        # #4663: canonical name alongside the deprecated `runs` alias.
        assert r.data["n_simulations"] == 100

    def test_response_includes_sensitivity_tornado(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """The run response carries the per-task duration-sensitivity tornado
        (ADR-0140). With a single PERT task driving the finish, that task ranks
        at index ~1.0."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 500},
            format="json",
        )
        assert r.status_code == 200
        sensitivity = r.data["sensitivity"]
        assert isinstance(sensitivity, list)
        assert sensitivity, "the one PERT task should drive the finish"
        top = sensitivity[0]
        assert top["task_id"] == str(pert_task.pk)
        assert 0.0 <= top["index"] <= 1.0
        assert top["index"] > 0.9  # the only variable task → near-perfect correlation
        # #4134: it drives every run, so all three added measures read 1.
        assert top["criticality_index"] == 1.0
        assert top["ssi"] == pytest.approx(1.0, abs=0.01)
        assert top["cruciality"] == pytest.approx(top["index"], abs=1e-4)
        assert {c["task_id"]: c["criticality_index"] for c in r.data["criticality"]} == {
            str(pert_task.pk): 1.0
        }
        # The engine's map of the whole plan is not sent.
        assert "criticality_index" not in r.data

    def test_viewer_can_run_simulation(
        self,
        viewer_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """Read access (Viewer) is sufficient; no write permission needed."""
        r = viewer_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 50},
            format="json",
        )
        assert r.status_code == 200

    def test_unauthenticated_returns_401(self, project: Project, pert_task: Task) -> None:
        c = APIClient()
        r = c.post(f"/api/v1/projects/{project.pk}/monte-carlo/", format="json")
        assert r.status_code == 401

    def test_non_member_returns_403(
        self,
        db: object,
        project: Project,
        pert_task: Task,
    ) -> None:
        outsider = User.objects.create_user(username="outsider_mc", password="pw")
        c = APIClient()
        c.force_authenticate(user=outsider)
        r = c.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 50},
            format="json",
        )
        assert r.status_code == 403

    def test_missing_project_returns_404(self, member_client: APIClient) -> None:
        r = member_client.post(
            "/api/v1/projects/00000000-0000-0000-0000-000000000000/monte-carlo/",
            format="json",
        )
        assert r.status_code == 404

    def test_cap_exceeded_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        settings: object,
    ) -> None:
        """Requesting more sims than the cap returns 400 with structured body."""
        settings.MC_SIMULATION_CAP = 100  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 101},
            format="json",
        )
        assert r.status_code == 400
        assert r.data["error"] == "simulation_cap_exceeded"
        assert r.data["code"] == "simulation_cap_exceeded"
        assert "tier" not in r.data
        assert r.data["max_runs"] == 100
        assert r.data["max_tasks"] == settings.MC_TASK_CAP  # type: ignore[attr-defined]
        assert r.data["detail"] == r.data["message"]

    def test_raising_the_cap_admits_a_request_the_default_refuses(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        settings: object,
    ) -> None:
        """#4652: the cap is operator-set, so raising it changes what the endpoint admits.

        The default (1,000) refuses 1,001 runs; the same request with the setting raised
        (what ``TRUEPPM_MC_SIMULATION_CAP`` does at import) is accepted.
        """
        url = f"/api/v1/projects/{project.pk}/monte-carlo/"
        settings.MC_SIMULATION_CAP = 1_000  # type: ignore[attr-defined]
        refused = member_client.post(url, {"n_simulations": 1_001}, format="json")
        assert refused.status_code == 400
        assert refused.data["code"] == "simulation_cap_exceeded"
        assert refused.data["max_runs"] == 1_000

        settings.MC_SIMULATION_CAP = 2_000  # type: ignore[attr-defined]
        accepted = member_client.post(url, {"n_simulations": 1_001}, format="json")
        assert accepted.status_code in (200, 202)

    def test_engine_sample_cell_cap_returns_400_not_an_upsell(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """The engine's sampled-duration cell cap is a hard ceiling, not a tier limit.

        No tier raises it, so a 402 ``tier: "team"`` body would sell a remedy that
        does not exist. The engine's real message reaches the client as a 400 detail.
        """
        from unittest import mock

        with mock.patch("trueppm_scheduler.engine.montecarlo.run._MAX_SAMPLE_CELLS", 5):
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/monte-carlo/",
                {"n_simulations": 10},
                format="json",
            )
        assert r.status_code == 400
        assert "tier" not in r.data
        assert r.data["detail"].startswith("Monte Carlo sampled durations would exceed 5 cells")

    def test_task_cap_exceeded_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        settings: object,
    ) -> None:
        """Projects exceeding the task cap return 400."""
        # Create 3 tasks, set cap to 2.
        for i in range(3):
            Task.objects.create(project=project, name=f"T{i}", duration=1)
        settings.MC_TASK_CAP = 2  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 10},
            format="json",
        )
        assert r.status_code == 400
        assert r.data["error"] == "simulation_cap_exceeded"
        assert r.data["code"] == "simulation_cap_exceeded"
        assert "tier" not in r.data
        assert r.data["max_tasks"] == 2
        assert r.data["max_runs"] == settings.MC_SIMULATION_CAP  # type: ignore[attr-defined]
        assert r.data["detail"] == r.data["message"]

    def test_raising_the_task_cap_admits_the_same_project(
        self,
        member_client: APIClient,
        project: Project,
        settings: object,
    ) -> None:
        """#4652: the task cap is operator-set; raising it admits the refused project."""
        for i in range(3):
            Task.objects.create(project=project, name=f"T{i}", duration=1)
        url = f"/api/v1/projects/{project.pk}/monte-carlo/"
        settings.MC_TASK_CAP = 2  # type: ignore[attr-defined]
        assert member_client.post(url, {"n_simulations": 10}, format="json").status_code == 400
        settings.MC_TASK_CAP = 10  # type: ignore[attr-defined]
        assert member_client.post(url, {"n_simulations": 10}, format="json").status_code == 200

    @pytest.mark.parametrize(
        "message",
        [
            "Monte Carlo team capacity runs past the representable date range; reduce.",
            "Monte Carlo working-day indices would exceed 5 cells: 1 distinct calendars.",
        ],
    )
    def test_non_operator_engine_caps_are_plain_400s(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        message: str,
    ) -> None:
        """Only run/task refusals advertise max_runs/max_tasks; other engine caps do not."""
        from unittest import mock

        from trueppm_scheduler.engine import SimulationCapExceeded

        with mock.patch(
            "trueppm_scheduler.engine.monte_carlo", side_effect=SimulationCapExceeded(message)
        ):
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/monte-carlo/",
                {"n_simulations": 10},
                format="json",
            )
        assert r.status_code == 400
        assert r.data == {"detail": message}

    def test_task_cap_is_checked_before_rows_are_materialized(
        self,
        member_client: APIClient,
        project: Project,
        settings: object,
    ) -> None:
        """Over-cap task/edge counts are refused from COUNTs, before build_sched_tasks (#1563)."""
        from unittest import mock

        from trueppm_api.apps.projects.models import Dependency

        a, b, c = (Task.objects.create(project=project, name=f"T{i}", duration=1) for i in range(3))
        settings.MC_TASK_CAP = 2  # type: ignore[attr-defined]
        with mock.patch("trueppm_api.apps.scheduling.project_network.build_sched_tasks") as built:
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/monte-carlo/", {"n_simulations": 10}, format="json"
            )
        assert r.status_code == 400
        assert r.data["error"] == "simulation_cap_exceeded"
        built.assert_not_called()

        settings.MC_TASK_CAP = 5_000  # type: ignore[attr-defined]
        Dependency.objects.create(predecessor=a, successor=b)
        Dependency.objects.create(predecessor=b, successor=c)
        with (
            mock.patch("trueppm_scheduler.MAX_DEPENDENCIES", 1),
            mock.patch("trueppm_api.apps.scheduling.project_network.build_sched_tasks") as built,
        ):
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/monte-carlo/", {"n_simulations": 10}, format="json"
            )
        assert r.status_code == 400
        built.assert_not_called()

    def test_lag_delta_table_over_request_cap_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        settings: object,
    ) -> None:
        """Many distinct lags x span exceeds MC_LAG_DELTA_CELL_CAP -> clean 400 (#4129).

        The table is bounded by distinct-lag keys x working-day span, which no other
        request cap bounds, so an under-cap project can still demand it.
        """
        from trueppm_api.apps.projects.models import Dependency

        tasks = [Task.objects.create(project=project, name=f"T{i}", duration=5) for i in range(6)]
        for i in range(1, len(tasks)):
            Dependency.objects.create(predecessor=tasks[i - 1], successor=tasks[i], lag=i)
        settings.MC_LAG_DELTA_CELL_CAP = 10  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 10},
            format="json",
        )
        assert r.status_code == 400
        assert "lag-delta table would exceed 10 cells" in r.data["detail"]

    def test_lag_delta_cap_default_is_bounded(self, settings: object) -> None:
        """The shipped request cap sits far below the library's 50M-cell default."""
        from trueppm_scheduler.engine import MAX_LAG_DELTA_CELLS

        cap = settings.MC_LAG_DELTA_CELL_CAP  # type: ignore[attr-defined]
        assert cap is not None
        assert cap <= MAX_LAG_DELTA_CELLS // 10

    def test_defaults_to_cap_when_n_simulations_omitted(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        settings: object,
    ) -> None:
        """Omitting n_simulations defaults to MC_SIMULATION_CAP."""
        settings.MC_SIMULATION_CAP = 50  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            format="json",
        )
        assert r.status_code == 200
        assert r.data["runs"] == 50

    def test_null_body_defaults_to_cap(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        settings: object,
    ) -> None:
        """A JSON `null` body parses to request.data == None; it must fall back
        to the default n_simulations rather than 500 on None.get(...) (#2310)."""
        settings.MC_SIMULATION_CAP = 50  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            data="null",
            content_type="application/json",
        )
        assert r.status_code == 200
        assert r.data["runs"] == 50

    def test_no_tasks_returns_400(
        self,
        member_client: APIClient,
        project: Project,
    ) -> None:
        """Empty project (no tasks) returns 400."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 10},
            format="json",
        )
        assert r.status_code == 400

    def test_unlimited_cap_when_none(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        settings: object,
    ) -> None:
        """MC_SIMULATION_CAP=None allows any n_simulations (Enterprise)."""
        settings.MC_SIMULATION_CAP = None  # type: ignore[attr-defined]
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 2_000},
            format="json",
        )
        assert r.status_code == 200
        assert r.data["runs"] == 2_000

    def test_non_integer_n_simulations_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """#255: non-integer n_simulations returns 400, not a 500 from int() raise."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": "not-a-number"},
            format="json",
        )
        assert r.status_code == 400
        assert "integer" in r.data["detail"].lower()

    def test_zero_n_simulations_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """#255: zero n_simulations is rejected as not positive."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 0},
            format="json",
        )
        assert r.status_code == 400

    def test_null_n_simulations_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """#255: an explicit JSON null for n_simulations returns 400 (TypeError)."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": None},
            format="json",
        )
        assert r.status_code == 400

    @pytest.mark.parametrize("value", [10.7, 1.1, True, False])
    def test_non_integer_type_n_simulations_returns_400(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        value: object,
    ) -> None:
        """#4208: a JSON float or bool must not silently coerce via int().

        int(10.7) == 10 and int(True) == 1 both succeed without raising, so the
        prior bare `int(raw_n)` cast accepted them instead of rejecting the
        contract violation — reject the type before the cast.
        """
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": value},
            format="json",
        )
        assert r.status_code == 400
        # Exact match, not a substring: int(False) == 0 also 400s, but via the
        # pre-existing "must be a positive integer" check further down — a
        # substring assertion can't tell that apart from the type-rejection
        # this test exists to prove, and False would pass either way (#4208).
        assert r.data["detail"] == "n_simulations must be an integer."

    def test_digit_string_n_simulations_still_accepted(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """#4208: the digit-string allowance (e.g. "100") is not a casualty of
        rejecting bool/float — string coercion still runs through int()."""
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": "100"},
            format="json",
        )
        assert r.status_code == 200
        assert r.data["runs"] == 100

    def test_simulation_honors_planned_start_floor(
        self,
        member_client: APIClient,
        project: Project,
    ) -> None:
        """#1185: MC must honor planned_start as a start-no-earlier-than floor,
        matching the deterministic CPM pass.

        The project starts 2026-01-05 but the only task is planned to start a
        month later (2026-02-02). With no dependency holding it, the simulated
        task must still not begin before its planned start — otherwise the
        forecast finishes before the deterministic CPM date, which is impossible.
        Before the fix, the MC input dropped planned_start and the task floated
        back to project.start_date, finishing in early January. The floor is now
        honored centrally by build_sched_tasks (shared with the CPM pass).
        """
        floor = date(2026, 2, 2)  # Monday, ~4 weeks after project start
        Task.objects.create(
            project=project,
            name="Floored",
            duration=5,
            planned_start=floor,
        )

        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 100},
            format="json",
        )
        assert r.status_code == 200

        # Deterministic network (no PERT/velocity) → every run is identical.
        assert r.data["p50"] == r.data["p80"] == r.data["p95"]
        # The finish cannot precede the planned-start floor.
        assert date.fromisoformat(r.data["p50"]) >= floor
        # cpm_finish is part of the response contract (#987): the key is always
        # present, carrying the deterministic CPM spine (max persisted early_finish)
        # or null when no CPM pass has been persisted for the project. Assert the key
        # exists unconditionally — dropping the field from the payload would otherwise
        # silently skip the spine check below under `if r.data.get(...)`.
        assert "cpm_finish" in r.data
        # When the spine is present, the risk-loaded forecast must not finish before
        # it. (This fixture has no persisted CPM dates, so cpm_finish is null here;
        # the guard keeps the invariant meaningful without fabricating a CPM pass.)
        if r.data["cpm_finish"] is not None:
            assert date.fromisoformat(r.data["p50"]) >= date.fromisoformat(r.data["cpm_finish"])

    def test_simulation_honors_actual_start_floor(
        self,
        member_client: APIClient,
        project: Project,
    ) -> None:
        """#2833: MC must honor actual_start as a start-no-earlier-than floor too.

        The sibling of the planned-start case above, and the same failure shape:
        the MC input carried ``actual_start`` all along, but the engine's Monte
        Carlo floor helper merged only the SNET pin and the data date, so work
        that actually began after the data date was simulated from the data date.
        Unlike the SNET pin this floor is invisible in the request — it comes from
        recorded progress — which is why it went unnoticed for as long as it did.
        """
        project.status_date = date(2026, 1, 30)  # Friday — the data date
        project.save(update_fields=["status_date"])
        began = date(2026, 2, 9)  # Monday, well after the data date
        Task.objects.create(
            project=project,
            name="Underway",
            duration=20,
            percent_complete=50,
            actual_start=began,
        )

        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 100},
            format="json",
        )
        assert r.status_code == 200

        # Deterministic network (no PERT/velocity) → every run is identical.
        assert r.data["p50"] == r.data["p80"] == r.data["p95"]
        # 50% of a 20-day task leaves 10 working days, laid forward from the day
        # work actually began — not from the data date ten days earlier.
        assert date.fromisoformat(r.data["p50"]) == date(2026, 2, 20)


@pytest.mark.django_db
class TestMonteCarloProgressAware:
    """The forecast accounts for what is open vs. closed (ADR-0132): completed
    work is pinned to its actuals instead of being re-simulated from scratch."""

    def test_completed_phase_is_pinned_to_actuals(
        self,
        member_client: APIClient,
        project: Project,
    ) -> None:
        from trueppm_api.apps.projects.models import Dependency, Task, TaskStatus

        # Anchor the project and pick an explicit data date so the assertion is
        # deterministic (not dependent on the wall clock).
        project.start_date = date(2026, 3, 2)  # Monday
        project.status_date = date(2026, 3, 23)  # Monday
        project.save(update_fields=["start_date", "status_date"])

        # A is a 5-day task that *actually* ran long, finishing 20-Mar (not the
        # 6-Mar its plan implies). B is a 3-day not-started successor.
        a = Task.objects.create(
            project=project,
            name="A",
            duration=5,
            status=TaskStatus.COMPLETE,
            actual_start=date(2026, 3, 2),
            actual_finish=date(2026, 3, 20),  # Friday
        )
        b = Task.objects.create(project=project, name="B", duration=3)
        Dependency.objects.create(predecessor=a, successor=b)

        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 100},
            format="json",
        )
        assert r.status_code == 200
        # B starts the working day after A's ACTUAL finish (Mon 23-Mar) and takes
        # 3 days → Wed 25-Mar. Were completion ignored (the old behavior), B would
        # be re-rolled from the planned schedule and finish far earlier.
        assert r.data["p50"] == r.data["p80"] == r.data["p95"] == "2026-03-25"


# ---------------------------------------------------------------------------
# build_sched_tasks — SUGGEST_APPROVE PERT withholding (#848 backfill)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBuildSchedTasksSuggestApprove:
    """The shared API→engine converter withholds pending three-point estimates
    in SUGGEST_APPROVE mode (the gate that feeds Monte Carlo). The scheduler's
    all-or-none rule means a single withheld value falls the task back to its
    deterministic duration."""

    def _pert_task(self, project: Project, status: str) -> Task:
        from trueppm_api.apps.projects.models import EstimateStatus

        return Task.objects.create(
            project=project,
            name="PERT",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
            estimate_status=getattr(EstimateStatus, status),
        )

    def test_withholds_pending_pert_in_suggest_approve(self, project: Project) -> None:
        from datetime import timedelta

        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = self._pert_task(project, "PENDING")
        [sched] = build_sched_tasks([task], suggest_approve=True)
        assert sched.optimistic_duration is None
        assert sched.most_likely_duration is None
        assert sched.pessimistic_duration is None
        # Falls back to the deterministic duration.
        assert sched.duration == timedelta(days=5)

    def test_keeps_accepted_pert_in_suggest_approve(self, project: Project) -> None:
        from datetime import timedelta

        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = self._pert_task(project, "ACCEPTED")
        [sched] = build_sched_tasks([task], suggest_approve=True)
        assert sched.optimistic_duration == timedelta(days=3)
        assert sched.most_likely_duration == timedelta(days=5)
        assert sched.pessimistic_duration == timedelta(days=10)

    def test_keeps_pending_pert_when_not_suggest_approve(self, project: Project) -> None:
        from datetime import timedelta

        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = self._pert_task(project, "PENDING")
        # OPEN / PM_ONLY modes never withhold (suggest_approve=False).
        [sched] = build_sched_tasks([task], suggest_approve=False)
        assert sched.most_likely_duration == timedelta(days=5)


# ---------------------------------------------------------------------------
# build_sched_tasks — sprint-window SNET floor (ADR-0168, #1284)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBuildSchedTasksSprintFloor:
    """The shared converter floors a sprint-assigned, schedulable task at its
    sprint's start_date when it has no explicit planned_start (ADR-0168), so agile
    work positions in its sprint window instead of the project origin. The floor is
    engine input only — it is never written back to Task.planned_start."""

    def _sprint(self, project: Project) -> Sprint:
        return Sprint.objects.create(
            project=project,
            name="S1",
            start_date=date(2026, 2, 2),
            finish_date=date(2026, 2, 13),
            state=SprintState.ACTIVE,
        )

    def test_sprint_start_floors_undated_task(self, project: Project) -> None:
        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = Task.objects.create(
            project=project, name="Story", duration=3, sprint=self._sprint(project)
        )
        [sched] = build_sched_tasks([task], suggest_approve=False)
        assert sched.planned_start == date(2026, 2, 2)

    def test_explicit_planned_start_wins_over_sprint(self, project: Project) -> None:
        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = Task.objects.create(
            project=project,
            name="Story",
            duration=3,
            sprint=self._sprint(project),
            planned_start=date(2026, 1, 19),
        )
        [sched] = build_sched_tasks([task], suggest_approve=False)
        # An explicit SNET (ADR-0014) always wins over the synthetic sprint floor.
        assert sched.planned_start == date(2026, 1, 19)

    def test_task_without_sprint_has_no_floor(self, project: Project) -> None:
        from trueppm_api.apps.scheduling.services import build_sched_tasks

        task = Task.objects.create(project=project, name="Loose", duration=3)
        [sched] = build_sched_tasks([task], suggest_approve=False)
        assert sched.planned_start is None

    def test_sprint_milestone_is_not_floored(self, project: Project) -> None:
        from trueppm_api.apps.scheduling.services import build_sched_tasks

        # A sprint milestone (review/demo gate) belongs at the sprint end, not its
        # start, and is bound explicitly (ADR-0106) — so it is excluded from the floor.
        ms = Task.objects.create(
            project=project, name="Demo", is_milestone=True, sprint=self._sprint(project)
        )
        [sched] = build_sched_tasks([ms], suggest_approve=False)
        assert sched.planned_start is None


# ---------------------------------------------------------------------------
# Monte Carlo endpoint — OverflowError defense-in-depth branch (#848 backfill)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_monte_carlo_overflow_error_returns_400(
    member_client: APIClient, project: Project, pert_task: Task
) -> None:
    """A date-range OverflowError out of the engine must surface as 400, not 500.

    OverflowError is not a ValueError, so it needs its own except arm. The
    engine's span guard makes this unreachable in practice, hence the patch.
    """
    from unittest.mock import patch

    with patch("trueppm_scheduler.engine.monte_carlo", side_effect=OverflowError("date overflow")):
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 50},
            format="json",
        )
    assert r.status_code == 400
    assert "representable date range" in r.data["detail"]


# ---------------------------------------------------------------------------
# Monte Carlo endpoint — scoped rate throttle (#1552, DoS defense)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestMonteCarloThrottle:
    """run_monte_carlo runs an expensive simulation inline in the request cycle
    (#1552); the ``monte_carlo`` scoped throttle bounds how fast a single member
    can loop it, preventing an authenticated resource-exhaustion DoS.

    The rate is patched on the throttle class rather than via ``override_settings``:
    DRF binds ``THROTTLE_RATES`` to a class attribute at import, so a settings
    override never reaches the already-bound throttle (mirrors #814/test_auth_cookie).
    The throttle history lives in the (LocMem) cache; clear it before and after so
    the count starts from zero and a later test isn't left pre-throttled.
    """

    def test_exceeding_rate_returns_429(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(
            ScopedRateThrottle,
            "THROTTLE_RATES",
            {**ScopedRateThrottle.THROTTLE_RATES, "monte_carlo": "2/min"},
        )
        cache.clear()
        try:
            url = f"/api/v1/projects/{project.pk}/monte-carlo/"
            # Two runs inside the window are processed (200); the third is rejected
            # by the throttle (429) before the simulation runs.
            statuses = [
                member_client.post(url, {"n_simulations": 10}, format="json").status_code
                for _ in range(3)
            ]
            assert statuses == [200, 200, 429]
        finally:
            cache.clear()

    def test_single_run_not_throttled(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
    ) -> None:
        """Regression: the default rate must not be so tight that one interactive
        run is rejected."""
        cache.clear()
        try:
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/monte-carlo/",
                {"n_simulations": 10},
                format="json",
            )
            assert r.status_code == 200
        finally:
            cache.clear()


class TestMonteCarloSeedIsInputDerived:
    """#4307: an unchanged project re-run returns identical percentiles."""

    def _run(self, client: APIClient, project: Project) -> dict[str, object]:
        r = client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/",
            {"n_simulations": 200},
            format="json",
        )
        assert r.status_code == 200
        return {k: r.data[k] for k in ("p50", "p80", "p95")}

    def test_identical_inputs_give_identical_percentiles(
        self, member_client: APIClient, project: Project, pert_task: Task
    ) -> None:
        Task.objects.create(
            project=project,
            name="T2",
            duration=8,
            optimistic_duration=2,
            most_likely_duration=8,
            pessimistic_duration=30,
        )
        first = self._run(member_client, project)
        for _ in range(3):
            assert self._run(member_client, project) == first

    def test_changing_one_duration_changes_the_seed(
        self,
        member_client: APIClient,
        project: Project,
        pert_task: Task,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import trueppm_scheduler.engine as engine

        seeds: list[int | None] = []
        real = engine.monte_carlo

        def spy(*args: object, **kwargs: object) -> object:
            seeds.append(kwargs.get("seed"))  # type: ignore[arg-type]
            return real(*args, **kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(engine, "monte_carlo", spy)
        self._run(member_client, project)
        self._run(member_client, project)
        Task.objects.filter(pk=pert_task.pk).update(pessimistic_duration=11)
        self._run(member_client, project)
        assert seeds[0] is not None
        assert seeds[0] == seeds[1]
        assert seeds[2] != seeds[0]
