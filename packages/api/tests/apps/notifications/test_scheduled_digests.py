"""Tests for the scheduled program-health / overallocation digests (ADR-0663, #2407).

Covers the four things that can actually break this feature:

1. **Slot matching** — the sweep fires only in the recipient's own timezone-local
   weekday+hour, which is the whole reason it runs hourly.
2. **Opt-in** — both channels default OFF, so an untouched install sends nothing.
3. **Idempotency** — the ``(user, event_type, period_start)`` ledger makes a second
   sweep in the same hour (or the same week) a no-op.
4. **The honest empty state** — "nothing at risk" is a send, not a suppression.

Like ``test_stale_task_detection``, the sweep is exercised through
:func:`send_due_digests` with an injected clock rather than the Celery wrapper, so no
broker or Redis is in the loop.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import (
    ProgramMembership,
    ProjectMembership,
    Role,
)
from trueppm_api.apps.notifications import digests
from trueppm_api.apps.notifications.digests import (
    build_program_health_digest,
    build_resource_overallocation_digest,
    purge_old_digest_runs,
    resolve_user_timezone,
    send_due_digests,
    week_start_for,
)
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationDigestRun,
    NotificationEventType,
    NotificationPreference,
    UserNotificationSettings,
)
from trueppm_api.apps.projects.models import Calendar, Program, Project, Task, TaskStatus
from trueppm_api.apps.scheduling.models import MonteCarloRun

User = get_user_model()

HEALTH_EVENT = NotificationEventType.PROGRAM_HEALTH_DIGEST.value
OVERALLOC_EVENT = NotificationEventType.RESOURCE_OVERALLOCATION_DIGEST.value

# 2026-07-26 is a Sunday. weekday()==6, which is the model default.
SUNDAY_1700_UTC = datetime.datetime(2026, 7, 26, 17, 0, tzinfo=datetime.UTC)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Digest Standard")


@pytest.fixture
def janet(db: object) -> Any:
    return User.objects.create_user(username="digest_janet", password="pw", email="janet@x.io")


@pytest.fixture
def program(db: object) -> Program:
    return Program.objects.create(name="Apollo")


@pytest.fixture
def late_project(program: Program, calendar: Calendar) -> Project:
    """A project guaranteed to land in the ``critical`` schedule-health band.

    SPI = complete-by-today / planned-by-today. Three tasks were due well before
    today and none is complete, so SPI is 0 → ``critical``.
    """
    project = Project.objects.create(
        name="Lander",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
    )
    for i in range(3):
        Task.objects.create(
            project=project,
            name=f"Overdue {i}",
            early_finish=datetime.date(2026, 2, 1),
            status=TaskStatus.IN_PROGRESS,
        )
    return project


def _opt_in(user: Any, event_type: str, *, in_app: bool = True, email: bool = False) -> None:
    """Store explicit preference rows — the only way a digest ever sends."""
    NotificationPreference.objects.create(
        user=user, event_type=event_type, channel=NotificationChannel.IN_APP.value, enabled=in_app
    )
    NotificationPreference.objects.create(
        user=user, event_type=event_type, channel=NotificationChannel.EMAIL.value, enabled=email
    )


# ---------------------------------------------------------------------------
# Opt-in gate
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_no_digest_without_explicit_opt_in(janet: Any, program: Program, late_project: Project):
    """An untouched install sends nothing — both channels default OFF."""
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert not Notification.objects.filter(recipient=janet).exists()
    assert not NotificationDigestRun.objects.exists()


@pytest.mark.django_db
def test_digest_sends_when_opted_in(janet: Any, program: Program, late_project: Project):
    """An opted-in member on a critical program gets one inbox row naming it."""
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)
    _opt_in(janet, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1

    notif = Notification.objects.get(recipient=janet, event_type=HEALTH_EVENT)
    assert "Apollo" in notif.body
    # The contributing project is named, not just the program.
    assert "Lander" in notif.body
    # A digest is account-scoped — it spans the whole membership set.
    assert notif.project_id is None


@pytest.mark.django_db
def test_email_channel_opt_in_sets_email_pending(
    janet: Any, program: Program, late_project: Project
):
    """Opting into email marks the row for the existing outbox drain."""
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT, in_app=True, email=True)

    send_due_digests(now=SUNDAY_1700_UTC)

    assert Notification.objects.get(recipient=janet, event_type=HEALTH_EVENT).email_pending is True


# ---------------------------------------------------------------------------
# Slot matching
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_wrong_hour_does_not_send(janet: Any, program: Program, late_project: Project):
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    off_hour = SUNDAY_1700_UTC.replace(hour=16)
    assert send_due_digests(now=off_hour) == 0


@pytest.mark.django_db
def test_wrong_weekday_does_not_send(janet: Any, program: Program, late_project: Project):
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    # 2026-07-27 is the Monday after.
    monday = datetime.datetime(2026, 7, 27, 17, 0, tzinfo=datetime.UTC)
    assert send_due_digests(now=monday) == 0


@pytest.mark.django_db
def test_slot_is_evaluated_in_the_users_timezone(
    janet: Any, program: Program, late_project: Project
):
    """The whole reason the sweep runs hourly: the slot is the user's, not the cluster's.

    17:00 in New York is 21:00 UTC, so the UTC hour that fires is 21 — not 17.
    """
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)
    UserNotificationSettings.objects.create(
        user=janet, digest_weekday=6, digest_hour=17, digest_timezone="America/New_York"
    )

    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert send_due_digests(now=SUNDAY_1700_UTC.replace(hour=21)) == 1


@pytest.mark.django_db
def test_unknown_timezone_falls_back_to_server_timezone():
    """A stale tz key must degrade, not raise — one bad row can't break the sweep."""
    assert resolve_user_timezone("Mars/Olympus_Mons") is not None
    assert resolve_user_timezone("") is not None


