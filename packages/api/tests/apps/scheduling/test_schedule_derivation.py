"""Tests for GET /api/v1/projects/<pk>/schedule/derivation/ (ADR-0218, #1058)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.scheduling.serializers import (
    ScheduleCpmDerivationSerializer,
    ScheduleMonteCarloDerivationSerializer,
)

User = get_user_model()


@pytest.fixture(autouse=True)
def clear_cache() -> None:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="deriv_user", password="pw")


@pytest.fixture
def other_user(db: object) -> object:
    return User.objects.create_user(username="deriv_other", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    # Monday start so weekday arithmetic is predictable.
    return Project.objects.create(
        name="Derivation Project", start_date=date(2026, 3, 2), calendar=calendar
    )


@pytest.fixture
def chain(project: Project) -> dict[str, Task]:
    """A→B finish-to-start chain so B's start is driven by A."""
    a = Task.objects.create(project=project, name="Design", duration=3)
    b = Task.objects.create(project=project, name="Build", duration=2)
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS", lag=0)
    return {"A": a, "B": b}


@pytest.fixture
def member_client(user: object, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def url(pk: object) -> str:
    return f"/api/v1/projects/{pk}/schedule/derivation/"


@pytest.mark.django_db
class TestScheduleDerivationAuth:
    def test_unauthenticated_returns_401(self, project: Project) -> None:
        res = APIClient().get(url(project.pk), {"task_id": "x", "quantity": "early_start"})
        assert res.status_code == 401

    def test_non_member_returns_403(self, other_user: object, project: Project) -> None:
        c = APIClient()
        c.force_authenticate(user=other_user)
        res = c.get(url(project.pk), {"task_id": "x", "quantity": "early_start"})
        assert res.status_code == 403

    def test_unknown_project_returns_404(self, member_client: APIClient) -> None:
        res = member_client.get(
            url("00000000-0000-0000-0000-000000000000"),
            {"task_id": "x", "quantity": "early_start"},
        )
        assert res.status_code == 404


@pytest.mark.django_db
class TestScheduleDerivationCpm:
    def test_early_start_names_driving_predecessor(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": str(chain["B"].id), "quantity": "early_start"},
        )
        assert res.status_code == 200
        data = res.json()
        assert data["quantity"] == "early_start"
        assert data["pass"] == "forward"
        assert data["binding"] is not None
        assert data["binding"]["kind"] == "predecessor_fs"
        assert data["binding"]["source_task_id"] == str(chain["A"].id)
        assert data["binding"]["source_task_name"] == "Design"
        for key in ("A", "B"):
            chain[key].refresh_from_db()
        assert data["binding"]["source_qualified_id"] == format_qualified_task_ref(chain["A"])
        assert data["qualified_id"] == format_qualified_task_ref(chain["B"])
        assert "-T-" in data["qualified_id"] or data["qualified_id"].startswith("T-")
        assert data["binding"]["dep_type"] == "FS"
        # Every candidate the engine weighed is present, binding flagged.
        assert any(c["is_binding"] for c in data["contributions"])

    def test_early_start_names_actual_start_floor(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        """ADR-0132 §2 / #2621: when an in-progress task's actual_start is later
        than its predecessor-driven release, the derivation must name
        actual_start as binding — not silently keep citing the predecessor link
        the engine no longer used to compute early_start."""
        b = chain["B"]
        # An explicit status_date at project start keeps the data-date floor from
        # being the (wall-clock-dependent) "today" default this endpoint applies
        # to a null status_date — the case under test is the actual_start floor,
        # not the data-date one.
        project.status_date = project.start_date
        project.save()
        # A (Design, 3d from Mon 2-Mar) finishes Wed 4-Mar; the FS link would
        # release B Thu 5-Mar. B actually started the following Monday.
        b.status = "IN_PROGRESS"
        b.percent_complete = 50.0
        b.actual_start = date(2026, 3, 9)
        b.save()

        res = member_client.get(
            url(project.pk),
            {"task_id": str(b.id), "quantity": "early_start"},
        )
        assert res.status_code == 200
        data = res.json()
        assert data["value"] == date(2026, 3, 9).isoformat()
        assert data["binding"] is not None
        assert data["binding"]["kind"] == "actual_start"
        # The predecessor link is still reported as a candidate, just not binding.
        pred_terms = [c for c in data["contributions"] if c["kind"] == "predecessor_fs"]
        assert len(pred_terms) == 1
        assert pred_terms[0]["is_binding"] is False

    def test_root_task_bound_by_anchor(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        # The API sets the data date to today when the project has no status date
        # (ADR-0132), so a root task is floored by the data date (or project start
        # when the project starts in the future) — an anchor, not a predecessor.
        res = member_client.get(
            url(project.pk),
            {"task_id": str(chain["A"].id), "quantity": "early_start"},
        )
        assert res.status_code == 200
        data = res.json()
        assert data["binding"]["kind"] in {"project_start", "data_date"}
        assert data["binding"]["source_task_id"] is None
        assert data["value"]  # a non-empty ISO date string

    def test_total_float_returns_working_days(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": str(chain["A"].id), "quantity": "total_float"},
        )
        assert res.status_code == 200
        data = res.json()
        assert data["pass"] == "float"
        assert isinstance(data["value"], int)

    def test_missing_quantity_returns_400(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(url(project.pk), {"task_id": str(chain["A"].id)})
        assert res.status_code == 400

    def test_unknown_quantity_returns_400(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": str(chain["A"].id), "quantity": "bogus"},
        )
        assert res.status_code == 400

    def test_missing_task_id_returns_400(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(url(project.pk), {"quantity": "early_start"})
        assert res.status_code == 400

    def test_unknown_task_returns_404(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": "00000000-0000-0000-0000-000000000000", "quantity": "early_start"},
        )
        assert res.status_code == 404

    def test_no_committed_tasks_returns_404(
        self, member_client: APIClient, project: Project
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": "00000000-0000-0000-0000-000000000000", "quantity": "early_start"},
        )
        assert res.status_code == 404


@pytest.mark.django_db
class TestScheduleDerivationMonteCarlo:
    def mc_url(self, pk: object) -> str:
        return f"/api/v1/projects/{pk}/monte-carlo/"

    def test_percentile_without_run_returns_404(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(url(project.pk), {"quantity": "p80"})
        assert res.status_code == 404

    def test_percentile_after_run_returns_derivation(
        self, member_client: APIClient, project: Project
    ) -> None:
        # A PERT task gives Monte Carlo a real band to derive against.
        Task.objects.create(
            project=project,
            name="Estimate",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
        )
        run = member_client.post(self.mc_url(project.pk), {"n_simulations": 100}, format="json")
        assert run.status_code == 200

        res = member_client.get(url(project.pk), {"quantity": "p80"})
        assert res.status_code == 200
        data = res.json()
        assert data["quantity"] == "p80"
        assert data["pass"] == "monte_carlo"
        assert "cpm_finish" in data
        assert "delta_vs_cpm_days" in data
        assert "drivers" in data


@pytest.mark.django_db
class TestScheduleDerivationResponseSchema:
    """The declared `responses=` schema (#4032) must match what the view actually
    returns, not the prose-only `OpenApiResponse` it replaces. Each test asserts the
    live payload's keys equal the declared serializer's field set exactly — for the
    top-level shape and for the nested `contributions[]`/`binding` item shape — so a
    future field added to one side without the other fails a test, not just a
    manual read of `docs/api/openapi.json`.
    """

    def test_cpm_response_matches_declared_schema(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(
            url(project.pk),
            {"task_id": str(chain["B"].id), "quantity": "early_start"},
        )
        assert res.status_code == 200
        data = res.json()

        declared = set(ScheduleCpmDerivationSerializer().fields)
        assert set(data.keys()) == declared

        contribution_fields = set(
            ScheduleCpmDerivationSerializer().fields["contributions"].child.fields
        )
        assert data["contributions"], "expected at least one candidate contribution"
        for contribution in data["contributions"]:
            assert set(contribution.keys()) == contribution_fields
        assert data["binding"] is not None
        assert set(data["binding"].keys()) == contribution_fields

    def test_percentile_response_matches_declared_schema(
        self, member_client: APIClient, project: Project
    ) -> None:
        # A PERT task gives Monte Carlo a real band to derive against.
        Task.objects.create(
            project=project,
            name="Estimate",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
        )
        mc_url = f"/api/v1/projects/{project.pk}/monte-carlo/"
        run = member_client.post(mc_url, {"n_simulations": 100}, format="json")
        assert run.status_code == 200

        res = member_client.get(url(project.pk), {"quantity": "p80"})
        assert res.status_code == 200
        data = res.json()

        declared = set(ScheduleMonteCarloDerivationSerializer().fields)
        assert set(data.keys()) == declared
        assert data["n_simulations"] == data["runs"]  # #4663


class TestMonteCarloSimulationCountSchema:
    def test_post_body_is_a_named_component_and_old_names_are_deprecated(self) -> None:
        """#4663: POST /monte-carlo/ publishes n_simulations; `runs` is a deprecated alias."""
        from drf_spectacular.generators import SchemaGenerator

        schema = SchemaGenerator().get_schema(request=None, public=True)
        comps = schema["components"]["schemas"]
        body = schema["paths"]["/api/v1/projects/{id}/monte-carlo/"]["post"]["requestBody"]
        ref = body["content"]["application/json"]["schema"]["$ref"]
        assert "n_simulations" in comps[ref.rsplit("/", 1)[1]]["properties"]
        for name in (
            "MonteCarloForecast",
            "MonteCarloWhatIfResponse",
            "ScheduleMonteCarloDerivation",
        ):
            props = comps[name]["properties"]
            assert "n_simulations" in props and props["runs"]["deprecated"] is True
        snap = comps["ProjectForecastSnapshot"]["properties"]
        assert "n_simulations" in snap and snap["mc_iterations"]["deprecated"] is True


class TestScheduleDerivationTaskIdContract:
    def test_percentile_without_task_id_is_200(
        self, member_client: APIClient, project: Project
    ) -> None:
        """#4660: p50/p80/p95 are project-level, so no task_id is needed."""
        Task.objects.create(
            project=project,
            name="Estimate",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
        )
        run = member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/", {"n_simulations": 100}, format="json"
        )
        assert run.status_code == 200
        assert member_client.get(url(project.pk), {"quantity": "p80"}).status_code == 200

    def test_cpm_quantity_without_task_id_is_400(
        self, member_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = member_client.get(url(project.pk), {"quantity": "early_finish"})
        assert res.status_code == 400

    def test_cached_derivation_echoes_n_simulations(
        self, member_client: APIClient, project: Project
    ) -> None:
        """#4663: the derivation's cached branch carries the canonical count."""
        Task.objects.create(
            project=project,
            name="Estimate",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
        )
        member_client.post(
            f"/api/v1/projects/{project.pk}/monte-carlo/", {"n_simulations": 100}, format="json"
        )
        data = member_client.get(url(project.pk), {"quantity": "p80"}).json()
        assert data["n_simulations"] == data["runs"] == 100

    def test_task_id_is_declared_optional(self) -> None:
        """#4660: the server ignores task_id for p50/p80/p95, so it is not `required`."""
        from drf_spectacular.generators import SchemaGenerator

        schema = SchemaGenerator().get_schema(request=None, public=True)
        op = schema["paths"]["/api/v1/projects/{id}/schedule/derivation/"]["get"]
        params = {p["name"]: p for p in op["parameters"]}
        assert not params["task_id"].get("required", False)
        assert params["quantity"]["required"] is True


@pytest.mark.django_db
class TestScheduleDerivationThrottle:
    """A CPM quantity runs a full schedule() pass per call (#2839) — it is throttled.

    Rates are patched on the shared ``THROTTLE_RATES`` dict: DRF binds it at import,
    so a settings override never reaches the already-bound throttle classes.
    """

    def test_session_caller_is_throttled_by_cpm_on_read(
        self,
        member_client: APIClient,
        project: Project,
        chain: dict[str, Task],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from rest_framework.throttling import ScopedRateThrottle

        monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "cpm_on_read", "2/min")
        params = {"task_id": str(chain["B"].pk), "quantity": "early_start"}
        statuses = [member_client.get(url(project.pk), params).status_code for _ in range(3)]
        assert statuses == [200, 200, 429]

    def test_mcp_token_is_throttled_by_compute_bucket(
        self,
        user: object,
        project: Project,
        chain: dict[str, Task],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import secrets

        from rest_framework.throttling import ScopedRateThrottle

        from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
        from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken

        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
        raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
        ApiToken.objects.create(
            owner=user,
            name="mcp",
            scopes=[SCOPE_MCP_READ],
            token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
            token_hash=sha256_hex(raw),
            created_by=user,
        )
        # Only the compute bucket is tight: the human scope stays generous, so the
        # 429 can only come from mcp_compute_heavy stacking McpTokenComputeThrottle.
        monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "mcp_read_compute", "1/min")
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        params = {"task_id": str(chain["B"].pk), "quantity": "early_start"}
        statuses = [client.get(url(project.pk), params).status_code for _ in range(2)]
        assert statuses == [200, 429]
