"""Program-managed recipients of the weekly program health digest (ADR-1738, #2705).

ADR-0663's digest is self-service, so it never reached the people it was built for: the
ones who do not sign in. Here a program admin names a *member of the program* and that
person is emailed the digest of that one program.

The rules this module holds, whichever path a row or an email takes:

* a recipient is a live member of the program with an active account and an address;
* the email says only what that recipient could read in the app (the builder runs with
  them as the viewer);
* leaving the program, or losing the account, ends delivery, checked both when the digest
  is built and when the queued email is sent, and rejoining does not start it again;
* an opt-out is permanent for admins: the row stays as the record of it;
* no email goes out without a link that stops it and works without signing in.
"""

from __future__ import annotations

import datetime
import logging
import uuid
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.conf import settings
from django.contrib.auth import get_user_model
from django.core import signing
from django.db import transaction
from django.db.models import Exists, OuterRef, Q, QuerySet
from django.utils import timezone
from rest_framework.exceptions import APIException

from trueppm_api.apps.access.models import ProgramMembership
from trueppm_api.apps.projects.models import Program

from .models import (
    Notification,
    NotificationChannel,
    NotificationDigestRun,
    NotificationEventType,
    NotificationPreference,
    ProgramDigestRecipient,
    UserNotificationSettings,
)

logger = logging.getLogger(__name__)

#: Its own salt, so a value signed for anything else (a session, a reset) never verifies here.
_TOKEN_SALT = "trueppm.notifications.program-digest-unsubscribe"

#: ``Notification.group_key`` prefix that ties a queued email to its recipient row, so the
#: drain can check the row again and build the link without storing either on the inbox row.
GROUP_KEY_PREFIX = "program-digest:"


class DigestRecipientRefused(APIException):
    """Adding or removing a recipient was refused; ``code`` says why."""

    def __init__(self, code: str, message: str, status_code: int) -> None:
        super().__init__(message, code)
        self.status_code = status_code
        self.detail: Any = {"code": code, "detail": message}


# ---------------------------------------------------------------------------
# The unsubscribe link
# ---------------------------------------------------------------------------


def _frontend_base() -> str:
    return (getattr(settings, "FRONTEND_BASE_URL", "") or "").rstrip("/")


def email_ready() -> bool:
    """Whether an unsubscribe link can be written at all.

    It needs a public address for the web app. Without one the email could not be
    stopped by the person receiving it, so nothing is added and nothing is sent.
    """
    return bool(_frontend_base())


def make_unsubscribe_token(program_id: Any, user_id: Any) -> str:
    """Sign ``(program, user)``: the pair, not the row id, so the link in an old email
    still stops delivery after an admin has removed and re-added the person."""
    return signing.dumps([str(program_id), int(user_id)], salt=_TOKEN_SALT)


def read_unsubscribe_token(token: str) -> tuple[uuid.UUID, int] | None:
    """The signed pair, or ``None`` for anything this server did not sign for this use.

    There is no expiry: a link in an email from last year must still work, and all it can
    do is stop an email.
    """
    try:
        program_id, user_id = signing.loads(token, salt=_TOKEN_SALT)
        return uuid.UUID(str(program_id)), int(user_id)
    except (signing.BadSignature, ValueError, TypeError):
        return None


def unsubscribe_url(program_id: Any, user_id: Any) -> str:
    """The page that offers to stop the email.

    The token rides in the fragment, as in the password-reset link: browsers never send
    it to a server or in ``Referer``. Opening the page changes nothing, so a mail scanner
    that follows every link unsubscribes nobody.
    """
    return (
        f"{_frontend_base()}/digest-unsubscribe#token={make_unsubscribe_token(program_id, user_id)}"
    )