# ---------------------------------------------------------------------------
# Idempotency
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_second_sweep_same_hour_is_a_noop(janet: Any, program: Program, late_project: Project):
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1
    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert Notification.objects.filter(recipient=janet, event_type=HEALTH_EVENT).count() == 1


@pytest.mark.django_db
def test_ledger_period_is_the_week_not_the_send_day(
    janet: Any, program: Program, late_project: Project
):
    """Changing the send day mid-week must not produce a second digest for that week.

    ``week_start_for`` anchors on Monday, so Sunday and the preceding Wednesday in
    the same ISO week share one ledger row.
    """
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)
    settings_row = UserNotificationSettings.objects.create(
        user=janet, digest_weekday=6, digest_hour=17
    )

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1

    # Move the slot to Wednesday of the SAME week (2026-07-22) and sweep again.
    settings_row.digest_weekday = 2
    settings_row.save(update_fields=["digest_weekday"])
    wednesday = datetime.datetime(2026, 7, 22, 17, 0, tzinfo=datetime.UTC)
    assert week_start_for(wednesday) == week_start_for(SUNDAY_1700_UTC)
    assert send_due_digests(now=wednesday) == 0


@pytest.mark.django_db
def test_next_week_sends_again(janet: Any, program: Program, late_project: Project):
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1
    next_sunday = SUNDAY_1700_UTC + datetime.timedelta(days=7)
    assert send_due_digests(now=next_sunday) == 1
    assert Notification.objects.filter(recipient=janet, event_type=HEALTH_EVENT).count() == 2


# ---------------------------------------------------------------------------
# Honest empty state
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_empty_digest_is_still_sent(janet: Any, program: Program, calendar: Calendar):
    """A digest with nothing at risk is a complete report, not a suppressed one."""
    # A program with a healthy project — no task is overdue, so health is not at_risk.
    Project.objects.create(
        name="Healthy",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
    )
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1
    notif = Notification.objects.get(recipient=janet, event_type=HEALTH_EVENT)
    assert "nothing at risk" in notif.subject.lower()
    assert "complete report" in notif.body


@pytest.mark.django_db
def test_healthy_program_is_not_listed(janet: Any, program: Program, calendar: Calendar):
    """Only at_risk/critical programs earn a line — a digest line must mean something."""
    Project.objects.create(
        name="Healthy",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
    )
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)

    _, body = build_program_health_digest(janet, SUNDAY_1700_UTC)
    assert "Healthy" not in body


# ---------------------------------------------------------------------------
# Program-health digest audience — the live-membership floor (#3456)
# ---------------------------------------------------------------------------


def _at_risk_program(name: str, calendar: Calendar) -> Program:
    """A program guaranteed to earn a digest line (SPI 0 → ``critical``)."""
    program = Program.objects.create(name=name)
    project = Project.objects.create(
        name=f"{name} Delivery",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
    )
    for i in range(3):
        Task.objects.create(
            project=project,
            name=f"{name} overdue {i}",
            early_finish=datetime.date(2026, 2, 1),
            status=TaskStatus.IN_PROGRESS,
        )
    return program


