"""The shared task-filter vocabulary on ``GET /tasks/`` (ADR-1697).

Three things are pinned here. Each key means exactly what the row says: ``critical`` and
``blocked`` are compared with the serialized fields, not with the query that produced
them. A malformed value is refused by name. And no key widens what a caller can see, or
lets them read a withheld field one yes/no at a time.
"""

from __future__ import annotations

import secrets
import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Dependency,
    Label,
    LabelColor,
    Project,
    Sprint,
    Task,
    TaskLabel,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.projects.task_filters import SHARED_FILTER_PARAMETERS, SHARED_FILTERS
from trueppm_api.apps.resources.models import Resource, TaskResource

URL = "/api/v1/tasks/"
TODAY = date(2026, 6, 10)

pytestmark = pytest.mark.django_db


def _user(name: str) -> Any:
    return get_user_model().objects.create_user(username=name, email=f"{name}@x.test")


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _agent(owner: Any, **withheld: str) -> APIClient:
    """An ``mcp:read`` client for ``owner``, reading every area not in ``withheld``."""
    raw = TOKEN_PREFIX + secrets.token_hex(32)
    grant = {"schedule": "read", "dependencies": "read", "resources": "read", "baselines": "read"}
    ApiToken.objects.create(
        owner=owner,
        created_by=owner,
        name="agent",
        token_hash=sha256_hex(raw),
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        scopes=[SCOPE_MCP_READ],
        agent_scope={**grant, **withheld},
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


class World:
    """One project whose tasks differ on every filterable fact."""

    def __init__(self) -> None:
        self.owner, self.member, self.viewer = _user("own"), _user("mem"), _user("view")
        self.outsider = _user("out")
        calendar = Calendar.objects.create(name="Std")
        self.project = Project.objects.create(
            name="P", start_date=date(2026, 6, 1), calendar=calendar, timezone="UTC"
        )
        for user, role in (
            (self.owner, Role.OWNER),
            (self.member, Role.MEMBER),
            (self.viewer, Role.VIEWER),
        ):
            ProjectMembership.objects.create(project=self.project, user=user, role=role)
        self.sprint = Sprint.objects.create(
            project=self.project,
            name="S1",
            start_date=date(2026, 6, 1),
            finish_date=date(2026, 6, 14),
        )
        self.epic = self.task("Epic", type=TaskType.EPIC)
        self.member_res = Resource.objects.create(name="Mem", user=self.member)
        self.owner_res = Resource.objects.create(name="Own", user=self.owner)
        self.unlinked = Resource.objects.create(name="Crew", email="mem@x.test")
        self.red = self.label("red")
        self.blue = self.label("blue")

        self.late = self.task(
            "Foundation pour",
            early_finish=TODAY - timedelta(days=1),
            status=TaskStatus.IN_PROGRESS,
            is_critical=True,
            sprint=self.sprint,
        )
        self.due_today = self.task("Pour slab", early_finish=TODAY, is_critical=False)
        self.done = self.task(
            "Foundation survey",
            early_finish=TODAY - timedelta(days=5),
            status=TaskStatus.COMPLETE,
        )
        self.waiting = self.task("Framing", parent_epic=self.epic, is_critical=True)
        self.flagged = self.task("Roofing", blocked_reason="supplier went quiet")
        self.unblocked = self.task("Paint")
        Dependency.objects.create(predecessor=self.late, successor=self.waiting)
        Dependency.objects.create(predecessor=self.done, successor=self.unblocked)
        for task, resource in (
            (self.late, self.member_res),
            (self.due_today, self.owner_res),
            (self.waiting, self.unlinked),
        ):
            TaskResource.objects.create(task=task, resource=resource, units=1)
        for task, label in (
            (self.late, self.red),
            (self.late, self.blue),
            (self.waiting, self.blue),
        ):
            TaskLabel.objects.create(task=task, label=label)

    def task(self, name: str, **fields: Any) -> Task:
        return Task.objects.create(project=self.project, name=name, duration=1, **fields)

    def label(self, name: str) -> Label:
        return Label.objects.create(
            project=self.project, name=name, color=LabelColor.TEAL, created_by=self.owner
        )

    def rows(self, client: APIClient, **params: Any) -> list[dict[str, Any]]:
        res = client.get(URL, {"project": str(self.project.pk), **params})
        assert res.status_code == 200, res.data
        assert res.data["count"] == len(res.data["results"])
        return list(res.data["results"])

    def names(self, client: APIClient, **params: Any) -> list[str]:
        """Matching names, sorted, duplicates kept; the id set must agree with the rows."""
        rows = self.rows(client, **params)
        res = client.get(URL, {"project": str(self.project.pk), "ids_only": "1", **params})
        assert res.status_code == 200, res.data
        assert res.data == {"count": len(rows), "ids": [row["id"] for row in rows]}
        return sorted(row["name"] for row in rows)


@pytest.fixture
def world(monkeypatch: pytest.MonkeyPatch) -> World:
    """Built at noon UTC on ``TODAY``, on the clock every project "today" reads."""
    monkeypatch.setattr(timezone, "now", lambda: datetime(2026, 6, 10, 12, tzinfo=UTC))
    return World()


def test_text_needs_every_word_and_matches_search(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, q="foundation") == ["Foundation pour", "Foundation survey"]
    assert world.names(client, q="pour foundation") == ["Foundation pour"]
    assert world.names(client, q='"pour foundation"') == []
    for text in ("foundation", "pour foundation", '"pour foundation"', "a,o"):
        assert world.names(client, q=text) == world.names(client, search=text)


def test_text_matches_the_reference_a_row_prints(world: World) -> None:
    Project.objects.filter(pk=world.project.pk).update(code="PLAT")
    client = _client(world.viewer)
    late, survey = (
        {r["name"]: r for r in world.rows(client)}[n]
        for n in ("Foundation pour", "Foundation survey")
    )
    for ref in (late["short_id_display"], late["qualified_id"], late["qualified_id"].lower()):
        assert world.names(client, q=ref) == ["Foundation pour"]
    # A reference is one more word: it still ANDs with the others.
    assert world.names(client, q=f"pour {late['qualified_id']}") == ["Foundation pour"]
    assert world.names(client, q=f"survey {late['qualified_id']}") == []
    # Another project's key is not this task, and a prefix of a number is not that number.
    assert world.names(client, q=late["qualified_id"].replace("PLAT", "OTHER")) == []
    assert world.names(client, q="T-0") == []
    assert survey["short_id_display"] != late["short_id_display"]
    # A task that names a reference in its title is still found by it.
    world.task("Rework after T-900")
    assert world.names(client, q="t-900") == ["Rework after T-900"]


def test_a_reference_decodes_past_the_ninth_task(world: World) -> None:
    """Stored in hex, printed in decimal: the two agree for one digit and then part."""
    Task.objects.filter(pk=world.late.pk).update(short_id="0000001A")
    client = _client(world.viewer)
    assert world.names(client, q="T-26") == ["Foundation pour"]
    assert "Foundation pour" not in world.names(client, q="T-1")


def test_owner_is_an_assignment_by_person_or_resource(world: World) -> None:
    member = _client(world.member)
    assert world.names(member, owner="me") == ["Foundation pour"]
    assert world.names(member, owner="me") == world.names(member, mine="true")
    assert world.names(member, owner=str(world.member.pk)) == ["Foundation pour"]
    assert world.names(member, owner=str(world.owner_res.pk)) == ["Pour slab"]
    assert world.names(member, owner=f"me,{world.owner_res.pk}") == ["Foundation pour", "Pour slab"]
    # An unlinked resource is nobody's `me`, even on an equal email, but it can be named.
    assert world.names(member, owner=str(world.unlinked.pk)) == ["Framing"]


def test_owner_repeated_is_a_union(world: World) -> None:
    res = _client(world.member).get(
        f"{URL}?project={world.project.pk}&owner=me&owner={world.owner_res.pk}"
    )
    assert {row["name"] for row in res.data["results"]} == {"Foundation pour", "Pour slab"}


def test_another_persons_user_id_needs_a_workspace_admin(
    world: World, grant_workspace_admin: Callable[[Any], Any]
) -> None:
    """Which account a resource is linked to is Admin-only on the resource itself.

    A project Owner is not a workspace Admin, and an id that does not exist gets the same
    answer, so the refusal says nothing about the id.
    """
    base = {"project": str(world.project.pk)}
    for client, other in (
        (_client(world.owner), world.member.pk),
        (_client(world.member), world.owner.pk),
        (_client(world.member), 987654321),
    ):
        for owner in (str(other), f"me,{other}"):
            res = client.get(URL, {**base, "owner": owner})
            assert res.status_code == 403
            assert "resource_id" in res.json()["detail"]
    grant_workspace_admin(world.owner)
    assert world.names(_client(world.owner), owner=str(world.member.pk)) == ["Foundation pour"]


def test_two_matching_assignments_or_labels_are_one_row(world: World) -> None:
    second = Resource.objects.create(name="Mem 2", user=world.member)
    TaskResource.objects.create(task=world.late, resource=second, units=0.5)
    client = _client(world.member)
    assert world.names(client, owner="me", ordering="name") == ["Foundation pour"]
    assert world.names(client, label=f"{world.red.pk},{world.blue.pk}") == [
        "Foundation pour",
        "Framing",
    ]


def test_governance_class_finds_every_hybrid_task(world: World) -> None:
    """C.6: a PM finds the Hybrid rows, relabels them, and the filter then finds none."""
    Task.objects.filter(pk__in=[world.late.pk]).update(governance_class="hybrid")
    viewer = _client(world.viewer)
    assert world.names(viewer, governance_class="hybrid") == [world.late.name]
    assert len(world.rows(viewer, governance_class="flow,hybrid")) == len(world.rows(viewer))
    ids = viewer.get(
        URL, {"project": str(world.project.pk), "governance_class": "hybrid", "ids_only": "1"}
    ).json()
    assert ids == {"count": 1, "ids": [str(world.late.pk)]}
    # Composes with the other keys, and stays membership-scoped.
    assert world.names(viewer, governance_class="hybrid", status="COMPLETE") == []
    outsider = _client(world.outsider).get(
        URL, {"project": str(world.project.pk), "governance_class": "hybrid"}
    )
    assert outsider.json()["results"] == []
    Task.objects.filter(pk=world.late.pk).update(governance_class="flow")
    assert world.names(viewer, governance_class="hybrid") == []


def test_status_takes_one_or_many(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, status="COMPLETE") == ["Foundation survey"]
    assert world.names(client, status="COMPLETE,IN_PROGRESS") == [
        "Foundation pour",
        "Foundation survey",
    ]


def test_label_and_its_older_spelling_agree_and_skip_deleted_labels(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, label=str(world.red.pk)) == ["Foundation pour"]
    assert world.names(client, labels=str(world.red.pk)) == ["Foundation pour"]
    Label.objects.filter(pk=world.red.pk).update(is_deleted=True)
    assert world.names(client, label=str(world.red.pk)) == []


def test_sprint_and_epic(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, sprint=str(world.sprint.pk)) == ["Foundation pour"]
    assert "Foundation pour" not in world.names(client, sprint="none")
    assert world.names(client, epic=str(world.epic.pk)) == ["Framing"]


def test_keys_narrow_together(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, label=str(world.blue.pk), blocked="1") == ["Framing"]
    assert world.names(client, critical="1", due="overdue", q="pour") == ["Foundation pour"]


def test_overdue_is_judged_on_the_project_clock(world: World) -> None:
    client = _client(world.viewer)
    assert world.names(client, due="overdue") == ["Foundation pour"]
    # Noon UTC on the 10th is already the 11th at UTC+14.
    Project.objects.filter(pk=world.project.pk).update(timezone="Pacific/Kiritimati")
    assert world.names(client, due="overdue") == ["Foundation pour", "Pour slab"]


def test_overdue_leaves_are_the_overview_late_count(world: World) -> None:
    """The Overview's "Tasks late" card links here, so the two must be one definition."""
    phase = world.task("Phase", early_finish=TODAY - timedelta(days=2), wbs_path="50")
    child = world.task("Child", early_finish=TODAY - timedelta(days=2), wbs_path="50.1")
    client = _client(world.viewer)
    leaves = world.names(client, due="overdue", is_cpm_rollup="false", is_subtask="false")
    assert leaves == [child.name, "Foundation pour"]
    assert phase.name in world.names(client, due="overdue")
    overview = client.get(f"/api/v1/projects/{world.project.pk}/overview/")
    assert overview.data["tasks_late_count"] == len(leaves)


def test_critical_equals_the_serialized_field(world: World) -> None:
    client = _client(world.viewer)
    expected = sorted(r["name"] for r in world.rows(client) if r["is_critical"])
    assert expected == ["Foundation pour", "Framing"]
    assert world.names(client, critical="1") == expected
    assert world.names(client, critical="true") == expected


@pytest.mark.parametrize("who", ["owner", "member", "viewer"])
def test_blocked_equals_the_serialized_fields_for_every_role(world: World, who: str) -> None:
    """``blocked_since`` is the flag as every member reads it; the reason text is private."""
    client = _client(getattr(world, who))
    rows = world.rows(client)
    expected = sorted(r["name"] for r in rows if r["is_blocked"] or r["blocked_since"])
    assert expected == ["Framing", "Roofing"]
    assert world.names(client, blocked="1") == expected
    assert all("supplier" not in str(row) for row in world.rows(client, blocked="1"))


BAD_VALUES = [
    ("q", "x" * 201),
    ("owner", "Alice"),
    ("owner", "me,Alice"),
    ("owner", "9" * 40),
    ("owner", ","),
    ("status", "complete"),
    ("status", "COMPLETE,NOPE"),
    ("label", "red"),
    ("labels", "red"),
    ("due", "tomorrow"),
    ("governance_class", "Hybrid"),
    ("governance_class", "flow,nope"),
    ("sprint", "active"),
    ("epic", "none"),
    ("critical", "0"),
    ("blocked", "yes"),
    ("ids_only", "maybe"),
]


@pytest.mark.parametrize(("key", "value"), BAD_VALUES)
@pytest.mark.parametrize("ids_only", [False, True])
def test_an_invalid_value_is_a_400_naming_the_parameter(
    world: World, key: str, value: str, ids_only: bool
) -> None:
    params = {"project": str(world.project.pk), **({"ids_only": "1"} if ids_only else {})}
    res = _client(world.viewer).get(URL, {**params, key: value})
    assert res.status_code == 400, res.data
    body = res.json()
    assert set(body) == {key, "code"}
    assert body["code"] == "invalid_filter_value"


@pytest.mark.parametrize("key", ["q", "due", "sprint", "epic", "critical", "blocked"])
def test_two_values_for_a_single_value_key_are_refused(world: World, key: str) -> None:
    res = _client(world.viewer).get(f"{URL}?project={world.project.pk}&{key}=1&{key}=2")
    assert res.status_code == 400
    assert key in res.json()


def test_every_key_is_declared_and_has_a_refusal_case() -> None:
    declared = {parameter.name for parameter in SHARED_FILTER_PARAMETERS}
    assert set(SHARED_FILTERS) <= declared
    assert set(SHARED_FILTERS) <= {key for key, _ in BAD_VALUES}


@pytest.mark.parametrize("key", sorted(SHARED_FILTERS))
def test_a_blank_value_is_no_filter(world: World, key: str) -> None:
    client = _client(world.viewer)
    assert len(world.rows(client, **{key: ""})) == len(world.rows(client))


def _matching_params(world: World) -> dict[str, str]:
    """A value for every key that matches at least one task in the project."""
    return {
        "q": "pour",
        "owner": str(world.member_res.pk),
        "status": "IN_PROGRESS",
        "label": str(world.red.pk),
        "governance_class": "flow",
        "due": "overdue",
        "sprint": str(world.sprint.pk),
        "epic": str(world.epic.pk),
        "critical": "1",
        "blocked": "1",
    }


def test_no_key_widens_visibility(world: World) -> None:
    params = _matching_params(world)
    assert set(params) == set(SHARED_FILTERS)
    viewer, outsider = _client(world.viewer), _client(world.outsider)
    everything = {row["id"] for row in world.rows(viewer)}
    for key, value in params.items():
        matched = world.names(viewer, **{key: value})
        assert matched, key
        assert {r["id"] for r in world.rows(viewer, **{key: value})} <= everything
        assert world.names(outsider, **{key: value}) == [], key
        # Without `project` the outsider still gets nothing, and no hint it exists.
        assert outsider.get(URL, {key: value}).data["results"] == []


def test_an_unknown_id_and_an_unreadable_one_look_the_same(world: World) -> None:
    outsider = _client(world.outsider)
    for key in ("owner", "label", "sprint", "epic"):
        real = outsider.get(URL, {key: _matching_params(world)[key]})
        fake = outsider.get(URL, {key: str(uuid.uuid4())})
        assert (real.status_code, real.data) == (fake.status_code, fake.data)


def test_anonymous_is_refused(world: World) -> None:
    res = APIClient().get(URL, {"project": str(world.project.pk), "ids_only": "1"})
    assert res.status_code == 401


def test_an_agent_cannot_filter_on_a_withheld_field(world: World) -> None:
    """The rows drop ``is_blocked`` and ``assignments``; the filter must not restore them."""
    project = str(world.project.pk)
    no_links = _agent(world.member, dependencies="none")
    no_people = _agent(world.member, resources="none")
    for ids_only in ("0", "1"):
        base = {"project": project, "ids_only": ids_only}
        assert no_links.get(URL, {**base, "blocked": "1"}).status_code == 403
        for owner in (world.owner.pk, world.owner_res.pk, f"me,{world.owner_res.pk}"):
            assert no_people.get(URL, {**base, "owner": str(owner)}).status_code == 403
    # The other area's filter, and the caller's own work, still answer.
    assert world.names(no_people, blocked="1") == ["Framing", "Roofing"]
    assert world.names(no_people, owner="me") == ["Foundation pour"]
    assert world.names(no_links, owner=str(world.owner_res.pk)) == ["Pour slab"]


def test_agent_scope_refusal_names_the_area(world: World) -> None:
    res = _agent(world.member, dependencies="none").get(URL, {"blocked": "1"})
    assert "dependencies" in str(res.json())
    assert "capability_scope" in str(res.json())


def test_ids_only_needs_a_project(world: World) -> None:
    for params in ({}, {"project": "nope"}):
        res = _client(world.viewer).get(URL, {"ids_only": "1", **params})
        assert res.status_code == 400
        assert set(res.json()) == {"project", "code"}


def test_ids_only_is_unpaginated_and_keeps_the_wbs_order(world: World) -> None:
    client = _client(world.viewer)
    params = {"project": str(world.project.pk), "ids_only": "1", "page_size": "1", "page": "2"}
    res = client.get(URL, {**params, "ordering": "-name"})
    assert res.data["ids"] == [row["id"] for row in world.rows(client)]


def test_canonical_keys_do_not_hide_a_detail_route(world: World) -> None:
    res = _client(world.viewer).get(f"{URL}{world.late.pk}/", {"q": "zzz", "due": "tomorrow"})
    assert res.status_code == 200


def test_the_schedule_bootstrap_still_returns_every_row(world: World) -> None:
    client = _client(world.viewer)
    params = _matching_params(world)
    res = client.get("/api/v1/schedule-tasks/", {"project": str(world.project.pk), **params})
    assert res.status_code == 200
    assert {row["id"] for row in res.data["results"]} == {row["id"] for row in world.rows(client)}


def _query_count(client: APIClient, params: dict[str, str]) -> int:
    with CaptureQueriesContext(
        connection,
    ) as ctx:
        assert client.get(URL, params).status_code == 200
    return sum("SAVEPOINT" not in query["sql"] for query in ctx.captured_queries)


@pytest.mark.parametrize("ids_only", ["0", "1"])
def test_query_count_is_flat_in_rows_and_keys(world: World, ids_only: str) -> None:
    """Only ``due`` costs queries (two, for the project clocks); no key adds a per-row one."""

    def add_matching_rows(count: int) -> None:
        for _ in range(count):
            task = world.task(
                "Pour more",
                early_finish=TODAY - timedelta(days=1),
                status=TaskStatus.IN_PROGRESS,
                is_critical=True,
                sprint=world.sprint,
            )
            TaskResource.objects.create(task=task, resource=world.member_res, units=1)
            TaskLabel.objects.create(task=task, label=world.red)

    client = _client(world.viewer)
    base = {"project": str(world.project.pk), "ids_only": ids_only}
    params = _matching_params(world)
    del params["epic"], params["blocked"]  # so that rows still match and are serialized
    without_due = {key: value for key, value in params.items() if key != "due"}

    add_matching_rows(4)
    before = _query_count(client, {**base, **params})
    assert _query_count(client, {**base, **without_due}) + 2 == before
    assert _query_count(client, {**base, "q": "pour more"}) + 2 == before
    add_matching_rows(12)
    assert len(world.rows(client, **params)) == 17
    assert _query_count(client, {**base, **params}) == before