def opt_out(program_id: uuid.UUID, user_id: int) -> None:
    """Record that this person does not want the program's email, now or later.

    Creates the row when an admin has since removed it, so the refusal also holds against
    being added again. Idempotent, and silent when the program or the user is gone: the
    caller answers every signed link the same way.
    """
    now = timezone.now()
    with transaction.atomic():
        if not (
            Program.objects.filter(pk=program_id).exists()
            and get_user_model().objects.filter(pk=user_id).exists()
        ):
            return
        # Locked, so an admin's removal or the hourly prune cannot delete the row between
        # this read and the write and leave the refusal unrecorded. Whichever commits
        # first, the other sees it: a delete that waits re-checks ``opted_out_at``, and a
        # row deleted first is created here.
        row, created = ProgramDigestRecipient.objects.select_for_update().get_or_create(
            program_id=program_id, user_id=user_id, defaults={"opted_out_at": now}
        )
        if not created and row.opted_out_at is None:
            row.opted_out_at = now
            row.save(update_fields=["opted_out_at"])
    logger.info("program digest: user %s opted out of program %s", user_id, program_id)


# ---------------------------------------------------------------------------
# Managing the list
# ---------------------------------------------------------------------------


def _with_live_membership(
    rows: QuerySet[ProgramDigestRecipient],
) -> QuerySet[ProgramDigestRecipient]:
    return rows.filter(
        Exists(
            ProgramMembership.live().filter(
                program_id=OuterRef("program_id"), user_id=OuterRef("user_id")
            )
        )
    )


def _with_unbroken_membership(
    rows: QuerySet[ProgramDigestRecipient],
) -> QuerySet[ProgramDigestRecipient]:
    """Rows whose person has been a member of the program ever since the row was made.

    Being a member *now* is not enough: someone who left and rejoined between two sweeps
    looks the same as someone who never left. A revoked membership is revived in place
    (``reinstated_at``); ``joined_at`` covers one that was deleted and made again.

    For active rows only. An opt-out outlives the membership, so testing one with this
    would hide it from the list once the person rejoined.
    """
    return rows.filter(
        Exists(
            ProgramMembership.live().filter(
                Q(reinstated_at__isnull=True) | Q(reinstated_at__lte=OuterRef("created_at")),
                program_id=OuterRef("program_id"),
                user_id=OuterRef("user_id"),
                joined_at__lte=OuterRef("created_at"),
            )
        )
    )


def _delete_ended(active: QuerySet[ProgramDigestRecipient]) -> int:
    """Delete the rows of ``active`` whose membership ended, even if it has since resumed.

    ``active`` must filter on ``opted_out_at IS NULL``: the DELETE carries that condition,
    so an opt-out that commits while it waits for the row is kept.
    """
    deleted, _ = active.exclude(pk__in=_with_unbroken_membership(active).values("pk")).delete()
    return deleted


def recipients_of(program: Program) -> QuerySet[ProgramDigestRecipient]:
    """The program's list as an admin sees it: current members, including who opted out.

    An active row that ended when its person left is not listed after they rejoin, although
    the sweep may not have deleted it yet: nothing will be sent for it.
    """
    rows = ProgramDigestRecipient.objects.filter(program=program)
    return (
        _with_live_membership(rows)
        .filter(
            Q(opted_out_at__isnull=False) | Q(pk__in=_with_unbroken_membership(rows).values("pk"))
        )
        .select_related("user", "added_by")
        .order_by("user__username")
    )


