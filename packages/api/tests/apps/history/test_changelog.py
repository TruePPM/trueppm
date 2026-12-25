"""Tests for the unified project changelog endpoint (ADR-0201, #371).

Covers:
- Aggregation ordering across object types (newest-first).
- Keyset cursor pagination: stability, no dup/skip across pages, cross-table ties.
- Permission filtering: non-members get no rows; membership gates the whole feed.
- Each filter param (object_type, change_type, user, since).
- history_user redaction + user-filter gating for non-Admin callers.
- Malformed cursor -> 400; empty state.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.history.changelog import ChangelogCursor
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    Risk,
    Sprint,
    Task,
)

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="owner", password="pw", first_name="Owen")


@pytest.fixture
def viewer(db: object) -> Any:
    return User.objects.create_user(username="viewer", password="pw", first_name="Vera")


@pytest.fixture
def outsider(db: object) -> Any:
    return User.objects.create_user(username="outsider", password="pw")


@pytest.fixture
def owner_client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@pytest.fixture
def viewer_client(viewer: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


@pytest.fixture
def outsider_client(outsider: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=outsider)
    return c


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Proj", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def owner_membership(owner: Any, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)


@pytest.fixture
def viewer_membership(viewer: Any, project: Project) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)


def _url(project: Project) -> str:
    return reverse("project-changelog", args=[str(project.pk)])


def _stamp(record: Any, when: Any) -> None:
    """Force a historical row's history_date so ordering is deterministic in tests."""
    record.history_date = when
    record.save()


