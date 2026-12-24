"""Tests for project-scoped task labels (ADR-0400, closes #1089).

Covers the catalog CRUD RBAC matrix (member-create, admin-curate), the soft cap,
case-insensitive uniqueness, idempotent attach/detach with the cross-project IDOR
guard, the Task.server_version bump on assignment, the nested pills on TaskSerializer,
and the sync-delta wiring (labels collection + label_ids on the task payload).
"""

from __future__ import annotations

import uuid
from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Label,
    LabelColor,
    Project,
    Task,
    TaskLabel,
)

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def owner_user(db: object) -> object:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def admin_user(db: object) -> object:
    return User.objects.create_user(username="admin", password="pw")


@pytest.fixture
def member_user(db: object) -> object:
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def viewer_user(db: object) -> object:
    return User.objects.create_user(username="viewer", password="pw")


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def owner_client(owner_user: object) -> APIClient:
    return _client(owner_user)


@pytest.fixture
def admin_client(admin_user: object) -> APIClient:
    return _client(admin_user)


@pytest.fixture
def member_client(member_user: object) -> APIClient:
    return _client(member_user)


@pytest.fixture
def viewer_client(viewer_user: object) -> APIClient:
    return _client(viewer_user)


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Alpha", start_date=date(2026, 4, 1), calendar=calendar)


@pytest.fixture
def memberships(
    project: Project,
    owner_user: object,
    admin_user: object,
    member_user: object,
    viewer_user: object,
) -> None:
    ProjectMembership.objects.create(project=project, user=owner_user, role=Role.OWNER)
    ProjectMembership.objects.create(project=project, user=admin_user, role=Role.ADMIN)
    ProjectMembership.objects.create(project=project, user=member_user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=project, user=viewer_user, role=Role.VIEWER)


@pytest.fixture
def label(project: Project, owner_user: object) -> Label:
    return Label.objects.create(
        project=project, name="tech-debt", color=LabelColor.AMBER, created_by=owner_user
    )


@pytest.fixture
def member_task(project: Project, member_user: object) -> Task:
    # Assigned to the member so IsProjectMemberWriteOrOwn lets them label it.
    return Task.objects.create(
        project=project, name="Refactor auth", duration=5, assignee=member_user
    )


def _no_broadcast() -> object:
    # Label writes broadcast board/task events; patch the emitter so tests don't
    # need a live channel layer (best-effort, ADR-0152 — self-heals via sync).
    return patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")


