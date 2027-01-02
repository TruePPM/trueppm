"""GET /projects/{pk}/tasks/{task}/classification/ and the project's two defaults (#3300)."""

from __future__ import annotations

import secrets
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import ApiToken, Calendar, Project, Task

pytestmark = pytest.mark.django_db


@pytest.fixture
def project() -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Hybrid", start_date=date(2026, 1, 1), calendar=calendar)


def _client(project: Project, username: str, role: int | None) -> APIClient:
    user = get_user_model().objects.create_user(
        username=username, password="pw", first_name="Priya", last_name="N."
    )
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def owner(project: Project) -> APIClient:
    return _client(project, "owner", Role.OWNER)


def _task(project: Project, wbs: str, mode: str = "waterfall", **kwargs: Any) -> Task:
    if mode == "milestone":
        kwargs.update(is_milestone=True, duration=0)
    else:
        kwargs.setdefault("duration", 5)
    return Task.objects.create(
        project=project, name=f"T{wbs}", wbs_path=wbs, delivery_mode=mode, **kwargs
    )


@pytest.fixture
def phase(project: Project) -> Task:
    """A Scrum phase holding 2 Scrum and 1 Waterfall task in a sub-phase, and a gate."""
    root = _task(project, "2", "scrum")
    _task(project, "2.1", "waterfall")
    _task(project, "2.1.1", "scrum", story_points=3)
    _task(project, "2.1.2", "scrum", story_points=5, status="COMPLETE")
    _task(project, "2.2", "waterfall", story_points=2)
    _task(project, "2.3", "milestone")
    _task(project, "20", "kanban")
    return root


def _get(client: APIClient, task: Task, **params: Any) -> Any:
    return client.get(f"/api/v1/projects/{task.project_id}/tasks/{task.pk}/classification/", params)


class TestState:
    def test_counts_a_stored_hybrid_under_its_own_name(self, owner: APIClient, phase: Task) -> None:
        inside = Task.objects.filter(
            project_id=phase.project_id, wbs_path__descendant=str(phase.wbs_path)
        ).exclude(pk=phase.pk)
        inside.filter(delivery_mode="scrum").update(governance_class="hybrid")
        counts = _get(owner, phase).json()["governance_counts"]
        assert counts == {"flow": 4, "gated": 0, "hybrid": 2}

    def test_counts_a_hybrid_root_phase_and_milestone(self, owner: APIClient, phase: Task) -> None:
        """Keeping the current label leaves every covered row Hybrid, so all of them count."""
        Task.objects.filter(project_id=phase.project_id, name__in=["T2", "T2.1", "T2.3"]).update(
            governance_class="hybrid"
        )
        counts = _get(owner, phase).json()["governance_counts"]
        assert counts == {"flow": 3, "gated": 0, "hybrid": 3}

    def test_counts_the_tasks_inside_a_phase(self, owner: APIClient, phase: Task) -> None:
        body = _get(owner, phase).json()
        # 2.1 is a phase and 20 is a sibling whose code only starts with "2".
        assert body["mode_counts"] == {"waterfall": 1, "scrum": 2, "kanban": 0}
        assert body["milestones_not_counted"] == 1
        assert body["rolls_up_as"] == "mixed"
        assert body["preview"] is None
        assert body["_provenance"]["computed_at"]

    @pytest.mark.parametrize(
        ("mode", "basis"),
        [
            ("waterfall", "entered_percent"),
            ("scrum", "burndown"),
            ("kanban", "throughput"),
            ("milestone", "gate"),
        ],
    )
    def test_a_task_rolls_up_by_its_own_mode(
        self, owner: APIClient, project: Project, mode: str, basis: str
    ) -> None:
        body = _get(owner, _task(project, "1", mode)).json()
        assert body["rolls_up_as"] == basis
        assert body["mode_counts"] == {"waterfall": 0, "scrum": 0, "kanban": 0}

    def test_a_phase_ignores_its_own_mode(self, owner: APIClient, project: Project) -> None:
        root = _task(project, "1", "scrum")
        _task(project, "1.1", "kanban")
        assert _get(owner, root).json()["rolls_up_as"] == "throughput"

    def test_last_change_names_the_actor_of_that_field(
        self, owner: APIClient, project: Project
    ) -> None:
        task = _task(project, "1")
        body = _get(owner, task).json()
        assert body["delivery_mode_changed_by"] is None
        assert body["delivery_mode_changed_at"] is None

        url = f"/api/v1/tasks/{task.pk}/"
        assert owner.patch(url, {"delivery_mode": "scrum"}, format="json").status_code == 200
        changed_at = _get(owner, task).json()["delivery_mode_changed_at"]
        assert owner.patch(url, {"name": "Renamed"}, format="json").status_code == 200

        body = _get(owner, task).json()
        assert body["delivery_mode_changed_by"] == "Priya N."
        assert body["delivery_mode_changed_at"] == changed_at
        assert body["governance_class_changed_by"] is None

    def test_query_count_does_not_grow_with_the_phase(
        self, owner: APIClient, project: Project, phase: Task
    ) -> None:
        _get(owner, phase)  # Warm the per-process caches first.
        with CaptureQueriesContext(connection) as small:
            _get(owner, phase)
        for i in range(10, 30):
            _task(project, f"2.{i}", "kanban")
        with CaptureQueriesContext(connection) as large:
            _get(owner, phase)
        assert len(large) == len(small)


