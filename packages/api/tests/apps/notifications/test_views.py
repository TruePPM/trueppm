"""Tests for NotificationViewSet + NotificationPreferenceViewSet (ADR-0075)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    DEFAULT_PREFERENCES,
    Mention,
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
)
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskComment

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Alpha", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def alice(db: object) -> object:
    return User.objects.create_user(username="alice", password="pw")


@pytest.fixture
def bob(db: object) -> object:
    return User.objects.create_user(username="bob", password="pw")


@pytest.fixture
def memberships(project: Project, alice: object, bob: object) -> dict[str, ProjectMembership]:
    return {
        "alice": ProjectMembership.objects.create(project=project, user=alice, role=Role.MEMBER),
        "bob": ProjectMembership.objects.create(project=project, user=bob, role=Role.MEMBER),
    }


@pytest.fixture
def alice_client(alice: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=alice)
    return c


@pytest.fixture
def bob_client(bob: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=bob)
    return c


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="T", duration=1)


@pytest.fixture
def comment(task: Task, bob: object) -> TaskComment:
    return TaskComment.objects.create(task=task, author=bob, body="hello")


@pytest.fixture
def alice_notifications(
    alice: object,
    bob: object,
    comment: TaskComment,
    project: Project,
    memberships: dict[str, ProjectMembership],
) -> list[Notification]:
    """Three notifications addressed to alice — used for list/filter tests."""
    out: list[Notification] = []
    for _ in range(3):
        m = Mention.objects.create(
            mentioner=bob,
            mentioned_user=alice,
            task_comment=comment,
            project=project,
        )
        out.append(Notification.objects.create(recipient=alice, mention=m, project=project))
    return out


# ---------------------------------------------------------------------------
# NotificationViewSet — list / retrieve
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestNotificationList:
    def test_unauthenticated_blocked(self) -> None:
        r = APIClient().get("/api/v1/me/notifications/")
        assert r.status_code in (401, 403)

    def test_returns_only_own_notifications(
        self,
        alice_client: APIClient,
        alice: object,
        bob: object,
        comment: TaskComment,
        project: Project,
        alice_notifications: list[Notification],
    ) -> None:
        # Add a notification addressed to bob — alice must not see it.
        m = Mention.objects.create(
            mentioner=alice,
            mentioned_user=bob,
            task_comment=comment,
            project=project,
        )
        Notification.objects.create(recipient=bob, mention=m, project=project)

        r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        recipients = {n["recipient"] for n in r.data["results"]}
        assert recipients == {alice.pk}  # type: ignore[attr-defined]
        assert len(r.data["results"]) == 3

    def test_unread_only_filter(
        self, alice_client: APIClient, alice_notifications: list[Notification]
    ) -> None:
        # Mark one as read
        n = alice_notifications[0]
        n.is_read = True
        n.save(update_fields=["is_read"])
        r = alice_client.get("/api/v1/me/notifications/?unread_only=true")
        assert r.status_code == 200
        assert len(r.data["results"]) == 2

    def test_archived_filter(
        self, alice_client: APIClient, alice_notifications: list[Notification]
    ) -> None:
        n = alice_notifications[0]
        n.is_archived = True
        n.save(update_fields=["is_archived"])
        # Default list excludes archived
        r = alice_client.get("/api/v1/me/notifications/")
        assert len(r.data["results"]) == 2
        # archived=true returns only archived rows
        r2 = alice_client.get("/api/v1/me/notifications/?archived=true")
        assert len(r2.data["results"]) == 1


# ---------------------------------------------------------------------------
# NotificationViewSet — patch / mark-all-read
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestNotificationUpdate:
    def test_patch_marks_read_and_stamps_read_at(
        self, alice_client: APIClient, alice_notifications: list[Notification]
    ) -> None:
        n = alice_notifications[0]
        r = alice_client.patch(
            f"/api/v1/me/notifications/{n.pk}/",
            {"is_read": True},
            format="json",
        )
        assert r.status_code == 200
        n.refresh_from_db()
        assert n.is_read is True
        assert n.read_at is not None

    def test_patch_does_not_reset_read_at_on_idempotent_reread(
        self, alice_client: APIClient, alice_notifications: list[Notification]
    ) -> None:
        n = alice_notifications[0]
        alice_client.patch(f"/api/v1/me/notifications/{n.pk}/", {"is_read": True}, format="json")
        n.refresh_from_db()
        first_read_at = n.read_at
        # Another PATCH with is_read=True must not bump read_at
        alice_client.patch(f"/api/v1/me/notifications/{n.pk}/", {"is_read": True}, format="json")
        n.refresh_from_db()
        assert n.read_at == first_read_at

    def test_cannot_patch_another_users_notification(
        self,
        bob_client: APIClient,
        alice_notifications: list[Notification],
    ) -> None:
        n = alice_notifications[0]
        r = bob_client.patch(
            f"/api/v1/me/notifications/{n.pk}/",
            {"is_read": True},
            format="json",
        )
        assert r.status_code == 404  # queryset is recipient-scoped, so not found

    def test_mark_all_read(
        self, alice_client: APIClient, alice_notifications: list[Notification]
    ) -> None:
        r = alice_client.post("/api/v1/me/notifications/mark-all-read/")
        assert r.status_code == 200
        assert r.data["updated"] == 3
        recipient_id = alice_notifications[0].recipient_id
        read_count = Notification.objects.filter(recipient=recipient_id, is_read=True).count()
        assert read_count == 3


# ---------------------------------------------------------------------------
# NotificationViewSet — revoked-member content redaction (#3510)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestNotificationRevokedMemberRedaction:
    """A member removed from a project must stop seeing that project/task named
    in their own notification history — subject/body/project, not just snippet.
    """

    @pytest.fixture
    def alice_event_notification(self, alice: object, project: Project, task: Task) -> Notification:
        return Notification.objects.create(
            recipient=alice,
            event_type="task.assigned",
            subject=f'Assigned: "{task.name}"',
            body=f'You were assigned "{task.name}" on {project.name}.',
            project=project,
            task=task,
        )

    @pytest.fixture
    def bob_event_notification(self, bob: object, project: Project, task: Task) -> Notification:
        return Notification.objects.create(
            recipient=bob,
            event_type="task.assigned",
            subject=f'Assigned: "{task.name}"',
            body=f'You were assigned "{task.name}" on {project.name}.',
            project=project,
            task=task,
        )

    def test_list_redacts_content_after_membership_revoked(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_event_notification: Notification,
    ) -> None:
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        row = next(n for n in r.data["results"] if n["id"] == str(alice_event_notification.id))
        assert row["subject"] == ""
        assert row["body"] == ""
        assert row["project"] is None
        # The row itself is still delivered — revoking membership does not erase
        # the fact that a notification was sent, only the project/task it named.
        assert row["event_type"] == "task.assigned"

    def test_retrieve_redacts_content_after_membership_revoked(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_event_notification: Notification,
    ) -> None:
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = alice_client.get(f"/api/v1/me/notifications/{alice_event_notification.pk}/")
        assert r.status_code == 200
        assert r.data["subject"] == ""
        assert r.data["body"] == ""
        assert r.data["project"] is None

    def test_patch_response_redacts_content_after_membership_revoked(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_event_notification: Notification,
    ) -> None:
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = alice_client.patch(
            f"/api/v1/me/notifications/{alice_event_notification.pk}/",
            {"is_read": True},
            format="json",
        )
        assert r.status_code == 200
        assert r.data["is_read"] is True
        assert r.data["subject"] == ""
        assert r.data["body"] == ""
        assert r.data["project"] is None

    def test_snooze_response_redacts_content_after_membership_revoked(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_event_notification: Notification,
    ) -> None:
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = alice_client.post(
            f"/api/v1/me/notifications/{alice_event_notification.pk}/snooze/",
            {"preset": "1h"},
            format="json",
        )
        assert r.status_code == 200
        assert r.data["snoozed_until"] is not None
        assert r.data["subject"] == ""
        assert r.data["body"] == ""
        assert r.data["project"] is None

    def test_idempotency_key_replay_does_not_bypass_redaction(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_event_notification: Notification,
    ) -> None:
        # Security review on #3510: IdempotencyMixin's replay path returns a
        # PAST response body verbatim, bypassing to_representation entirely. If
        # alice still had access when she first read this row, a client-chosen
        # Idempotency-Key would let her replay that unredacted response forever
        # — a complete, self-service defeat of the redaction this MR adds.
        # NotificationViewSet is now `idempotency_exempt = True`, so the header
        # is a no-op and every request re-runs the view (and re-redacts).
        key = "11111111-2222-3333-4444-555555555555"
        first = alice_client.patch(
            f"/api/v1/me/notifications/{alice_event_notification.pk}/",
            {"is_read": True},
            format="json",
            HTTP_IDEMPOTENCY_KEY=key,
        )
        assert first.status_code == 200
        assert first.data["subject"] != ""  # still a live member — unredacted
        assert first.data["task_id"] is not None

        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        # Same key, same body — if idempotency replay were live this would
        # return the FIRST (unredacted) response verbatim instead of re-running.
        second = alice_client.patch(
            f"/api/v1/me/notifications/{alice_event_notification.pk}/",
            {"is_read": True},
            format="json",
            HTTP_IDEMPOTENCY_KEY=key,
        )
        assert second.status_code == 200
        assert "Idempotent-Replay" not in second
        assert second.data["subject"] == ""
        assert second.data["body"] == ""
        assert second.data["project"] is None
        # #3674 widened the redaction set; the exemption has to cover the new
        # fields too, or the replay path becomes a bypass for exactly the object
        # references this branch removed.
        assert second.data["task_id"] is None

    def test_paired_control_live_member_notifications_unchanged(
        self,
        bob_client: APIClient,
        bob: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice: object,
        alice_event_notification: Notification,
        bob_event_notification: Notification,
    ) -> None:
        # Revoke alice (a different member) — bob's own membership and his own
        # notification content must be completely unaffected.
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = bob_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        row = next(n for n in r.data["results"] if n["id"] == str(bob_event_notification.id))
        assert row["subject"] == f'Assigned: "{bob_event_notification.task.name}"'
        assert row["body"] == (
            f'You were assigned "{bob_event_notification.task.name}" on {project.name}.'
        )
        assert row["project"] == project.id


# ---------------------------------------------------------------------------
# NotificationViewSet — object-reference redaction (#3674)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestNotificationObjectReferenceRedaction:
    """``task_id`` / ``mention.task_comment`` over the real request path.

    The serializer-level decision and its reasoning live in
    ``test_serializers.TestNotificationSerializerObjectReferenceRedaction``;
    these exercise it through the viewset, where the membership set comes from
    ``get_serializer_context`` rather than a hand-supplied context — including
    the query-count guard that the widened redaction added no per-row lookup.
    """

    def test_list_redacts_object_references_after_membership_revoked(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        task: Task,
        comment: TaskComment,
        memberships: dict[str, ProjectMembership],
        alice_notifications: list[Notification],
    ) -> None:
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        assert len(r.data["results"]) == 3
        for row in r.data["results"]:
            assert row["task_id"] is None
            assert row["mention"]["task_comment"] is None
            assert row["snippet"] == ""
            # Still legible as "bob pinged you" — the #514 promise.
            assert row["mention"]["mentioner"]["username"] == "bob"

    def test_live_member_still_sees_object_references(
        self,
        alice_client: APIClient,
        project: Project,
        task: Task,
        comment: TaskComment,
        memberships: dict[str, ProjectMembership],
        alice_notifications: list[Notification],
    ) -> None:
        r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        for row in r.data["results"]:
            assert row["task_id"] == str(task.pk)
            assert row["mention"]["task_comment"] == comment.pk

    def test_redaction_adds_no_per_row_query(
        self,
        alice_client: APIClient,
        alice: object,
        project: Project,
        memberships: dict[str, ProjectMembership],
        alice_notifications: list[Notification],
        comment: TaskComment,
        bob: object,
    ) -> None:
        # The gate is memoized on the serializer context (resolved once in
        # NotificationViewSet.get_serializer_context), so widening it from three
        # fields to five must not turn a paginated inbox into an N+1.
        #
        # Asserted as "same cost at 3 rows and at 8 rows" rather than against a
        # hard-coded number: a fixed count would fail on any unrelated query
        # added elsewhere in the view and say nothing about growth, which is the
        # only thing an N+1 claim is about.
        ProjectMembership.objects.filter(project=project, user=alice).update(is_deleted=True)

        with CaptureQueriesContext(connection) as small:
            r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        assert len(r.data["results"]) == 3

        for _ in range(5):
            m = Mention.objects.create(
                mentioner=bob, mentioned_user=alice, task_comment=comment, project=project
            )
            Notification.objects.create(recipient=alice, mention=m, project=project)

        with CaptureQueriesContext(connection) as large:
            r = alice_client.get("/api/v1/me/notifications/")
        assert r.status_code == 200
        assert len(r.data["results"]) == 8
        assert all(row["task_id"] is None for row in r.data["results"])

        assert len(large) == len(small)


# ---------------------------------------------------------------------------
# NotificationPreferenceViewSet
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestNotificationPreferences:
    def test_first_get_backfills_defaults(self, alice_client: APIClient, alice: object) -> None:
        assert NotificationPreference.objects.filter(user=alice).count() == 0
        r = alice_client.get("/api/v1/me/notification-preferences/")
        assert r.status_code == 200
        assert len(r.data["results"]) == len(DEFAULT_PREFERENCES) == r.data["count"]

    def test_patch_toggles_enabled(self, alice_client: APIClient, alice: object) -> None:
        # Backfill defaults
        alice_client.get("/api/v1/me/notification-preferences/")
        pref = NotificationPreference.objects.get(
            user=alice,
            event_type=NotificationEventType.MENTION_INDIVIDUAL,
            channel=NotificationChannel.EMAIL,
        )
        assert pref.enabled is False
        r = alice_client.patch(
            f"/api/v1/me/notification-preferences/{pref.pk}/",
            {"enabled": True},
            format="json",
        )
        assert r.status_code == 200
        pref.refresh_from_db()
        assert pref.enabled is True

    def test_cannot_patch_other_users_preference(
        self,
        bob_client: APIClient,
        alice_client: APIClient,
        alice: object,
    ) -> None:
        alice_client.get("/api/v1/me/notification-preferences/")
        pref = NotificationPreference.objects.filter(user=alice).first()
        assert pref is not None
        r = bob_client.patch(
            f"/api/v1/me/notification-preferences/{pref.pk}/",
            {"enabled": True},
            format="json",
        )
        assert r.status_code == 404

    def test_unauthenticated_blocked(self) -> None:
        r = APIClient().get("/api/v1/me/notification-preferences/")
        assert r.status_code in (401, 403)

    # -- apply-preset (#855) --------------------------------------------------

    def test_apply_signal_only_preset(self, alice_client: APIClient, alice: object) -> None:
        """signal_only keeps in-app ON for blocked + deadline-changed, all else OFF."""
        from trueppm_api.apps.notifications.models import (
            PROJECT_OPT_IN_EVENTS,
            SIGNAL_ONLY_EVENTS,
            UNMUTABLE_IN_APP_EVENTS,
        )

        r = alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "signal_only"},
            format="json",
        )
        assert r.status_code == 200, r.data
        for pref in NotificationPreference.objects.filter(user=alice):
            # The in-app cell of an unmutable event stays on in every preset (ADR-1485 D8).
            expected = pref.channel == NotificationChannel.IN_APP and (
                pref.event_type
                in SIGNAL_ONLY_EVENTS | UNMUTABLE_IN_APP_EVENTS | PROJECT_OPT_IN_EVENTS
            )
            assert pref.enabled is expected, (pref.event_type, pref.channel)

    def test_apply_everything_preset_restores_defaults(
        self, alice_client: APIClient, alice: object
    ) -> None:
        # First go signal-only, then restore everything.
        alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "signal_only"},
            format="json",
        )
        r = alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "everything"},
            format="json",
        )
        assert r.status_code == 200
        default_map = {(e, c): enabled for (e, c, enabled) in DEFAULT_PREFERENCES}
        for pref in NotificationPreference.objects.filter(user=alice):
            assert pref.enabled is default_map[(pref.event_type, pref.channel)]

    def test_apply_preset_rejects_unknown(self, alice_client: APIClient) -> None:
        r = alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "nope"},
            format="json",
        )
        assert r.status_code == 400

    @pytest.mark.parametrize("body", [["signal_only"], "signal_only", 42])
    def test_apply_preset_rejects_non_object_body(
        self, alice_client: APIClient, body: object
    ) -> None:
        """A non-object JSON body (list/str/scalar) has no ``.get`` — the view must
        treat it as a missing preset and return 400, not raise AttributeError → 500
        (#2126 class 2)."""
        r = alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            body,
            format="json",
        )
        assert r.status_code == 400

    def test_apply_preset_unauthenticated_blocked(self) -> None:
        r = APIClient().post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "signal_only"},
            format="json",
        )
        assert r.status_code in (401, 403)

    def test_apply_preset_is_atomic_bulk_update(
        self, alice_client: APIClient, alice: object
    ) -> None:
        """apply_preset wraps get_or_create + read + bulk_update in transaction.atomic()
        (perf-check finding #1316). Verify all rows are in their final state after the
        call (no partial writes observable between the steps)."""

        # Ensure rows exist before the call.
        alice_client.get("/api/v1/me/notification-preferences/")
        rows_before = NotificationPreference.objects.filter(user=alice).count()
        assert rows_before > 0

        # Apply signal_only — all rows should be in the expected final state.
        r = alice_client.post(
            "/api/v1/me/notification-preferences/apply-preset/",
            {"preset": "signal_only"},
            format="json",
        )
        assert r.status_code == 200

        # Database must reflect the preset consistently (no half-written rows).
        from trueppm_api.apps.notifications.models import (
            PROJECT_OPT_IN_EVENTS,
            SIGNAL_ONLY_EVENTS,
            UNMUTABLE_IN_APP_EVENTS,
        )

        for pref in NotificationPreference.objects.filter(user=alice):
            # The in-app cell of an unmutable event stays on in every preset (ADR-1485 D8).
            expected = pref.channel == NotificationChannel.IN_APP and (
                pref.event_type
                in SIGNAL_ONLY_EVENTS | UNMUTABLE_IN_APP_EVENTS | PROJECT_OPT_IN_EVENTS
            )
            assert pref.enabled is expected, (
                f"Row {pref.event_type}/{pref.channel} has unexpected enabled={pref.enabled}"
            )