def add_recipient(
    program: Program, user_id: int, added_by: Any
) -> tuple[ProgramDigestRecipient, bool]:
    """Add a member of ``program``; returns ``(row, created)``.

    Raises:
        DigestRecipientRefused: 400 for anyone who is not a current member (including an id
            that does not exist, so the answer does not reveal which), a deactivated account
            or a member without an address; 409 for someone who opted out, or when no
            unsubscribe link can be written.
    """
    if not email_ready():
        raise DigestRecipientRefused(
            "unsubscribe_link_unavailable",
            "This server has no public web address set (FRONTEND_BASE_URL), so the email could "
            "not carry a link to stop it. Ask your system administrator to set it.",
            409,
        )
    membership = (
        ProgramMembership.live().filter(program=program, user_id=user_id).select_related("user")
    ).first()
    if membership is None:
        raise DigestRecipientRefused(
            "not_a_member", "Only a member of this program can receive its digest.", 400
        )
    if not membership.user.is_active or not membership.user.email:
        raise DigestRecipientRefused(
            "recipient_unreachable",
            "This person's account is deactivated or has no email address.",
            400,
        )
    with transaction.atomic():
        # A row from before the person left is over. Reusing it would answer "already
        # listed" for a deliberate re-add and then lose it at the next sweep.
        _delete_ended(
            ProgramDigestRecipient.objects.filter(
                program=program, user_id=user_id, opted_out_at__isnull=True
            )
        )
        row, created = ProgramDigestRecipient.objects.get_or_create(
            program=program, user_id=user_id, defaults={"added_by": added_by}
        )
    if row.opted_out_at is not None:
        raise DigestRecipientRefused(
            "recipient_opted_out",
            "This person opted out of this program's email. They can turn a digest on "
            "themselves in their notification settings.",
            409,
        )
    if created:
        logger.info(
            "program digest: user %s added user %s to program %s", added_by.pk, user_id, program.pk
        )
    return row, created


def remove_recipient(row: ProgramDigestRecipient, removed_by: Any) -> None:
    """Remove an active recipient. An opted-out row stays: it is the person's refusal."""
    # Conditional on the stored state, not the loaded row, so an opt-out that lands
    # between the read and this delete is not erased.
    deleted, _ = ProgramDigestRecipient.objects.filter(
        pk=row.pk, opted_out_at__isnull=True
    ).delete()
    if not deleted:
        raise DigestRecipientRefused(
            "recipient_opted_out",
            "This person opted out, and the record of that is kept so nobody adds them again.",
            409,
        )
    logger.info(
        "program digest: user %s removed user %s from program %s",
        removed_by.pk,
        row.user_id,
        row.program_id,
    )


# ---------------------------------------------------------------------------
# Delivery
# ---------------------------------------------------------------------------


def deliverable_recipients() -> QuerySet[ProgramDigestRecipient]:
    """Rows that may be emailed right now. The one definition both checks read.

    Closed programs are out: their managers cannot change the list, and there is nothing
    left to report.
    """
    return _with_unbroken_membership(
        ProgramDigestRecipient.objects.filter(
            opted_out_at__isnull=True,
            user__is_active=True,
            program__is_deleted=False,
            program__is_closed=False,
        ).exclude(user__email="")
    )


def prune_departed_recipients() -> int:
    """Delete active rows whose program membership has ended, rejoined since or not.

    Without this, rejoining the program months later would silently resume the email.
    Opt-outs are kept.
    """
    return _delete_ended(ProgramDigestRecipient.objects.filter(opted_out_at__isnull=True))


def send_due_program_digests(now: datetime.datetime) -> int:
    """Queue the program digest for every recipient whose weekly slot is this hour.

    Uses the recipient's own slot and time zone. Skips someone whose own digest
    subscription already emails them, which covers this program, and someone on Do Not
    Disturb. ``NotificationDigestRun`` keyed by program makes it once a week.
    """
    prune_departed_recipients()
    if not email_ready():
        return 0
    rows = list(
        deliverable_recipients()
        .select_related("program", "user", "added_by")
        .order_by("program_id", "user_id")
    )
    if not rows:
        return 0
    user_ids = {row.user_id for row in rows}
    own_channels: dict[Any, set[str]] = {}
    for user_id, channel in NotificationPreference.objects.filter(
        user_id__in=user_ids,
        event_type=NotificationEventType.PROGRAM_HEALTH_DIGEST,
        enabled=True,
    ).values_list("user_id", "channel"):
        own_channels.setdefault(user_id, set()).add(channel)
    # A notification is emailed only when its in-app channel is on too.
    emails_self = {NotificationChannel.IN_APP.value, NotificationChannel.EMAIL.value}
    settings_by_user = {
        s.user_id: s for s in UserNotificationSettings.objects.filter(user_id__in=user_ids)
    }
    queued = 0
    for row in rows:
        user_settings = settings_by_user.get(row.user_id)
        if emails_self <= own_channels.get(row.user_id, set()) or (
            user_settings is not None and user_settings.dnd_enabled
        ):
            continue
        try:
            queued += _queue_for_recipient(row, user_settings, now)
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.exception("program digest failed for recipient %s; continuing", row.pk)
    return queued