@pytest.mark.django_db
def test_revoked_program_membership_leaves_the_digest_audience(janet: Any, calendar: Calendar):
    """Revoking membership must stop the program's state reaching the ex-member.

    Revocation soft-deletes the row rather than removing it, so an unfloored read
    resolves the ex-member as current — and this digest is *pushed*, unrecallable
    content that names the program, its band and its worst project.
    """
    revoked = _at_risk_program("Ares", calendar)
    membership = ProgramMembership.objects.create(program=revoked, user=janet, role=Role.ADMIN)
    membership.soft_delete()

    subject, body = build_program_health_digest(janet, SUNDAY_1700_UTC)

    assert "Ares" not in body
    assert "Ares Delivery" not in body
    # Falls back to the honest empty state, not a suppressed send.
    assert "nothing at risk" in subject.lower()


@pytest.mark.django_db
def test_soft_deleted_program_leaves_the_digest_audience(janet: Any, calendar: Calendar):
    """A soft-deleted program is not a program the user belongs to.

    Stated for the record: this one passes on the unfixed code too, because the
    ``Program`` queryset below the audience already floors ``is_deleted``. What the
    membership-level floor adds is that the row no longer burns a
    ``MAX_PROGRAMS_PER_DIGEST`` slot or inflates the overflow count — which is what
    ``test_overflow_count_excludes_revoked_and_soft_deleted_memberships`` pins.
    """
    gone = _at_risk_program("Vulcan", calendar)
    ProgramMembership.objects.create(program=gone, user=janet, role=Role.ADMIN)
    gone.soft_delete()

    subject, body = build_program_health_digest(janet, SUNDAY_1700_UTC)

    assert "Vulcan" not in body
    assert "nothing at risk" in subject.lower()


@pytest.mark.django_db
def test_live_membership_survives_the_floor(janet: Any, calendar: Calendar):
    """The floor must remove only the revoked row — the live one still reports."""
    live = _at_risk_program("Apollo", calendar)
    revoked = _at_risk_program("Ares", calendar)
    ProgramMembership.objects.create(program=live, user=janet, role=Role.ADMIN)
    ProgramMembership.objects.create(program=revoked, user=janet, role=Role.ADMIN).soft_delete()

    _, body = build_program_health_digest(janet, SUNDAY_1700_UTC)

    assert "Apollo" in body
    assert "Ares" not in body


@pytest.mark.django_db
def test_revoked_member_receives_no_program_state_in_the_rendered_digest(
    janet: Any, calendar: Calendar
):
    """Assert on the rendered inbox row, not the queryset — this is what ships."""
    revoked = _at_risk_program("Ares", calendar)
    ProgramMembership.objects.create(program=revoked, user=janet, role=Role.ADMIN).soft_delete()
    _opt_in(janet, HEALTH_EVENT, in_app=True, email=True)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1

    notif = Notification.objects.get(recipient=janet, event_type=HEALTH_EVENT)
    assert "Ares" not in notif.body
    assert "Ares" not in notif.subject
    assert "nothing at risk" in notif.subject.lower()


@pytest.mark.django_db
def test_overflow_count_excludes_revoked_and_soft_deleted_memberships(
    janet: Any, calendar: Calendar, monkeypatch: pytest.MonkeyPatch
):
    """``total_memberships`` drives "showing the first N of M" — M must count live rows.

    Flooring only the id list fixes who is named and leaves M inflated, so the
    ex-member's revoked programs still show up as a number in the footer.
    """
    # Cap of 1 forces the overflow footer without building 26 programs.
    monkeypatch.setattr(digests, "MAX_PROGRAMS_PER_DIGEST", 1)

    for name in ("Apollo", "Gemini"):
        ProgramMembership.objects.create(
            program=_at_risk_program(name, calendar), user=janet, role=Role.ADMIN
        )
    ProgramMembership.objects.create(
        program=_at_risk_program("Ares", calendar), user=janet, role=Role.ADMIN
    ).soft_delete()
    dead_program = _at_risk_program("Vulcan", calendar)
    ProgramMembership.objects.create(program=dead_program, user=janet, role=Role.ADMIN)
    dead_program.soft_delete()

    _, body = build_program_health_digest(janet, SUNDAY_1700_UTC)

    assert "Showing the first 1 of 2 programs" in body
    assert "of 4 programs" not in body