# ---------------------------------------------------------------------------
# Aggregation ordering across object types
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestAggregationOrdering:
    def test_merges_task_sprint_risk_newest_first(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        owner: Any,
        project: Project,
    ) -> None:
        base = timezone.now() - timedelta(hours=1)
        _stamp(project.history.latest(), base - timedelta(minutes=1))  # type: ignore[attr-defined]
        task = Task.objects.create(project=project, name="Design", duration=5)
        _stamp(task.history.latest(), base)  # type: ignore[attr-defined]
        sprint = Sprint.objects.create(
            project=project, name="S1", start_date=date(2026, 1, 1), finish_date=date(2026, 1, 14)
        )
        _stamp(sprint.history.latest(), base + timedelta(minutes=1))  # type: ignore[attr-defined]
        risk = Risk.objects.create(
            project=project, title="R1", probability=3, impact=4, created_by=owner
        )
        _stamp(risk.history.latest(), base + timedelta(minutes=2))  # type: ignore[attr-defined]

        resp = owner_client.get(_url(project))
        assert resp.status_code == 200
        rows = resp.json()["results"]
        # Newest-first: risk (created last) -> sprint -> task -> project (created first).
        types = [r["object_type"] for r in rows]
        assert types[0] == "risk"
        assert types[1] == "sprint"
        assert types[2] == "task"
        assert "project" in types  # the project's own create row is present

    def test_change_type_maps_history_type(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.name = "Design v2"
        task.save()
        resp = owner_client.get(_url(project), {"object_type": "task"})
        rows = resp.json()["results"]
        change_types = {r["change_type"] for r in rows}
        assert "created" in change_types
        assert "updated" in change_types
        updated = next(r for r in rows if r["change_type"] == "updated")
        fields = {c["field"] for c in updated["changes"]}
        assert "name" in fields

    def test_object_label_and_click_through_id(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        resp = owner_client.get(_url(project), {"object_type": "task"})
        row = resp.json()["results"][0]
        assert row["object_label"] == "Design"
        assert row["object_id"] == str(task.pk)
        assert row["id"] == f"task:{task.history.latest().history_id}"  # type: ignore[attr-defined]


# ---------------------------------------------------------------------------
# Cursor pagination
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestCursorPagination:
    def test_pages_cover_all_rows_without_dup_or_skip(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        # 25 tasks -> 25 create rows + 1 project create row = 26 entries.
        for i in range(25):
            Task.objects.create(project=project, name=f"T{i}", duration=1)

        seen: list[str] = []
        cursor: str | None = None
        pages = 0
        while True:
            params = {"page_size": "10"}
            if cursor:
                params["cursor"] = cursor
            resp = owner_client.get(_url(project), params)
            assert resp.status_code == 200
            body = resp.json()
            seen.extend(r["id"] for r in body["results"])
            cursor = body["next_cursor"]
            pages += 1
            assert pages <= 10  # guard against an infinite loop
            if cursor is None:
                break

        assert len(seen) == len(set(seen)), "a row appeared on two pages (duplicate)"
        assert len(seen) == 26, f"expected 26 unique rows across pages, got {len(seen)}"

    def test_ordering_is_monotonic_across_pages(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        for i in range(15):
            Task.objects.create(project=project, name=f"T{i}", duration=1)

        dates: list[str] = []
        cursor: str | None = None
        while True:
            params = {"page_size": "5"}
            if cursor:
                params["cursor"] = cursor
            body = owner_client.get(_url(project), params).json()
            dates.extend(r["history_date"] for r in body["results"])
            cursor = body["next_cursor"]
            if cursor is None:
                break
        assert dates == sorted(dates, reverse=True), "stream is not globally newest-first"

    def test_cross_table_same_timestamp_tie_is_stable(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        owner: Any,
        project: Project,
    ) -> None:
        # Two rows in DIFFERENT tables with the EXACT same history_date — the case a
        # timestamp-only cursor loses. The (date, table_rank, history_id) key must
        # still partition them across a page boundary with no dup/skip.
        ts = timezone.now()
        task = Task.objects.create(project=project, name="T", duration=1)
        _stamp(task.history.latest(), ts)  # type: ignore[attr-defined]
        risk = Risk.objects.create(
            project=project, title="R", probability=3, impact=4, created_by=owner
        )
        _stamp(risk.history.latest(), ts)  # type: ignore[attr-defined]

        seen: list[str] = []
        cursor: str | None = None
        while True:
            params = {"page_size": "1", "object_type": "task,risk"}
            if cursor:
                params["cursor"] = cursor
            body = owner_client.get(_url(project), params).json()
            seen.extend(r["id"] for r in body["results"])
            cursor = body["next_cursor"]
            if cursor is None:
                break
        assert sorted(seen) == sorted(
            [f"task:{task.history.latest().history_id}", f"risk:{risk.history.latest().history_id}"]  # type: ignore[attr-defined]
        )
        assert len(seen) == len(set(seen))

    def test_malformed_cursor_returns_400(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        resp = owner_client.get(_url(project), {"cursor": "not-a-real-cursor!!"})
        assert resp.status_code == 400
        assert "cursor" in resp.json()

    def test_cursor_roundtrip_encoding(self) -> None:
        now = timezone.now()
        c = ChangelogCursor(history_date=now, rank=3, history_id=42)
        decoded = ChangelogCursor.decode(c.encode())
        assert decoded.rank == 3
        assert decoded.history_id == 42
        assert abs((decoded.history_date - now).total_seconds()) < 1


# ---------------------------------------------------------------------------
# Permission filtering
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestPermissions:
    def test_non_member_is_forbidden(
        self,
        outsider_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        Task.objects.create(project=project, name="Secret", duration=1)
        resp = outsider_client.get(_url(project))
        assert resp.status_code in (403, 404)

    def test_member_of_other_project_sees_none_of_this_project(
        self,
        owner_membership: ProjectMembership,
        calendar: Calendar,
        project: Project,
    ) -> None:
        # A user who is a member of a DIFFERENT project must not read this one.
        other_user = User.objects.create_user(username="other", password="pw")
        other_project = Project.objects.create(
            name="Other", start_date=date(2026, 1, 1), calendar=calendar
        )
        ProjectMembership.objects.create(project=other_project, user=other_user, role=Role.OWNER)
        Task.objects.create(project=project, name="Secret", duration=1)

        client = APIClient()
        client.force_authenticate(user=other_user)
        resp = client.get(_url(project))
        assert resp.status_code in (403, 404)

    def test_anonymous_is_rejected(self, project: Project) -> None:
        resp = APIClient().get(_url(project))
        assert resp.status_code in (401, 403)

    def test_rows_scoped_to_project(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        calendar: Calendar,
        project: Project,
    ) -> None:
        # A task in another project must never leak into this project's changelog.
        other_project = Project.objects.create(
            name="Other", start_date=date(2026, 1, 1), calendar=calendar
        )
        ProjectMembership.objects.create(project=other_project, user=owner, role=Role.OWNER)
        Task.objects.create(project=other_project, name="Foreign", duration=1)
        Task.objects.create(project=project, name="Mine", duration=1)

        rows = owner_client.get(_url(project), {"object_type": "task"}).json()["results"]
        labels = {r["object_label"] for r in rows}
        assert "Mine" in labels
        assert "Foreign" not in labels


# ---------------------------------------------------------------------------
# history_user redaction + user filter gating
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestUserVisibility:
    def test_admin_sees_history_user(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        client = owner_client
        client.post  # noqa: B018 — keep the fixture referenced
        # Create a task through the API so history_user is stamped to the owner.
        task = Task.objects.create(project=project, name="Design", duration=5)
        rec = task.history.latest()  # type: ignore[attr-defined]
        rec.history_user = owner
        rec.save()
        rows = client.get(_url(project), {"object_type": "task"}).json()["results"]
        row = next(r for r in rows if r["object_label"] == "Design")
        assert row["user"] is not None
        assert row["user"]["display_name"] == "Owen"

    def test_viewer_cannot_see_history_user(
        self,
        viewer_client: APIClient,
        owner: Any,
        viewer_membership: ProjectMembership,
        project: Project,
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        rec = task.history.latest()  # type: ignore[attr-defined]
        rec.history_user = owner
        rec.save()
        rows = viewer_client.get(_url(project), {"object_type": "task"}).json()["results"]
        row = next(r for r in rows if r["object_label"] == "Design")
        assert row["user"] is None

    def test_user_filter_ignored_for_viewer(
        self,
        viewer_client: APIClient,
        owner: Any,
        viewer: Any,
        viewer_membership: ProjectMembership,
        project: Project,
    ) -> None:
        # A row authored by `owner`; the viewer must not be able to slice the feed
        # by user (surveillance guard — the filter is ignored for non-Admins).
        task = Task.objects.create(project=project, name="Design", duration=5)
        rec = task.history.latest()  # type: ignore[attr-defined]
        rec.history_user = owner
        rec.save()
        rows = viewer_client.get(
            _url(project), {"object_type": "task", "user": str(owner.pk)}
        ).json()["results"]
        # The filter was ignored, so the owner-authored row is still returned.
        assert any(r["object_label"] == "Design" for r in rows)

    def test_user_filter_applies_for_admin(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        other = User.objects.create_user(username="stamp", password="pw")
        t1 = Task.objects.create(project=project, name="ByOwner", duration=1)
        r1 = t1.history.latest()  # type: ignore[attr-defined]
        r1.history_user = owner
        r1.save()
        t2 = Task.objects.create(project=project, name="ByOther", duration=1)
        r2 = t2.history.latest()  # type: ignore[attr-defined]
        r2.history_user = other
        r2.save()
        rows = owner_client.get(
            _url(project), {"object_type": "task", "user": str(owner.pk)}
        ).json()["results"]
        labels = {r["object_label"] for r in rows}
        assert "ByOwner" in labels
        assert "ByOther" not in labels


# ---------------------------------------------------------------------------
# Filter params
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestFilters:
    def test_object_type_filter(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        Task.objects.create(project=project, name="T", duration=1)
        Risk.objects.create(project=project, title="R", probability=3, impact=4, created_by=owner)
        rows = owner_client.get(_url(project), {"object_type": "risk"}).json()["results"]
        assert rows
        assert {r["object_type"] for r in rows} == {"risk"}

    def test_change_type_filter(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        task = Task.objects.create(project=project, name="T", duration=1)
        task.name = "T2"
        task.save()
        rows = owner_client.get(
            _url(project), {"object_type": "task", "change_type": "updated"}
        ).json()["results"]
        assert rows
        assert {r["change_type"] for r in rows} == {"updated"}

    def test_since_filter(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        old = Task.objects.create(project=project, name="Old", duration=1)
        _stamp(old.history.latest(), timezone.now() - timedelta(days=30))  # type: ignore[attr-defined]
        Task.objects.create(project=project, name="New", duration=1)

        cutoff = (timezone.now() - timedelta(days=1)).isoformat()
        rows = owner_client.get(_url(project), {"object_type": "task", "since": cutoff}).json()[
            "results"
        ]
        labels = {r["object_label"] for r in rows}
        assert "New" in labels
        assert "Old" not in labels

    def test_unknown_object_type_returns_400(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        resp = owner_client.get(_url(project), {"object_type": "banana"})
        assert resp.status_code == 400
        assert "object_type" in resp.json()

    def test_unknown_change_type_returns_400(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        resp = owner_client.get(_url(project), {"change_type": "exploded"})
        assert resp.status_code == 400
        assert "change_type" in resp.json()

    def test_bad_since_returns_400(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        resp = owner_client.get(_url(project), {"since": "not-a-date"})
        assert resp.status_code == 400
        assert "since" in resp.json()

    def test_non_integer_user_returns_400_for_admin(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        # The user PK is an integer; a garbage value must 400, not 500 at query time.
        resp = owner_client.get(_url(project), {"user": "not-an-int"})
        assert resp.status_code == 400
        assert "user" in resp.json()


# ---------------------------------------------------------------------------
# Empty / edge states
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestEmptyState:
    def test_project_with_only_its_own_create_row(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        body = owner_client.get(_url(project)).json()
        # The project's own create row is the single entry; nothing else, no cursor.
        assert body["next_cursor"] is None
        assert [r["object_type"] for r in body["results"]] == ["project"]

    def test_filtering_to_empty_object_type_returns_no_rows(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        body = owner_client.get(_url(project), {"object_type": "sprint"}).json()
        assert body["results"] == []
        assert body["next_cursor"] is None


# ---------------------------------------------------------------------------
# One diff policy for every surface (#3435)
# ---------------------------------------------------------------------------


def _updated_task_fields(client: APIClient, project: Project) -> list[set[str]]:
    """Field-name sets of every ``updated`` task row, newest first."""
    resp = client.get(_url(project), {"object_type": "task", "change_type": "updated"})
    assert resp.status_code == 200
    return [
        {c["field"] for c in r["changes"]}
        for r in resp.json()["results"]
        if r["change_type"] == "updated"
    ]


@pytest.mark.django_db
class TestSharedDiffPolicy:
    """The changelog and the task drawer decide what to show with ONE policy.

    Until #3435 this endpoint had its own exclusion list and keyed rows by column
    (``assignee_id``), so the project Activity page rendered raw identifiers for
    every change the drawer rendered as prose — and a privacy fix verified on one
    surface said nothing about the other. These tests pin the second surface.
    """

    def test_blocked_reason_never_reaches_the_changelog(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """The privacy gate holds on the cross-object stream, not just the drawer.

        ``blocked_reason`` is read-gated to the assignee and @-mentioned users
        (ADR-0124); this endpoint is Viewer+ for every member. The owner here is
        neither, and the sibling ``name`` change proves the record itself survived —
        only the field is withheld. Non-vacuous: remove ``blocked_reason`` from
        ``HISTORY_DIFF_PRIVACY_GATED`` and the field (and the reason text) appear.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.blocked_reason = "Waiting on the vendor — internal note"
        task.name = "Renamed too"
        task.save()

        rows = _updated_task_fields(owner_client, project)
        assert rows, "the record with the sibling change must be present"
        assert all("blocked_reason" not in fields for fields in rows)
        assert any("name" in fields for fields in rows)
        body = owner_client.get(_url(project)).content.decode()
        assert "vendor" not in body

    def test_a_blocked_reason_only_change_is_dropped_not_promoted(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """Promotion is an escape hatch out of the NOISE exclusions only (#3306).

        A reason-only edit is exactly the shape that triggers promotion; it must
        produce no ``updated`` row at all rather than a rescued private one.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.blocked_reason = "Waiting on the vendor — internal note"
        task.save()

        assert _updated_task_fields(owner_client, project) == []
        assert "vendor" not in owner_client.get(_url(project)).content.decode()

    def test_inherit_bit_only_change_is_surfaced_like_the_drawer(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """#3306 rescued this write on the drawer; the shared rule rescues it here.

        A cascade that only broke a root's inheritance wrote a row, bumped
        ``server_version`` and broadcast — and left no record on the project
        Activity page because the bit was excluded and the empty row dropped.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.governance_class = "gated"
        task.parent_governance_inherited = True
        task.save()
        task.parent_governance_inherited = False
        task.save()

        rows = _updated_task_fields(owner_client, project)
        assert rows[0] == {"parent_governance_inherited"}

    def test_inherit_bit_stays_hidden_beside_a_governance_change(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.governance_class = "agile"
        task.parent_governance_inherited = True
        task.save()
        task.governance_class = "gated"
        task.parent_governance_inherited = False
        task.save()

        assert _updated_task_fields(owner_client, project)[0] == {"governance_class"}

    def test_relation_changes_are_keyed_by_field_name_not_column(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """``assignee``, never ``assignee_id`` — the key the client label map reads.

        The drawer already emitted field names; this pipeline emitted columns, so
        no label map could have matched a relation here even if one had existed.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.assignee = owner
        task.save()

        rows = _updated_task_fields(owner_client, project)
        assert rows[0] == {"assignee"}
        resp = owner_client.get(_url(project), {"object_type": "task"})
        updated = next(r for r in resp.json()["results"] if r["change_type"] == "updated")
        assert updated["changes"][0]["new"] == owner.pk, (
            "the value is still the id — labels are the client's"
        )

    def test_choice_field_changes_carry_human_labels(
        self,
        owner_client: APIClient,
        owner: Any,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """A choice field reads "Open" -> "Mitigating", not the raw enum code (#3612).

        The raw values stay in ``old``/``new``; a non-choice field gets no label.
        """
        risk = Risk.objects.create(
            project=project, title="R", probability=3, impact=4, created_by=owner
        )
        risk.status = "MITIGATING"
        risk.title = "R2"
        risk.save()

        resp = owner_client.get(_url(project), {"object_type": "risk", "change_type": "updated"})
        changes = {c["field"]: c for c in resp.json()["results"][0]["changes"]}
        assert changes["status"]["old_display"] == "Open"
        assert changes["status"]["new_display"] == "Mitigating"
        assert changes["status"]["new"] == "MITIGATING"
        assert "new_display" not in changes["title"]

    def test_noise_only_update_leaves_no_row(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """A sprint-backlog reorder must not flood the project Activity page (#1885).

        ``sprint_rank`` was hidden on the drawer and shown here; one policy hides it
        on both.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.sprint_rank = 7
        task.save()

        assert _updated_task_fields(owner_client, project) == []

    def test_soft_delete_keeps_its_record_on_the_cross_object_stream(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """The one deliberate per-surface difference in the policy.

        A soft delete is a ``~`` row whose only tracked change is ``is_deleted``.
        The drawer hides that flag (a deleted task has no drawer); on the project
        Activity page the row is the ONLY record the delete happened, so it stays.
        """
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.soft_delete()

        rows = _updated_task_fields(owner_client, project)
        assert rows[0] == {"is_deleted"}


@pytest.mark.django_db
class TestUpdateDiffSeed:
    """An update is diffed against its true predecessor, wherever the filters cut."""

    @staticmethod
    def _task_with_one_field_update(project: Project) -> Task:
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.name = "Renamed"
        task.save()
        return task

    @staticmethod
    def _updated(resp: Any) -> list[dict[str, Any]]:
        assert resp.status_code == 200
        return [r for r in resp.json()["results"] if r["change_type"] == "updated"]

    def test_change_type_updated_renders_a_one_field_diff(
        self, owner_client: APIClient, owner_membership: ProjectMembership, project: Project
    ) -> None:
        self._task_with_one_field_update(project)
        rows = self._updated(
            owner_client.get(_url(project), {"object_type": "task", "change_type": "updated"})
        )
        assert len(rows) == 1
        assert {c["field"] for c in rows[0]["changes"]} == {"name"}

    def test_since_window_excludes_predecessor_but_diff_is_one_field(
        self, owner_client: APIClient, owner_membership: ProjectMembership, project: Project
    ) -> None:
        task = self._task_with_one_field_update(project)
        created = task.history.filter(history_type="+").get()
        since = (created.history_date + timedelta(microseconds=1)).isoformat()
        resp = owner_client.get(_url(project), {"object_type": "task", "since": since})
        results = resp.json()["results"]
        assert [r["change_type"] for r in results] == ["updated"]
        assert {c["field"] for c in results[0]["changes"]} == {"name"}

    def test_user_filter_diffs_against_another_authors_row_without_leaking_it(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
        owner: Any,
        viewer: Any,
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        task.history.update(history_user=viewer)
        task.name = "Renamed"
        task._change_reason = None
        task.save()
        task.history.filter(history_type="~").update(history_user=owner)
        resp = owner_client.get(_url(project), {"object_type": "task", "user": str(owner.pk)})
        results = resp.json()["results"]
        assert [r["change_type"] for r in results] == ["updated"]
        assert {c["field"] for c in results[0]["changes"]} == {"name"}

    def test_second_page_oldest_row_is_diffed_against_its_predecessor(
        self, owner_client: APIClient, owner_membership: ProjectMembership, project: Project
    ) -> None:
        task = Task.objects.create(project=project, name="Design", duration=5)
        for rank in (1, 2, 3):
            task.name = f"Name {rank}"
            task.save()
        seen: list[dict[str, Any]] = []
        params: dict[str, Any] = {
            "object_type": "task",
            "change_type": "updated",
            "page_size": 1,
        }
        for _ in range(6):
            body = owner_client.get(_url(project), params).json()
            seen.extend(body["results"])
            if not body.get("next_cursor"):
                break
            params["cursor"] = body["next_cursor"]
        updates = [r for r in seen if r["change_type"] == "updated"]
        assert len(updates) == 3
        assert all({c["field"] for c in r["changes"]} == {"name"} for r in updates)

    def test_seed_is_one_query_per_source_regardless_of_object_count(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
        owner: Any,
        django_assert_num_queries: Any,
    ) -> None:
        """The seed costs one query per source, not one per row or per object.

        Three sources return rows, so exactly three windowed seed queries run; and
        the request's total query count is identical with one task or four, which
        a per-row seed could not satisfy. The seed rows (the creations) are never
        returned.
        """
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        sprint = Sprint.objects.create(
            project=project, name="S1", start_date=date(2026, 1, 1), finish_date=date(2026, 1, 14)
        )
        sprint.name = "S1 renamed"
        sprint.save()
        risk = Risk.objects.create(
            project=project, title="R1", probability=3, impact=4, created_by=owner
        )
        risk.title = "R1 renamed"
        risk.save()
        tasks = [self._task_with_one_field_update(project)]
        params = {"object_type": "task,sprint,risk", "change_type": "updated"}

        with CaptureQueriesContext(connection) as before:
            resp = owner_client.get(_url(project), params)
        assert len([q for q in before.captured_queries if "ROW_NUMBER" in q["sql"]]) == 3

        tasks += [self._task_with_one_field_update(project) for _ in range(3)]
        for t in tasks:
            t.name = f"{t.name} again"
            t.save()
        expected = len(before.captured_queries)
        with django_assert_num_queries(expected):
            resp = owner_client.get(_url(project), params)

        results = resp.json()["results"]
        assert {r["change_type"] for r in results} == {"updated"}
        assert sum(r["object_type"] == "task" for r in results) == 8
        # Sprint and risk saves also bump ``updated_at``; a creation-style diff
        # would list a dozen or more fields.
        assert all(len(r["changes"]) <= 2 for r in results)


# ---------------------------------------------------------------------------
# Object kind (#3612): a task-backed row says what it is, not "Task"
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestObjectKind:
    def _kinds(self, client: APIClient, project: Project) -> dict[str, tuple[str, str]]:
        resp = client.get(_url(project))
        assert resp.status_code == 200
        return {
            r["object_label"]: (r["object_kind"], r["object_kind_label"])
            for r in resp.json()["results"]
        }

    def test_task_rows_are_labelled_by_kind(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        owner: Any,
        project: Project,
    ) -> None:
        from trueppm_api.apps.projects.models import RiskTask, TaskType

        Task.objects.create(project=project, name="Plain", duration=1)
        Task.objects.create(project=project, name="Gate", duration=0, is_milestone=True)
        Task.objects.create(project=project, name="Login story", duration=1, type=TaskType.STORY)
        Task.objects.create(project=project, name="Crash", duration=1, type=TaskType.BUG)
        mitigation = Task.objects.create(project=project, name="Mitigate: Cutover", duration=1)
        risk = Risk.objects.create(
            project=project, title="Cutover", probability=3, impact=4, created_by=owner
        )
        RiskTask.objects.create(risk=risk, task=mitigation)

        kinds = self._kinds(owner_client, project)
        assert kinds["Plain"] == ("task", "Task")
        assert kinds["Gate"] == ("milestone", "Milestone")
        assert kinds["Login story"] == ("story", "Story")
        assert kinds["Crash"] == ("bug", "Bug")
        assert kinds["Mitigate: Cutover"] == ("mitigation", "Mitigation")
        # Non-task sources keep one kind each: the source key and its label.
        assert kinds["Cutover"] == ("risk", "Risk")
        assert kinds["Proj"] == ("project", "Project")

    def test_kind_is_read_from_the_historical_row(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
    ) -> None:
        """A row reports the kind the object had at that change, not today's."""
        from trueppm_api.apps.projects.models import TaskType

        task = Task.objects.create(project=project, name="Was a task", duration=1)
        task.type = TaskType.STORY
        task.save()
        rows = owner_client.get(_url(project), {"object_type": "task"}).json()["results"]
        by_change = {r["change_type"]: r["object_kind"] for r in rows}
        assert by_change == {"created": "task", "updated": "story"}

    def test_kind_costs_one_query_per_page_not_per_row(
        self,
        owner_client: APIClient,
        owner_membership: ProjectMembership,
        project: Project,
        django_assert_num_queries: Any,
    ) -> None:
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        Task.objects.create(project=project, name="One", duration=1)
        params = {"object_type": "task"}
        with CaptureQueriesContext(connection) as before:
            owner_client.get(_url(project), params)
        risk_task_queries = [q for q in before.captured_queries if "projects_risk_task" in q["sql"]]
        assert len(risk_task_queries) == 1
        for i in range(4):
            Task.objects.create(project=project, name=f"More {i}", duration=1)
        with django_assert_num_queries(len(before.captured_queries)):
            owner_client.get(_url(project), params)


# ---------------------------------------------------------------------------
# #5083: relation values are withheld below Admin
# ---------------------------------------------------------------------------


def _relation_changes(client: APIClient, url: str) -> dict[str, list[dict[str, Any]]]:
    """Field name -> every change entry for it across the response's rows."""
    resp = client.get(url)
    assert resp.status_code == 200, resp.data
    out: dict[str, list[dict[str, Any]]] = {}
    for row in resp.data["results"]:
        # The changelog names the list ``changes``; the history route ``diff``.
        for change in row["changes" if "changes" in row else "diff"]:
            out.setdefault(change["field"], []).append(dict(change))
    return out


@pytest.mark.parametrize("route", ["changelog", "history"])
def test_relation_values_are_hidden_from_a_viewer_and_kept_for_the_owner(
    route: str,
    owner: Any,
    owner_client: APIClient,
    viewer_client: APIClient,
    project: Project,
    owner_membership: ProjectMembership,
    viewer_membership: ProjectMembership,
) -> None:
    project.archived_by = owner
    project.lead = owner
    project.save()
    url = f"/api/v1/projects/{project.pk}/{route}/"
    if route == "changelog":
        url += "?object_type=project"

    seen = _relation_changes(viewer_client, url)
    assert {"archived_by", "lead"} <= set(seen)
    relations = {f.name for f in Project._meta.fields if f.is_relation}
    for field in relations & set(seen):
        for change in seen[field]:
            assert change["old"] is None and change["new"] is None, change
    assigned = [c for c in seen["archived_by"] if "new_display" in c]
    assert assigned and assigned[0]["new_display"] == "Hidden"
    # An unset side stays a bare null, so "was empty" is not reported as hidden.
    assert "old_display" not in assigned[0]

    admin_seen = _relation_changes(owner_client, url)
    assert owner.pk in [c["new"] for c in admin_seen["archived_by"]]
    assert all("new_display" not in c for c in admin_seen["archived_by"])


@pytest.mark.django_db
@pytest.mark.parametrize("member_of_far_project", [False, True])
def test_repointed_link_lists_only_readable_task_ids(
    owner_client: APIClient,
    owner: Any,
    owner_membership: ProjectMembership,
    calendar: Calendar,
    project: Project,
    member_of_far_project: bool,
) -> None:
    far_project = Project.objects.create(name="Far", start_date=date(2026, 1, 1), calendar=calendar)
    if member_of_far_project:
        ProjectMembership.objects.create(project=far_project, user=owner, role=Role.VIEWER)
    near = Task.objects.create(project=project, name="A", duration=1)
    other = Task.objects.create(project=project, name="B", duration=1)
    far = Task.objects.create(project=far_project, name="F", duration=1)
    dep = Dependency.objects.create(predecessor=near, successor=far, dep_type="FS")
    dep.successor = other
    dep.save()

    r = owner_client.get(_url(project), {"object_type": "dependency"})

    assert r.status_code == 200, r.content
    [change] = [
        c for row in r.json()["results"] for c in row["changes"] if c["field"] == "successor"
    ]
    assert change["new"] == str(other.pk)
    assert change["old"] == (str(far.pk) if member_of_far_project else None)
    if member_of_far_project:
        assert "old_display" not in change
    else:
        assert change["old_display"] == "Hidden"