def _queue_for_recipient(
    row: ProgramDigestRecipient,
    user_settings: UserNotificationSettings | None,
    now: datetime.datetime,
) -> int:
    from .digests import build_program_health_digest, due_local_time, week_start_for
    from .services import _bulk_create_notifications

    local_now = due_local_time(user_settings, now)
    if local_now is None:
        return 0
    run, created = NotificationDigestRun.objects.get_or_create(
        user_id=row.user_id,
        event_type=f"{NotificationEventType.PROGRAM_HEALTH_DIGEST.value}:{row.program_id.hex}",
        period_start=week_start_for(local_now),
    )
    if not created:
        return 0
    subject, body = build_program_health_digest(row.user, local_now, program=row.program)
    _bulk_create_notifications(
        [
            Notification(
                recipient_id=row.user_id,
                event_type=NotificationEventType.PROGRAM_HEALTH_DIGEST,
                subject=subject,
                body=body,
                group_key=f"{GROUP_KEY_PREFIX}{row.pk}",
                email_pending=True,
                # The row is the durable email outbox. The person did not ask for an inbox
                # notice, so it does not raise their unread count.
                is_read=True,
                read_at=now,
            )
        ]
    )
    NotificationDigestRun.objects.filter(pk=run.pk).update(notification_count=1)
    return 1


def _row_id(group_key: str) -> uuid.UUID | None:
    try:
        return uuid.UUID(group_key.removeprefix(GROUP_KEY_PREFIX))
    except ValueError:
        return None


def retire_stopped_digest_emails() -> int:
    """Clear ``email_pending`` on queued digests whose recipient may no longer get them.

    An email can wait in the queue through a retry or a mail outage. Someone who opted
    out, was removed or left the program in that time must not receive it.
    """
    queued = dict(
        Notification.objects.filter(
            email_pending=True, group_key__startswith=GROUP_KEY_PREFIX
        ).values_list("pk", "group_key")
    )
    if not queued:
        return 0
    rows = {pk: _row_id(key) for pk, key in queued.items()}
    live = set(
        deliverable_recipients()
        .filter(pk__in=[row for row in rows.values() if row is not None])
        .values_list("pk", flat=True)
    )
    stopped = [pk for pk, row in rows.items() if row not in live]
    if not stopped:
        return 0
    return Notification.objects.filter(pk__in=stopped, email_pending=True).update(
        email_pending=False
    )


def email_extras(notif: Notification) -> tuple[str, dict[str, str]] | None:
    """``(footer, headers)`` for a program digest email, or ``None`` when it may not be sent.

    Built at send time from the live row, so the link is never stored in an inbox row and a
    recipient who stopped after the queue was read still gets nothing.
    """
    row_id = _row_id(notif.group_key)
    if row_id is None or not email_ready():
        return None
    row = (
        deliverable_recipients()
        .filter(pk=row_id, user_id=notif.recipient_id)
        .select_related("program", "added_by")
        .first()
    )
    if row is None:
        return None
    url = unsubscribe_url(row.program_id, row.user_id)
    who = (
        (row.added_by.get_full_name() or row.added_by.get_username())
        if row.added_by is not None
        else "A program manager"
    )
    footer = (
        f"\n—\n{who} added you to this weekly email about {row.program.name}.\n"
        f"To stop it, no sign-in needed: {url}\n"
    )
    return footer, {"List-Unsubscribe": f"<{url}>"}