# ---------------------------------------------------------------------------
# Overallocation digest audience
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_overallocation_digest_skips_projects_below_scheduler_role(
    janet: Any, calendar: Calendar, late_project: Project
):
    """A contributor has no lever over allocation, so they are not in the audience."""
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)

    _, body = build_resource_overallocation_digest(janet, SUNDAY_1700_UTC)
    assert "Lander" not in body
    assert "nobody over capacity" not in body.lower() or "complete report" in body


@pytest.mark.django_db
def test_overallocation_empty_state(janet: Any, calendar: Calendar, late_project: Project):
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.SCHEDULER)

    subject, body = build_resource_overallocation_digest(janet, SUNDAY_1700_UTC)
    # No assignments exist, so nobody is over capacity.
    assert "nobody over capacity" in subject.lower()
    assert "complete report" in body


# ---------------------------------------------------------------------------
# Ledger retention
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_purge_drops_only_rows_past_retention(janet: Any):
    fresh = NotificationDigestRun.objects.create(
        user=janet, event_type=HEALTH_EVENT, period_start=datetime.date(2026, 7, 20)
    )
    old = NotificationDigestRun.objects.create(
        user=janet, event_type=HEALTH_EVENT, period_start=datetime.date(2026, 1, 5)
    )
    # created_at is auto_now_add, so age it explicitly.
    NotificationDigestRun.objects.filter(pk=old.pk).update(
        created_at=datetime.datetime(2026, 1, 5, tzinfo=datetime.UTC)
    )

    purge_old_digest_runs(older_than_days=90)

    assert NotificationDigestRun.objects.filter(pk=fresh.pk).exists()
    assert not NotificationDigestRun.objects.filter(pk=old.pk).exists()


# ---------------------------------------------------------------------------
# Settings endpoint
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_settings_endpoint_round_trips_the_slot(janet: Any):
    client = APIClient()
    client.force_authenticate(user=janet)

    resp = client.patch(
        "/api/v1/me/notification-settings/",
        {"digest_weekday": 4, "digest_hour": 8, "digest_timezone": "Europe/Berlin"},
        format="json",
    )
    assert resp.status_code == 200, resp.data
    assert resp.data["digest_weekday"] == 4
    assert resp.data["digest_hour"] == 8
    assert resp.data["digest_timezone"] == "Europe/Berlin"


@pytest.mark.django_db
@pytest.mark.parametrize(
    "payload",
    [
        {"digest_weekday": 7},
        {"digest_weekday": -1},
        {"digest_hour": 24},
        {"digest_hour": -1},
        {"digest_timezone": "Not/AZone"},
    ],
)
def test_settings_endpoint_rejects_out_of_range(janet: Any, payload: dict[str, Any]):
    """A bad slot is a 400, never a silent clamp to a time the user did not choose."""
    client = APIClient()
    client.force_authenticate(user=janet)

    resp = client.patch("/api/v1/me/notification-settings/", payload, format="json")
    assert resp.status_code == 400, resp.data


# ---------------------------------------------------------------------------
# Account deactivation — the second revocation axis (#3523)
# ---------------------------------------------------------------------------
#
# Off-boarding writes ``User.is_active = False`` and never touches
# ``ProjectMembership``/``ProgramMembership`` (``access/signals.py``), so the
# membership floor landed by #3456 does not reach it. These pin the account axis at
# the sweep, above both digest event types and above the ledger insert.


@pytest.fixture
def deactivated_janet(janet: Any) -> Any:
    """An off-boarded account: live memberships, dead credentials, no digest."""
    janet.is_active = False
    janet.save(update_fields=["is_active"])
    return janet


@pytest.mark.django_db
def test_deactivated_user_receives_no_program_health_digest(
    deactivated_janet: Any, program: Program, late_project: Project
):
    """The digest names the program, its band and its worst project — pushed mail.

    The membership row is deliberately left live, because that is exactly what
    off-boarding leaves behind: only ``is_active`` distinguishes this user from the
    one in ``test_digest_sends_when_opted_in``.
    """
    ProgramMembership.objects.create(program=program, user=deactivated_janet, role=Role.ADMIN)
    _opt_in(deactivated_janet, HEALTH_EVENT, in_app=True, email=True)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert not Notification.objects.filter(recipient=deactivated_janet).exists()