class TestDryRun:
    @pytest.mark.parametrize(
        "spec",
        [
            {"delivery_mode": "scrum"},
            {"delivery_mode": "kanban", "cascade": False},
            {"governance_class": "gated"},
            {"governance_class": "gated", "preserve_governance_overrides": False},
            {"governance_class": "hybrid", "delivery_mode": "waterfall"},
        ],
    )
    def test_agrees_with_apply_and_writes_nothing(
        self, owner: APIClient, project: Project, phase: Task, spec: dict[str, Any]
    ) -> None:
        Task.objects.filter(project=project, wbs_path="2.2").update(
            parent_governance_inherited=False
        )
        before = list(Task.objects.order_by("pk").values("pk", "delivery_mode", "server_version"))
        preview = _get(owner, phase, **spec).json()["preview"]
        after = list(Task.objects.order_by("pk").values("pk", "delivery_mode", "server_version"))
        assert after == before

        applied = owner.patch(
            f"/api/v1/projects/{project.pk}/tasks/classification/",
            {"subtree": str(phase.pk), **spec},
            format="json",
        ).json()
        assert preview["rows_changed"] == applied["rows_written"]
        assert preview["milestones_skipped"] == len(applied["skipped"])
        kept = (applied.get("governance") or {}).get("overrides_kept", 0)
        assert preview["overrides_kept"] == kept
        assert preview["rolls_up_as"]["after"] == _get(owner, phase).json()["rolls_up_as"]

    def test_states_the_rollup_and_sampling_effect(self, owner: APIClient, phase: Task) -> None:
        preview = _get(owner, phase, delivery_mode="scrum").json()["preview"]
        assert preview["rolls_up_as"] == {"before": "mixed", "after": "burndown"}
        # 2.1.2 is complete, so only 2.1.1 samples today; 2.2 joins it.
        assert preview["velocity_sampled_tasks"] == {"before": 1, "after": 2}

    def test_options_say_what_each_choice_would_change(self, owner: APIClient, phase: Task) -> None:
        options = _get(owner, phase).json()["options"]["delivery_mode"]
        # Root, 2.1.1 and 2.1.2 are Scrum; the 2.1 phase and 2.2 are Waterfall.
        assert options == {"waterfall": 3, "scrum": 2, "kanban": 5}
        alone = _get(owner, phase, cascade=False).json()["options"]["delivery_mode"]
        assert alone == {"waterfall": 1, "scrum": 0, "kanban": 1}

    def test_a_cascade_apply_would_refuse_is_refused(
        self, owner: APIClient, phase: Task, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            "trueppm_api.apps.projects.task_classification.TASK_CLASSIFY_MAX_SUBTREE", 3
        )
        assert _get(owner, phase).status_code == 200
        refused = _get(owner, phase, delivery_mode="scrum")
        assert refused.status_code == 400
        assert refused.json()["code"] == "subtree_too_large"

    def test_milestone_is_not_a_target(self, owner: APIClient, phase: Task) -> None:
        assert _get(owner, phase, delivery_mode="milestone").status_code == 400