# ---------------------------------------------------------------------------
# Catalog CRUD RBAC matrix
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestLabelCatalogCrud:
    def test_member_can_create_label(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        with _no_broadcast():
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/labels/",
                {"name": "needs-design", "color": "purple"},
                format="json",
            )
        assert r.status_code == 201, r.data
        assert r.data["name"] == "needs-design"
        assert r.data["color"] == "purple"
        # Auto-assigned to the end of the palette order.
        assert r.data["position"] == 1

    def test_viewer_cannot_create_label(
        self, viewer_client: APIClient, project: Project, memberships: None
    ) -> None:
        r = viewer_client.post(
            f"/api/v1/projects/{project.pk}/labels/",
            {"name": "blocked", "color": "rose"},
            format="json",
        )
        assert r.status_code == 403

    def test_member_cannot_edit_label(
        self, member_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        # Renaming a shared label changes everyone's board — admin-gated.
        r = member_client.patch(
            f"/api/v1/projects/{project.pk}/labels/{label.pk}/",
            {"name": "renamed"},
            format="json",
        )
        assert r.status_code == 403

    def test_admin_can_edit_label(
        self, admin_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        with _no_broadcast():
            r = admin_client.patch(
                f"/api/v1/projects/{project.pk}/labels/{label.pk}/",
                {"name": "debt", "color": "slate"},
                format="json",
            )
        assert r.status_code == 200, r.data
        label.refresh_from_db()
        assert label.name == "debt"
        assert label.color == LabelColor.SLATE

    def test_member_cannot_delete_label(
        self, member_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        r = member_client.delete(f"/api/v1/projects/{project.pk}/labels/{label.pk}/")
        assert r.status_code == 403

    def test_admin_delete_soft_deletes_and_detaches(
        self,
        admin_client: APIClient,
        project: Project,
        label: Label,
        member_task: Task,
        memberships: None,
    ) -> None:
        TaskLabel.objects.create(task=member_task, label=label)
        with _no_broadcast():
            r = admin_client.delete(f"/api/v1/projects/{project.pk}/labels/{label.pk}/")
        assert r.status_code == 204
        label.refresh_from_db()
        assert label.is_deleted is True
        # The through-rows are hard-deleted so the label stops rendering as a pill.
        assert not TaskLabel.objects.filter(label=label).exists()

    def test_recreate_name_of_soft_deleted_label_succeeds(
        self, admin_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        """#3437: a tombstone must not keep owning its (project, name) slot."""
        with _no_broadcast():
            assert (
                admin_client.delete(f"/api/v1/projects/{project.pk}/labels/{label.pk}/").status_code
                == 204
            )
            r = admin_client.post(
                f"/api/v1/projects/{project.pk}/labels/", {"name": label.name}, format="json"
            )
        assert r.status_code == 201, r.content
        assert Label.objects.filter(project=project, name=label.name, is_deleted=False).count() == 1
        assert Label.objects.filter(project=project, name=label.name, is_deleted=True).count() == 1

    def test_live_duplicate_name_still_refused(
        self, admin_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        with _no_broadcast():
            r = admin_client.post(
                f"/api/v1/projects/{project.pk}/labels/", {"name": label.name}, format="json"
            )
        assert r.status_code == 400

    def test_duplicate_name_case_insensitive_rejected(
        self, member_client: APIClient, project: Project, label: Label, memberships: None
    ) -> None:
        with _no_broadcast():
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/labels/",
                {"name": "TECH-DEBT", "color": "blue"},
                format="json",
            )
        assert r.status_code == 400
        assert "name" in r.data

    def test_invalid_color_rejected(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        r = member_client.post(
            f"/api/v1/projects/{project.pk}/labels/",
            {"name": "weird", "color": "#ff00ff"},
            format="json",
        )
        assert r.status_code == 400
        assert "color" in r.data

    def test_soft_cap_enforced(
        self,
        member_client: APIClient,
        project: Project,
        memberships: None,
        settings: object,
    ) -> None:
        settings.TRUEPPM_LABEL_SOFT_CAP = 1
        Label.objects.create(project=project, name="first", color=LabelColor.TEAL)
        with _no_broadcast():
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/labels/",
                {"name": "second", "color": "green"},
                format="json",
            )
        assert r.status_code == 400
        assert "limit" in str(r.data).lower()

    def test_list_ordered_by_position(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        Label.objects.create(project=project, name="b", color=LabelColor.BLUE, position=2)
        Label.objects.create(project=project, name="a", color=LabelColor.CYAN, position=1)
        r = member_client.get(f"/api/v1/projects/{project.pk}/labels/")
        assert r.status_code == 200
        names = [row["name"] for row in r.data["results"]]
        assert names == ["a", "b"]

    def test_list_annotates_task_count_excluding_deleted(
        self,
        member_client: APIClient,
        project: Project,
        label: Label,
        member_user: object,
        memberships: None,
    ) -> None:
        # Three tasks carry the label; one is soft-deleted and must not be counted.
        for i in range(3):
            t = Task.objects.create(project=project, name=f"t{i}", duration=1)
            TaskLabel.objects.create(task=t, label=label)
        deleted = Task.objects.create(project=project, name="gone", duration=1, is_deleted=True)
        TaskLabel.objects.create(task=deleted, label=label)
        # A second, unused label reports zero.
        empty = Label.objects.create(project=project, name="unused", color=LabelColor.BLUE)

        r = member_client.get(f"/api/v1/projects/{project.pk}/labels/")
        assert r.status_code == 200
        counts = {row["id"]: row["task_count"] for row in r.data["results"]}
        assert counts[str(label.pk)] == 3
        assert counts[str(empty.pk)] == 0

    def test_task_count_is_read_only_on_create(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        # A client-supplied task_count is ignored; the response reflects the (zero) annotation.
        with _no_broadcast():
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/labels/",
                {"name": "fresh", "color": LabelColor.BLUE, "task_count": 99},
                format="json",
            )
        assert r.status_code == 201
        assert r.data["task_count"] == 0


# ---------------------------------------------------------------------------
# Assignment: idempotent attach / detach
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestLabelAssignment:
    def _attach_url(self, project: Project, task: Task) -> str:
        return f"/api/v1/projects/{project.pk}/tasks/{task.pk}/labels/"

    def test_member_attach_own_task_bumps_version(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        before = member_task.server_version
        with _no_broadcast():
            r = member_client.post(
                self._attach_url(project, member_task),
                {"label_id": str(label.pk)},
                format="json",
            )
        assert r.status_code == 200, r.data
        assert [row["id"] for row in r.data] == [str(label.pk)]
        assert TaskLabel.objects.filter(task=member_task, label=label).exists()
        member_task.refresh_from_db()
        assert member_task.server_version > before

    def test_attach_is_idempotent(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        url = self._attach_url(project, member_task)
        with _no_broadcast():
            member_client.post(url, {"label_id": str(label.pk)}, format="json")
            member_task.refresh_from_db()
            after_first = member_task.server_version
            r2 = member_client.post(url, {"label_id": str(label.pk)}, format="json")
        assert r2.status_code == 200
        # Exactly one through-row; a re-attach is a no-op that does not churn version.
        assert TaskLabel.objects.filter(task=member_task, label=label).count() == 1
        member_task.refresh_from_db()
        assert member_task.server_version == after_first

    def test_detach_is_idempotent(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        TaskLabel.objects.create(task=member_task, label=label)
        url = f"/api/v1/projects/{project.pk}/tasks/{member_task.pk}/labels/{label.pk}/"
        with _no_broadcast():
            r1 = member_client.delete(url)
            r2 = member_client.delete(url)  # already gone
        assert r1.status_code == 204
        assert r2.status_code == 204
        assert not TaskLabel.objects.filter(task=member_task, label=label).exists()

    def test_cross_project_label_is_idor_guarded(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        memberships: None,
        calendar: Calendar,
    ) -> None:
        other = Project.objects.create(name="Beta", start_date=date(2026, 4, 1), calendar=calendar)
        foreign_label = Label.objects.create(project=other, name="x", color=LabelColor.ROSE)
        with _no_broadcast():
            r = member_client.post(
                self._attach_url(project, member_task),
                {"label_id": str(foreign_label.pk)},
                format="json",
            )
        assert r.status_code == 404
        assert not TaskLabel.objects.filter(task=member_task, label=foreign_label).exists()

    def test_viewer_cannot_attach(
        self,
        viewer_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        # Stays 403 after #3657 made the lookup membership-scoped, and that is the
        # point: a Viewer IS a member, so their task resolves and only the role check
        # refuses them. The 404 collapse is for callers with no membership at all.
        r = viewer_client.post(
            self._attach_url(project, member_task),
            {"label_id": str(label.pk)},
            format="json",
        )
        assert r.status_code == 403

    def test_member_cannot_attach_to_unassigned_task(
        self,
        member_client: APIClient,
        project: Project,
        label: Label,
        memberships: None,
    ) -> None:
        # Not assigned to the member → can_user_edit_task is False → 403.
        foreign_task = Task.objects.create(project=project, name="Someone else's", duration=3)
        r = member_client.post(
            self._attach_url(project, foreign_task),
            {"label_id": str(label.pk)},
            format="json",
        )
        assert r.status_code == 403

    def test_non_member_cannot_distinguish_a_real_task_from_a_fake_one(
        self,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        """The two refusals must be byte-identical, not merely both 4xx (#3657).

        Asserting ``== 404`` twice would still pass if the bodies differed, and a body
        that differs is an oracle just as much as a status that does. So the whole
        observable response — status, rendered content, and content type — is compared
        between an id that exists in this project and one that does not.
        """
        stranger = User.objects.create_user(username="stranger", password="pw")
        client = _client(stranger)
        real = self._attach_url(project, member_task)
        fake = f"/api/v1/projects/{project.pk}/tasks/{uuid.uuid4()}/labels/"

        with _no_broadcast():
            r_real = client.post(real, {"label_id": str(label.pk)}, format="json")
            r_fake = client.post(fake, {"label_id": str(label.pk)}, format="json")

        assert r_real.status_code == 404, r_real.content
        assert (r_real.status_code, r_real.content, r_real["Content-Type"]) == (
            r_fake.status_code,
            r_fake.content,
            r_fake["Content-Type"],
        )
        # The refusal is also a real refusal, not just an indistinguishable one.
        assert not TaskLabel.objects.filter(task=member_task, label=label).exists()

    def test_non_member_detach_is_404_for_real_and_fake_task_alike(
        self,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        """DELETE shares ``_get_task`` but not the POST body path — assert it too.

        A new refusal shape only fails the call sites a test covers; the detach route
        is a second call site of the same helper and would otherwise go unasserted.
        """
        TaskLabel.objects.create(task=member_task, label=label)
        stranger = User.objects.create_user(username="stranger-del", password="pw")
        client = _client(stranger)

        with _no_broadcast():
            r_real = client.delete(f"{self._attach_url(project, member_task)}{label.pk}/")
            r_fake = client.delete(
                f"/api/v1/projects/{project.pk}/tasks/{uuid.uuid4()}/labels/{label.pk}/"
            )

        assert r_real.status_code == 404, r_real.content
        assert (r_real.status_code, r_real.content) == (r_fake.status_code, r_fake.content)
        assert TaskLabel.objects.filter(task=member_task, label=label).exists()

    def test_revoked_member_is_treated_as_a_non_member(
        self,
        member_client: APIClient,
        member_user: object,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        """A soft-deleted membership must not resolve the task (the #3411 defect class).

        ``uniq_project_membership_project_user`` is unconditional, so revoking leaves the
        row in place with ``is_deleted=True``. A membership join that omits the
        soft-delete floor would still match it and hand a revoked user their old access.
        """
        ProjectMembership.objects.filter(project=project, user=member_user).update(is_deleted=True)

        with _no_broadcast():
            r = member_client.post(
                self._attach_url(project, member_task),
                {"label_id": str(label.pk)},
                format="json",
            )

        assert r.status_code == 404, r.content
        assert not TaskLabel.objects.filter(task=member_task, label=label).exists()

    def test_task_from_another_project_is_404_even_for_a_member_of_the_url_project(
        self,
        member_client: APIClient,
        member_user: object,
        project: Project,
        label: Label,
        memberships: None,
        calendar: Calendar,
    ) -> None:
        """Asserts the ``project_id=project_pk`` clause specifically (security-review #3657).

        The membership join alone would pass this: the caller IS a live member of
        ``other``. Only the project-scoping term rejects a real task id borrowed from a
        project other than the one named in the URL — the cross-project IDOR guard the
        pre-#3657 code already had and the rewrite must not have dropped.
        """
        other = Project.objects.create(name="Beta", start_date=date(2026, 4, 1), calendar=calendar)
        ProjectMembership.objects.create(project=other, user=member_user, role=Role.MEMBER)
        foreign_task = Task.objects.create(
            project=other, name="Beta's task", duration=3, assignee=member_user
        )

        with _no_broadcast():
            r = member_client.post(
                f"/api/v1/projects/{project.pk}/tasks/{foreign_task.pk}/labels/",
                {"label_id": str(label.pk)},
                format="json",
            )

        assert r.status_code == 404, r.content
        assert not TaskLabel.objects.filter(task=foreign_task, label=label).exists()

    def test_trashed_project_is_404_for_a_still_live_member(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        """A behavior change worth naming explicitly (regression-check #3657).

        ``VersionedModel.soft_delete()`` does not cascade to memberships — they
        survive a trashed project by design — and ``IsProjectNotArchived`` checks
        *archived*, not *deleted*. So before this fix a member of a **trashed**
        project could still write a label (the old lookup had no
        ``project__is_deleted`` term); the membership-scoped helper adds one, and
        that same member now gets 404. Intentional, and asserted here rather than
        left as an untested side effect of the rewrite.
        """
        project.soft_delete()

        with _no_broadcast():
            r = member_client.post(
                self._attach_url(project, member_task),
                {"label_id": str(label.pk)},
                format="json",
            )

        assert r.status_code == 404, r.content
        assert not TaskLabel.objects.filter(task=member_task, label=label).exists()

    def test_attach_broadcasts_task_updated_labels(
        self,
        member_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
        django_capture_on_commit_callbacks: Any,
    ) -> None:
        # The broadcast is deferred to transaction.on_commit (ADR-0152); capture and
        # run the callbacks (the inner cm exits first, so the patch is still active)
        # so the assertion sees the emit under the test transaction.
        with (
            patch("trueppm_api.apps.sync.broadcast.broadcast_task_updated") as mock_broadcast,
            django_capture_on_commit_callbacks(execute=True),
        ):
            member_client.post(
                self._attach_url(project, member_task),
                {"label_id": str(label.pk)},
                format="json",
            )
        assert mock_broadcast.called
        _, kwargs = mock_broadcast.call_args
        assert kwargs["changed_fields"] == ["labels"]
        assert kwargs["task_id"] == str(member_task.pk)


# ---------------------------------------------------------------------------
# Nested pills on the task read + sync-delta wiring
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestLabelReadSurfaces:
    def test_task_serializer_includes_nested_labels(
        self,
        owner_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        TaskLabel.objects.create(task=member_task, label=label)
        r = owner_client.get(f"/api/v1/tasks/{member_task.pk}/")
        assert r.status_code == 200
        assert [pill["name"] for pill in r.data["labels"]] == ["tech-debt"]
        assert r.data["labels"][0]["color"] == "amber"

    def test_sync_delta_includes_labels_and_label_ids(
        self,
        owner_client: APIClient,
        project: Project,
        member_task: Task,
        label: Label,
        memberships: None,
    ) -> None:
        # Attach so the task's server_version bumps and the join is reflected.
        member_task.labels.add(label)
        member_task.save(known_exists=True, update_fields=["server_version"])
        r = owner_client.get(f"/api/v1/projects/{project.pk}/sync/?since=0")
        assert r.status_code == 200
        changes = r.data["changes"]
        # The label catalog syncs as its own collection. With since=0 the rows land
        # in the "updated" bucket (WatermelonDB merges created + updated identically).
        assert "labels" in changes
        label_rows = changes["labels"]["created"] + changes["labels"]["updated"]
        label_ids = {row["id"] for row in label_rows}
        assert str(label.pk) in label_ids
        # The assignment rides the task payload's label_ids array.
        task_rows = changes["tasks"]["created"] + changes["tasks"].get("updated", [])
        target = next(row for row in task_rows if row["id"] == str(member_task.pk))
        assert str(label.pk) in target["label_ids"]


# ---------------------------------------------------------------------------
# ?labels= filter on the task list endpoint (#2331)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestTaskLabelFilter:
    """The ``?labels=<id>[,<id>…]`` filter on ``GET /api/v1/tasks/`` (#2331).

    OR semantics (any of the given labels), de-duplicated, project-scoped by
    construction, and a clean 400 on a malformed UUID.
    """

    @staticmethod
    def _ids(res: Any) -> set[str]:
        return {str(row["id"]) for row in res.data["results"]}

    @pytest.fixture
    def scenario(self, project: Project, owner_user: object, memberships: None) -> dict[str, Any]:
        label_a = Label.objects.create(
            project=project, name="alpha", color=LabelColor.TEAL, created_by=owner_user
        )
        label_b = Label.objects.create(
            project=project, name="beta", color=LabelColor.SLATE, created_by=owner_user
        )
        t_a = Task.objects.create(project=project, name="A task", duration=1)
        t_b = Task.objects.create(project=project, name="B task", duration=1)
        t_ab = Task.objects.create(project=project, name="AB task", duration=1)
        t_none = Task.objects.create(project=project, name="Unlabeled", duration=1)
        TaskLabel.objects.create(task=t_a, label=label_a)
        TaskLabel.objects.create(task=t_b, label=label_b)
        TaskLabel.objects.create(task=t_ab, label=label_a)
        TaskLabel.objects.create(task=t_ab, label=label_b)
        return {
            "label_a": label_a,
            "label_b": label_b,
            "t_a": t_a,
            "t_b": t_b,
            "t_ab": t_ab,
            "t_none": t_none,
        }

    def test_filter_uses_exists_not_distinct(self, scenario: dict[str, Any]) -> None:
        """#4608: ``Exists`` subquery, no DISTINCT, and the two-label task is one row."""
        from trueppm_api.apps.projects.task_filters import _by_label

        ids = f"{scenario['label_a'].pk},{scenario['label_b'].pk}"
        qs = _by_label(Task.objects.all(), {"labels": ids}, SimpleNamespace(user=None, auth=None))

        assert qs.query.distinct is False
        where = str(qs.query).split(" WHERE ", 1)[1]
        assert "EXISTS(" in where.replace("EXISTS (", "EXISTS(")
        got = list(qs.values_list("pk", flat=True))
        assert len(got) == len(set(got))
        assert set(got) == {scenario["t_a"].pk, scenario["t_b"].pk, scenario["t_ab"].pk}

    def test_single_label_returns_only_its_tasks(
        self, member_client: APIClient, project: Project, scenario: dict[str, Any]
    ) -> None:
        res = member_client.get(
            f"/api/v1/tasks/?project={project.pk}&labels={scenario['label_a'].pk}"
        )
        assert res.status_code == 200, res.data
        assert self._ids(res) == {str(scenario["t_a"].pk), str(scenario["t_ab"].pk)}

    def test_multiple_labels_are_or_and_deduplicated(
        self, member_client: APIClient, project: Project, scenario: dict[str, Any]
    ) -> None:
        res = member_client.get(
            f"/api/v1/tasks/?project={project.pk}"
            f"&labels={scenario['label_a'].pk},{scenario['label_b'].pk}"
        )
        assert res.status_code == 200, res.data
        ids = [str(row["id"]) for row in res.data["results"]]
        # OR across labels…
        assert set(ids) == {
            str(scenario["t_a"].pk),
            str(scenario["t_b"].pk),
            str(scenario["t_ab"].pk),
        }
        # …and the two-label task appears exactly once (distinct collapses the join).
        assert ids.count(str(scenario["t_ab"].pk)) == 1

    def test_unlabeled_task_is_excluded(
        self, member_client: APIClient, project: Project, scenario: dict[str, Any]
    ) -> None:
        res = member_client.get(
            f"/api/v1/tasks/?project={project.pk}&labels={scenario['label_a'].pk}"
        )
        assert str(scenario["t_none"].pk) not in self._ids(res)

    def test_malformed_uuid_returns_400(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        res = member_client.get(f"/api/v1/tasks/?project={project.pk}&labels=not-a-uuid")
        assert res.status_code == 400, res.data
        assert "labels" in res.data

    def test_no_labels_param_returns_all_tasks(
        self, member_client: APIClient, project: Project, scenario: dict[str, Any]
    ) -> None:
        res = member_client.get(f"/api/v1/tasks/?project={project.pk}")
        assert res.status_code == 200
        # All four scenario tasks present when the filter is absent.
        assert self._ids(res) >= {
            str(scenario["t_a"].pk),
            str(scenario["t_b"].pk),
            str(scenario["t_ab"].pk),
            str(scenario["t_none"].pk),
        }

    def test_foreign_label_id_leaks_nothing(
        self,
        member_client: APIClient,
        project: Project,
        calendar: Calendar,
        owner_user: object,
        scenario: dict[str, Any],
    ) -> None:
        # A label on a DIFFERENT project the member is not part of. Filtering by
        # its id returns nothing — no cross-project leak (labels are project-scoped
        # and the queryset is already membership-bounded).
        other = Project.objects.create(name="Other", start_date=date(2026, 4, 1), calendar=calendar)
        foreign_label = Label.objects.create(
            project=other, name="secret", color=LabelColor.TEAL, created_by=owner_user
        )
        foreign_task = Task.objects.create(project=other, name="Hidden", duration=1)
        TaskLabel.objects.create(task=foreign_task, label=foreign_label)
        res = member_client.get(f"/api/v1/tasks/?labels={foreign_label.pk}")
        assert res.status_code == 200, res.data
        assert str(foreign_task.pk) not in self._ids(res)


# ---------------------------------------------------------------------------
# Copy labels from another project (#3802)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestLabelCopy:
    @pytest.fixture
    def source(self, calendar: Calendar, member_user: object) -> Project:
        source = Project.objects.create(name="Beta", start_date=date(2026, 4, 1), calendar=calendar)
        ProjectMembership.objects.create(project=source, user=member_user, role=Role.VIEWER)
        Label.objects.create(project=source, name="Bug", color=LabelColor.TEAL, position=1)
        Label.objects.create(project=source, name="Tech-Debt", color=LabelColor.GREEN, position=2)
        Label.objects.create(project=source, name="ux", color=LabelColor.PURPLE, position=3)
        return source

    def _copy(self, client: APIClient, project: Project, source_id: object) -> object:
        return client.post(
            f"/api/v1/projects/{project.pk}/labels/copy/",
            {"source_project_id": str(source_id)},
            format="json",
        )

    def test_copies_skipping_existing_names_and_keeps_sync_fields(
        self,
        member_client: APIClient,
        project: Project,
        memberships: None,
        label: Label,
        source: Project,
        django_capture_on_commit_callbacks: object,
    ) -> None:
        with _no_broadcast() as broadcast, django_capture_on_commit_callbacks(execute=True):
            r = self._copy(member_client, project, source.pk)
        assert r.status_code == 200, r.data
        assert [c["name"] for c in r.data["created"]] == ["Bug", "ux"]
        assert r.data["skipped_existing"] == ["Tech-Debt"]
        assert r.data["skipped_over_limit"] == []
        rows = list(Label.objects.filter(project=project, is_deleted=False).order_by("position"))
        assert [(x.name, x.color) for x in rows[1:]] == [("Bug", "teal"), ("ux", "purple")]
        assert all(x.server_version > 0 and x.sync_seq for x in rows[1:])
        assert [c.args[:2] for c in broadcast.call_args_list] == [
            (str(project.pk), "label_created")
        ] * 2
        # The source is untouched.
        assert Label.objects.filter(project=source).count() == 3

    def test_stops_at_soft_cap(
        self,
        member_client: APIClient,
        project: Project,
        memberships: None,
        source: Project,
        settings: object,
    ) -> None:
        settings.TRUEPPM_LABEL_SOFT_CAP = 2
        with _no_broadcast():
            r = self._copy(member_client, project, source.pk)
        assert r.status_code == 200, r.data
        assert [c["name"] for c in r.data["created"]] == ["Bug", "Tech-Debt"]
        assert r.data["skipped_over_limit"] == ["ux"]
        assert Label.objects.filter(project=project, is_deleted=False).count() == 2

    def test_viewer_on_target_is_refused(
        self,
        viewer_client: APIClient,
        viewer_user: object,
        project: Project,
        memberships: None,
        source: Project,
    ) -> None:
        ProjectMembership.objects.create(project=source, user=viewer_user, role=Role.ADMIN)
        assert self._copy(viewer_client, project, source.pk).status_code == 403
        assert not Label.objects.filter(project=project).exists()

    def test_non_member_source_is_indistinguishable_from_missing(
        self,
        admin_client: APIClient,
        project: Project,
        memberships: None,
        source: Project,
    ) -> None:
        hidden = self._copy(admin_client, project, source.pk)
        missing = self._copy(admin_client, project, "00000000-0000-0000-0000-000000000000")
        assert hidden.status_code == missing.status_code == 404
        assert hidden.data == missing.data
        assert not Label.objects.filter(project=project).exists()

    def test_revoked_source_membership_is_404(
        self,
        member_client: APIClient,
        member_user: object,
        project: Project,
        memberships: None,
        source: Project,
    ) -> None:
        ProjectMembership.objects.filter(project=source, user=member_user).update(is_deleted=True)
        assert self._copy(member_client, project, source.pk).status_code == 404

    def test_malformed_source_is_400(
        self, member_client: APIClient, project: Project, memberships: None
    ) -> None:
        assert self._copy(member_client, project, "nope").status_code == 400