@pytest.mark.django_db
def test_deactivated_user_receives_no_overallocation_digest(
    deactivated_janet: Any, late_project: Project
):
    """The floor is at the sweep, so it covers the second digest with no second fix."""
    ProjectMembership.objects.create(
        project=late_project, user=deactivated_janet, role=Role.SCHEDULER
    )
    _opt_in(deactivated_janet, OVERALLOC_EVENT, in_app=True, email=True)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert not Notification.objects.filter(recipient=deactivated_janet).exists()


@pytest.mark.django_db
def test_deactivated_user_consumes_no_digest_ledger_row(
    deactivated_janet: Any, program: Program, late_project: Project
):
    """The guard sits above ``NotificationDigestRun``, not below it.

    A guard inside ``_maybe_send_for_user`` would suppress the mail and still write a
    ledger row for this user every week, forever. This is what pins the guard to
    ``_opted_in_user_ids`` rather than to the per-user send.
    """
    ProgramMembership.objects.create(program=program, user=deactivated_janet, role=Role.ADMIN)
    _opt_in(deactivated_janet, HEALTH_EVENT)
    _opt_in(deactivated_janet, OVERALLOC_EVENT)

    send_due_digests(now=SUNDAY_1700_UTC)

    assert not NotificationDigestRun.objects.filter(user=deactivated_janet).exists()