class TestPermissions:
    @pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN])
    def test_every_member_can_read(self, project: Project, phase: Task, role: int) -> None:
        assert _get(_client(project, "m", role), phase, delivery_mode="scrum").status_code == 200

    def test_a_non_member_cannot(self, project: Project, phase: Task) -> None:
        assert _get(_client(project, "x", None), phase).status_code == 403

    def test_anonymous_cannot(self, phase: Task) -> None:
        assert _get(APIClient(), phase).status_code == 401

    def test_a_task_of_another_project_is_not_found(self, owner: APIClient, phase: Task) -> None:
        other = Project.objects.create(
            name="Other", start_date=date(2026, 1, 1), calendar=phase.project.calendar
        )
        foreign = _task(other, "1")
        url = f"/api/v1/projects/{phase.project_id}/tasks/{foreign.pk}/classification/"
        assert owner.get(url).status_code == 404


@pytest.mark.parametrize(
    ("methodology", "cadence", "mode", "governance"),
    [
        ("WATERFALL", "sprint", "waterfall", "gated"),
        ("HYBRID", "sprint", "waterfall", "flow"),
        ("AGILE", "sprint", "scrum", "flow"),
        ("AGILE", "continuous", "kanban", "flow"),
    ],
)
def test_the_project_states_its_defaults(
    owner: APIClient,
    project: Project,
    methodology: str,
    cadence: str,
    mode: str,
    governance: str,
) -> None:
    Project.objects.filter(pk=project.pk).update(methodology=methodology, board_cadence=cadence)
    body = owner.get(f"/api/v1/projects/{project.pk}/").json()
    assert body["default_delivery_mode"] == mode
    assert body["default_governance_class"] == governance


class TestAgentRead:
    """`get_task_classification` reads this with an ``mcp:read`` token."""

    @staticmethod
    def _agent(user: Any, scope: str) -> APIClient:
        raw = TOKEN_PREFIX + secrets.token_hex(32)
        ApiToken.objects.create(
            owner=user,
            name="agent",
            token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
            token_hash=sha256_hex(raw),
            scopes=[scope],
        )
        agent = APIClient()
        agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        return agent

    def test_a_read_token_gets_what_its_owner_gets(self, owner: APIClient, phase: Task) -> None:
        agent = self._agent(get_user_model().objects.get(username="owner"), "mcp:read")
        seen, own = _get(agent, phase), _get(owner, phase)
        assert seen.status_code == 200, seen.content
        body, expected = seen.json(), own.json()
        for answer in (body, expected):
            answer["_provenance"].pop("computed_at")
        assert body == expected

    def test_the_wrong_scope_an_opted_out_project_and_a_stranger_are_refused(
        self, owner: APIClient, phase: Task
    ) -> None:
        user = get_user_model().objects.get(username="owner")
        assert _get(self._agent(user, "webhooks:manage"), phase).status_code == 401
        stranger = get_user_model().objects.create_user(username="stranger", password="pw")
        assert _get(self._agent(stranger, "mcp:read"), phase).status_code == 403
        Project.objects.filter(pk=phase.project_id).update(mcp_enabled=False)
        assert _get(self._agent(user, "mcp:read"), phase).status_code == 403