@pytest.mark.django_db
def test_deactivating_mid_stream_stops_the_next_send(
    janet: Any, program: Program, late_project: Project
):
    """The negative control the class needs: same user, same data, one field flipped.

    Sending first proves the fixture, the opt-in and the membership are all sound, so
    the second sweep's zero can only be the ``is_active`` floor — not a mis-built
    program, an unmatched slot, or a ledger row left over from the first send.
    """
    ProgramMembership.objects.create(program=program, user=janet, role=Role.ADMIN)
    _opt_in(janet, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1

    janet.is_active = False
    janet.save(update_fields=["is_active"])
    Notification.objects.filter(recipient=janet).delete()
    NotificationDigestRun.objects.filter(user=janet).delete()

    assert send_due_digests(now=SUNDAY_1700_UTC) == 0
    assert not Notification.objects.filter(recipient=janet).exists()


@pytest.mark.django_db
def test_active_users_still_receive_theirs_alongside_a_deactivated_one(
    deactivated_janet: Any, program: Program, late_project: Project
):
    """The floor must remove one audience member, not collapse the sweep.

    ``deactivated_janet`` deactivates the ``janet`` fixture in place, so the active
    recipient here is a second account with the same opt-in and the same membership.
    """
    active = User.objects.create_user(username="digest_omar", password="pw", email="omar@x.io")
    for user in (deactivated_janet, active):
        ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
        _opt_in(user, HEALTH_EVENT)

    assert send_due_digests(now=SUNDAY_1700_UTC) == 1

    notif = Notification.objects.get(event_type=HEALTH_EVENT)
    assert notif.recipient_id == active.pk
    assert "Apollo" in notif.body
    assert NotificationDigestRun.objects.filter(user=active).exists()


@pytest.mark.django_db
def test_soft_time_limit_stops_the_sweep_and_names_unreached_users(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The task time limit re-raises, is not logged as a per-user failure (#4381)."""
    from unittest.mock import patch

    from celery.exceptions import SoftTimeLimitExceeded

    with (
        patch.object(digests, "_opted_in_user_ids", return_value={3, 1, 2}),
        patch.object(
            digests,
            "_maybe_send_for_user",
            side_effect=[1, SoftTimeLimitExceeded(), 1],
        ) as send,
        caplog.at_level("WARNING", logger=digests.logger.name),
        pytest.raises(SoftTimeLimitExceeded),
    ):
        send_due_digests(now=SUNDAY_1700_UTC)

    assert send.call_count == 2  # the third user is never attempted
    messages = [r.getMessage() for r in caplog.records]
    assert any(
        m.startswith("send_due_digests: soft time limit exceeded; 2 user(s) not processed for ")
        for m in messages
    )
    assert not any("failed for user" in m for m in messages)


@pytest.mark.django_db
def test_overallocation_digest_counts_a_bare_assignee_and_says_it_is_an_estimate(
    janet: Any, calendar: Calendar, late_project: Project
):
    """#4936: the digest reads the same load as the task flag and the attention feed."""
    from trueppm_api.apps.resources.models import Resource, TaskResource

    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.SCHEDULER)
    worker = User.objects.create_user(username="digest_bare_worker", password="pw")
    resource = Resource.objects.create(name="Bea Bare", max_units="1.0", user=worker)
    week = {
        "early_start": datetime.date(2026, 7, 27),
        "early_finish": datetime.date(2026, 7, 31),
        "duration": 5,
        "status": TaskStatus.NOT_STARTED,
    }
    tracked = Task.objects.create(project=late_project, name="Tracked", **week)
    TaskResource.objects.create(task=tracked, resource=resource, units="0.5")
    Task.objects.create(project=late_project, name="Bare", assignee=worker, **week)

    _, body = build_resource_overallocation_digest(janet, SUNDAY_1700_UTC)

    assert "Bea Bare" in body
    assert "includes estimated full-time load" in body


@pytest.mark.django_db
def test_digest_states_the_p80_and_why_the_contributor_is_named(
    janet: Any, program: Program, late_project: Project
):
    """#2706: a P80 line for the program, and a reason only for a project member."""
    ProgramMembership.objects.create(program=program, user=janet, role=Role.MEMBER)
    Task.objects.filter(project=late_project).update(total_float=0)
    MonteCarloRun.objects.create(
        project=late_project,
        p50=datetime.date(2026, 3, 1),
        p80=datetime.date(2026, 3, 9),
        p95=datetime.date(2026, 3, 20),
        n_simulations=100,
    )

    _, outsider_body = build_program_health_digest(janet, timezone.localtime())
    assert "P80 finish: 2026-03-09" in outsider_body
    assert "Lander: " not in outsider_body

    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)
    _, member_body = build_program_health_digest(janet, timezone.localtime())
    assert "Lander: " in member_body
    assert "3 tasks at risk" in member_body


def test_digest_driving_project_is_drawn_from_the_recipients_projects(
    janet: Any, program: Program, late_project: Project, calendar: Calendar
):
    """#5353: none, some, then a revoked project membership."""
    ProgramMembership.objects.create(program=program, user=janet, role=Role.MEMBER)
    other = Project.objects.create(
        name="Orbiter",
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
    )
    for name, status in (("done", TaskStatus.COMPLETE), ("open", TaskStatus.IN_PROGRESS)):
        Task.objects.create(
            project=other, name=name, early_finish=datetime.date(2026, 2, 1), status=status
        )

    _, body = build_program_health_digest(janet, timezone.localtime())
    assert "Apollo" in body
    assert "driven by" not in body

    ProjectMembership.objects.create(project=other, user=janet, role=Role.VIEWER)
    _, body = build_program_health_digest(janet, timezone.localtime())
    assert "driven by Orbiter" in body
    assert "Lander" not in body

    worst = ProjectMembership.objects.create(project=late_project, user=janet, role=Role.VIEWER)
    _, body = build_program_health_digest(janet, timezone.localtime())
    assert "driven by Lander" in body

    worst.soft_delete()
    _, body = build_program_health_digest(janet, timezone.localtime())
    assert "Lander" not in body


# ---------------------------------------------------------------------------
# P80 line: slip reason, caveats, disabled-KPI fallback (#2706)
# ---------------------------------------------------------------------------


def _p80_entry(**overrides: Any) -> dict[str, Any]:
    return {
        "available": True,
        "value": "2026-03-09",
        "projects_without_forecast": 0,
        "projects_with_stale_forecast": 0,
        **overrides,
    }


@pytest.mark.django_db
def test_reason_names_the_p80_slip_past_commitment(
    janet: Any, program: Program, late_project: Project, monkeypatch: pytest.MonkeyPatch
):
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)
    row = {"id": str(late_project.id), "p80_delta_vs_commitment_days": 4, "at_risk_count": 0}
    monkeypatch.setattr(digests, "program_project_rows", lambda *a, **k: [row])

    text = digests._reason_text(janet, program, {"id": late_project.id, "name": "Lander"})

    assert text == "Lander: P80 is 4d past its commitment date"


@pytest.mark.django_db
def test_reason_carries_the_pms_call_and_first_line_for_a_member(
    janet: Any, program: Program, late_project: Project
):
    """#2920: the digest says why in the PM's words; only for a project member."""
    from trueppm_api.apps.projects.status_update_services import post_status_update

    post_status_update(
        late_project, janet, rag="red", narrative="Vendor slipped the engine delivery.\nMore."
    )
    contributor = {"id": late_project.id, "name": "Lander"}

    assert digests._reason_text(janet, program, contributor) == ""

    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)
    text = digests._reason_text(janet, program, contributor)
    assert "PM's call: Red — Vendor slipped the engine delivery." in text
    assert "More." not in text


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("slip", "at_risk", "expected"),
    [
        (4, 0, "Lander: P80 is 4d past its commitment date\n  PM's call: Red — Slipped."),
        (None, 0, "Lander: PM's call: Red — Slipped."),
    ],
)
def test_reason_layout_with_and_without_p80_reasons(
    janet: Any,
    program: Program,
    late_project: Project,
    monkeypatch: pytest.MonkeyPatch,
    slip: int | None,
    at_risk: int,
    expected: str,
):
    """The call rides a second line under the reasons, or stands alone as the line."""
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)
    row = {
        "id": str(late_project.id),
        "p80_delta_vs_commitment_days": slip,
        "at_risk_count": at_risk,
        "latest_update": {"rag": "red", "first_line": "Slipped."},
    }
    monkeypatch.setattr(digests, "program_project_rows", lambda *a, **k: [row])

    text = digests._reason_text(janet, program, {"id": late_project.id, "name": "Lander"})

    assert text == expected


@pytest.mark.django_db
def test_reason_omits_the_call_for_a_revoked_membership(
    janet: Any, program: Program, late_project: Project
):
    from trueppm_api.apps.projects.status_update_services import post_status_update

    post_status_update(late_project, janet, rag="red", narrative="Vendor slipped.")
    membership = ProjectMembership.objects.create(
        project=late_project, user=janet, role=Role.MEMBER
    )
    membership.soft_delete()

    assert digests._reason_text(janet, program, {"id": late_project.id, "name": "Lander"}) == ""


@pytest.mark.django_db
def test_reason_first_line_stops_at_a_carriage_return(
    janet: Any, program: Program, late_project: Project
):
    from trueppm_api.apps.projects.status_update_services import post_status_update

    post_status_update(late_project, janet, rag="amber", narrative="First.\rSecond.\nThird.")
    ProjectMembership.objects.create(project=late_project, user=janet, role=Role.MEMBER)

    text = digests._reason_text(janet, program, {"id": late_project.id, "name": "Lander"})

    assert text == "Lander: PM's call: Amber — First."


@pytest.mark.parametrize(
    ("length", "kept_whole"),
    [(digests._STATUS_LINE_MAX, True), (digests._STATUS_LINE_MAX + 1, False)],
)
def test_status_call_first_line_limit_is_exactly_140(length: int, kept_whole: bool):
    assert digests._STATUS_LINE_MAX == 140
    text = digests._status_call_text({"rag": "green", "first_line": "x" * length})
    line = text.removeprefix("PM's call: Green — ")
    assert len(line) == 140
    assert line.endswith("…") is (not kept_whole)
    assert line == ("x" * 140 if kept_whole else "x" * 139 + "…")


@pytest.mark.django_db
def test_status_call_is_capped_and_absent_without_an_update():
    assert digests._status_call_text(None) == ""
    text = digests._status_call_text({"rag": "amber", "first_line": "x" * 300})
    assert text.startswith("PM's call: Amber — ")
    assert text.endswith("…")
    assert len(text) < 170
    assert digests._status_call_text({"rag": "green", "first_line": ""}) == "PM's call: Green"


@pytest.mark.django_db
def test_p80_line_carries_the_forecast_caveats(program: Program):
    entry = _p80_entry(projects_without_forecast=2, projects_with_stale_forecast=1)

    text = digests._p80_text(program, {"kpis": {"p80_completion": entry}})

    assert text == (
        "P80 finish: 2026-03-09 (projects: 2 without a forecast, 1 with an out-of-date forecast)"
    )


@pytest.mark.django_db
def test_p80_line_is_computed_when_the_kpi_is_disabled(program: Program, late_project: Project):
    MonteCarloRun.objects.create(
        project=late_project,
        p50=datetime.date(2026, 3, 1),
        p80=datetime.date(2026, 3, 9),
        p95=datetime.date(2026, 3, 20),
        n_simulations=100,
    )
    text = digests._p80_text(program, {"kpis": {}})

    assert text.startswith("P80 finish: 2026-03-09")
