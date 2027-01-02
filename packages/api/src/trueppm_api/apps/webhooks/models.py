"""Models for outbound webhook subscriptions and delivery tracking."""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

from django.conf import settings
from django.contrib.postgres.fields import ArrayField
from django.db import models
from django.db.models.functions import Coalesce
from django.utils import timezone

from trueppm_api.apps.integrations.encryption import decrypt_secret, encrypt_secret


class WebhookEventType(models.TextChoices):
    TASK_CREATED = "task.created", "Task Created"
    TASK_UPDATED = "task.updated", "Task Updated"
    TASK_DELETED = "task.deleted", "Task Deleted"
    # ADR-1719: a deleted task came back. Carries ``restored_from`` so a consumer that
    # dropped the task on task.deleted does not read it as a new one.
    TASK_RESTORED = "task.restored", "Task Restored"
    DEPENDENCY_CREATED = "dependency.created", "Dependency Created"
    DEPENDENCY_DELETED = "dependency.deleted", "Dependency Deleted"
    SCHEDULE_RECALCULATED = "schedule.recalculated", "Schedule Recalculated"
    PROJECT_CREATED = "project.created", "Project Created"
    # Four new task events added in #638 (ADR-0083). task.due_date_changed fires
    # on Task.deadline changes; before 0.5 (#690) it fired on planned_start.
    TASK_ASSIGNED = "task.assigned", "Task Assigned"
    TASK_ASSIGNEE_CHANGED = "task.assignee_changed", "Task Assignee Changed"
    TASK_MENTIONED = "task.mentioned", "Task Mentioned"
    TASK_DUE_DATE_CHANGED = "task.due_date_changed", "Task Due Date Changed"
    # Agile trio added in #1073 (ADR-0147). First-party domain events — they make
    # the sprint-sovereignty story (ADR-0102/0104) observable to external tooling.
    # sprint.closed's completion snapshot is velocity and is privacy-gated in its
    # payload builder per ADR-0104 (see _sprint_closed_webhook_payload).
    SPRINT_ACTIVATED = "sprint.activated", "Sprint Activated"
    SPRINT_CLOSED = "sprint.closed", "Sprint Closed"
    SPRINT_SCOPE_CHANGED = "sprint.scope_changed", "Sprint Scope Changed"
    # Risk / baseline / comment domain events added in #1082 (ADR-0206). First-party
    # domain events that extend the catalog beyond agile so external reporting and
    # alerting tooling can observe the risk register, baseline captures, and the
    # comment thread. risk.escalated fires when computed severity (probability ×
    # impact) increases; risk.closed on the transition into CLOSED. comment.created
    # carries no comment body (privacy-conservative) and is distinct from
    # task.mentioned, which fires only when a comment mentions someone.
    RISK_OPENED = "risk.opened", "Risk Opened"
    RISK_ESCALATED = "risk.escalated", "Risk Escalated"
    RISK_CLOSED = "risk.closed", "Risk Closed"
    BASELINE_CAPTURED = "baseline.captured", "Baseline Captured"
    COMMENT_CREATED = "comment.created", "Comment Created"
    # ADR-1485 D4/D6 (#5130): the project's headline forecast kind switched
    # (CPM/Monte Carlo <-> team velocity). Ids and enums only, no velocity figures.
    SCHEDULE_FINISH_CHANGED = "schedule.finish_changed", "Schedule Finish Changed"
    # ADR-1485 D6 (#5131): a recorded act was reversed (references the reversed
    # ledger ``event_id``), and a sprint scope change is awaiting a decision. The
    # decided counterpart reuses ``sprint.scope_changed`` (one vocabulary with the
    # WS ``sprint_scope_changed`` fact, #4406). ``sprint.commitment_at_risk`` is
    # registered below (#5127): it is emitted by the post-recalculation detector.
    SCHEDULE_CHANGE_UNDONE = "schedule.change_undone", "Schedule Change Undone"
    SPRINT_SCOPE_CHANGE_REQUESTED = (
        "sprint.scope_change_requested",
        "Sprint Scope Change Requested",
    )
    # ADR-1477 / #5121: the baseline changeset. changeset.opened fires on the first
    # entry after a baseline is captured, changeset.entry_added on each later entry
    # (once per entry, never per absorbed act), changeset.entry_reasoned when an
    # unreasoned entry is answered; baseline.kept is the "Keep v1, let variance
    # stand" exit (Take v2 stays baseline.captured, which gains the reason fields).
    SPRINT_COMMITMENT_AT_RISK = (
        "sprint.commitment_at_risk",
        "Sprint Commitment At Risk",
    )
    CHANGESET_OPENED = "changeset.opened", "Changeset Opened"
    CHANGESET_ENTRY_ADDED = "changeset.entry_added", "Changeset Entry Added"
    CHANGESET_ENTRY_REASONED = "changeset.entry_reasoned", "Changeset Entry Reasoned"
    BASELINE_KEPT = "baseline.kept", "Baseline Kept"
    # ADR-1687 / #3462: record-keeping events an integrator otherwise has to poll
    # for. Payloads are ids (plus status enums) only, because the REST reads of
    # these objects are narrower than what a webhook receiver can see.
    TIME_ENTRY_LOGGED = "time_entry.logged", "Time Entry Logged"
    RESOURCE_ASSIGNED = "resource.assigned", "Resource Assigned"
    RESOURCE_UNASSIGNED = "resource.unassigned", "Resource Unassigned"
    DECISION_RECORDED = "decision.recorded", "Decision Recorded"
    # Program-scoped: a backlog item belongs to a program, never to a project.
    BACKLOG_ITEM_STATUS_CHANGED = "backlog_item.status_changed", "Backlog Item Status Changed"
    # ADR-1460 / #4888: a workspace area was switched on or off. Workspace-wide, so
    # every subscribed webhook receives it; area keys and booleans only.
    CAPABILITIES_CHANGED = "capabilities.changed", "Workspace Areas Changed"
    # ADR-1810 §7: an entry was edited or deleted, and a timesheet week changed status.
    # Ids only, and only to a person's own webhook: see PERSONAL_ONLY_EVENTS.
    TIME_ENTRY_CHANGED = "time_entry.changed", "Time Entry Changed"
    TIMESHEET_STATUS_CHANGED = "timesheet.status_changed", "Timesheet Status Changed"


ALL_WEBHOOK_EVENTS = [e.value for e in WebhookEventType]

# Hard cap on the number of OSS webhook event types (ADR-0083, raised 11→14 by
# ADR-0147 for the agile trio, then 14→19 by ADR-0206 for the risk/baseline/comment
# domain events), then 19→20 by ADR-1485 for schedule.finish_changed, then 20→26 by
# ADR-1485 D6 (schedule.change_undone, sprint.scope_change_requested) and ADR-1477 /
# #5121 (changeset.opened, changeset.entry_added, changeset.entry_reasoned,
# baseline.kept), then 26→27 by sprint.commitment_at_risk (ADR-1485 D6, #5127),
# then 27→32 by ADR-1687 (time entry, resource assignment, decision, backlog item),
# then 32→33 by ADR-1719 (task.restored).
# then 33→34 by ADR-1460 (capabilities.changed, #4888).
# then 34→36 by ADR-1810 (time_entry.changed, timesheet.status_changed).
# Adding a 37th event requires its own ADR — this is the gate
# against the per-customer event proliferation that is the explicit Enterprise
# upsell. These are all first-party domain events, not custom/user-defined events,
# so the upsell line is unaffected. ``test_event_type_cap`` fails loudly if
# WebhookEventType drifts from this number.
OSS_WEBHOOK_EVENT_CAP = 36

# Events whose object belongs to a program and no project (ADR-1687): only a
# program-scoped webhook can ever receive them, so a project webhook may not
# subscribe.
PROGRAM_ONLY_EVENTS = frozenset({"backlog_item.status_changed"})

# The only events a personal webhook takes, and the only webhooks that take them
# (ADR-1810 §7). Every admin of a project reads its webhooks' delivery log, so there these
# would tell them that someone tidied their own timesheet.
PERSONAL_ONLY_EVENTS = frozenset({"time_entry.changed", "timesheet.status_changed"})

# Any member can create a personal webhook, and each one makes the server send requests.
MAX_PERSONAL_WEBHOOKS = 5

# Reserved, non-domain event type used by the "Send test" action (#2884). It is
# deliberately NOT a WebhookEventType member: no subscription can select it and
# no domain mutation emits it, but a test ping is a real delivery — it renders
# through the subscription's provider, allocates a sequence number, and carries
# the ``_meta`` envelope like any other delivery, so a consumer doing in-body gap
# detection does not see a phantom jump when an admin clicks Test.
PING_EVENT_TYPE = "ping"

# What a delivery row can carry: every subscribable event, plus the test ping.
WEBHOOK_DELIVERY_EVENT_CHOICES = [*WebhookEventType.choices, (PING_EVENT_TYPE, "Test Ping")]

# Consecutive terminal delivery failures after which a subscription is
# automatically deactivated (#2884). Before this existed, a revoked receiver
# answering 404/410 was retried forever with no state change: `is_active` was
# only ever written by a human PATCH, so the queue and the receiver both burned
# indefinitely. Five failures is a count, not a duration: on a busy project they
# can land within seconds, which is why AUTO_DISABLE_MIN_FAILURE_WINDOW below
# also applies. The count is high enough that a brief receiver outage does not
# trip it (a transient 5xx recovers within the retry chain and resets the
# counter on the next success), low enough that a permanently broken endpoint
# stops being retried.
AUTO_DISABLE_CONSECUTIVE_FAILURES = 5

# Minimum span between the first failure of a streak and the failure that may
# deactivate the subscription. A permanent 4xx costs one HTTP round trip, not a
# retry chain, so on a busy project five failures can land inside seconds: a
# receiver's ten-second auth blip (or a Member bursting events at a WAF that
# answers 403) would otherwise kill an Admin-owned integration. A time floor
# raises the cost of that for every event-generation path, whatever status the
# receiver returns, but does not defeat it: a Member who can keep triggering
# 403s can still deactivate a webhook with two bursts at least five minutes
# apart when no success lands between them. A genuinely dead endpoint is
# deactivated on its next failure once the window has elapsed.
AUTO_DISABLE_MIN_FAILURE_WINDOW = timedelta(minutes=5)

# A permanently failed delivery is the dead-letter list (ADR-1485 D6): it stays
# listable and replayable for at least this long, whatever shorter window the
# operator set for successful rows. The purge applies ``max(retention, 14)`` to
# FAILED rows only.
DEAD_LETTER_RETENTION_DAYS = 14


class Webhook(models.Model):
    """A registered outbound webhook subscription.

    Polymorphically scoped to a Project, a Program (ADR-0076) or a person (ADR-1810 §7).
    A program-scoped webhook fires for events on any project within the
    program; a project-scoped webhook fires only for that project. A personal webhook
    fires for that person's own time and the time they review. The DB constraint
    enforces that exactly one of project/program/user is set.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        "projects.Project",
        on_delete=models.CASCADE,
        related_name="webhooks",
        null=True,
        blank=True,
        help_text="Set when the webhook fires for events on a single project. "
        "Exactly one of project/program/user is non-null (DB constraint).",
    )
    program = models.ForeignKey(
        "projects.Program",
        on_delete=models.CASCADE,
        related_name="webhooks",
        null=True,
        blank=True,
        help_text="Set when the webhook fires for events on any project within "
        "this program. Exactly one of project/program/user is non-null (DB constraint).",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="personal_webhooks",
        null=True,
        blank=True,
        help_text="Set when the webhook belongs to a person and fires for their own time "
        "and the time they review. Exactly one of project/program/user is non-null "
        "(DB constraint).",
    )
    url = models.URLField(max_length=2048)
    # Fernet ciphertext of the HMAC signing secret (#2885, ADR-0049 §3). This was
    # the last plaintext secret in the product; every sibling secret
    # (IntegrationCredential PAT, inbound git webhook secret, SSO client_secret,
    # workspace SMTP password) already used this at-rest pattern, so a pg_dump or
    # a read-only SQL finding yielded signing keys that let an attacker forge
    # accepted deliveries at every registered receiver.
    #
    # Encrypted rather than hashed: signing needs the plaintext at delivery time
    # (the same reason BoardAutomation.secret_ciphertext is encrypted and
    # ApiToken's is hashed). Read and written through the ``secret`` property
    # below, which keeps ``Webhook.objects.create(secret=...)`` and
    # ``webhook.secret`` working — Django's ``Model.__init__`` routes an unknown
    # kwarg to a same-named property with a setter.
    secret_ciphertext = models.BinaryField(default=b"", blank=True, editable=False)
    events = ArrayField(
        models.CharField(max_length=30, choices=WebhookEventType.choices),
        help_text="List of event types this webhook subscribes to.",
    )
    # Outgoing payload format (#638, ADR-0049/0083). NOT a TextChoices — validated
    # at write time against OUTGOING_CHANNEL_PROVIDERS.keys() in the serializer, so
    # Enterprise can register slack_app/teams without an OSS migration. Existing
    # rows backfill to "generic" (the historical pass-through behavior).
    format = models.CharField(max_length=32, default="generic")
    is_active = models.BooleanField(default=True)
    # Per-subscription delivery-health counters (#2884). Before these existed the
    # only evidence of a failing endpoint was the per-webhook delivery log, which
    # is Admin-only and purges terminal rows after TRUEPPM_WEBHOOK_RETENTION_DAYS
    # (default 7) — so an outage older than a week left no trace anywhere.
    #
    # ``consecutive_failures`` counts *terminal* failures (a delivery that will
    # never be attempted again), not individual attempts, and resets to 0 on the
    # next success. ``disabled_at``/``disabled_reason`` are set by the automatic
    # guard, by ``revoke_personal_durable_grants`` (#4461), or by the
    # ``webhooks.0018`` upgrade repair of a webhook stored with no signing secret
    # (#2935) — never by a human PATCH — so the UI can distinguish "an admin paused
    # this" from "TruePPM gave up on this" from "the registrant's credentials were
    # revoked" from "there was no secret to sign with".
    consecutive_failures = models.PositiveIntegerField(
        default=0,
        help_text="Terminal delivery failures since the last success. Resets to 0 "
        "on any successful delivery.",
    )
    last_failure_at = models.DateTimeField(null=True, blank=True)
    # Start of the current failure streak; internal, not serialized. Reset with
    # the counter on success or re-enable. Backs the wall-clock floor.
    first_failure_at = models.DateTimeField(null=True, blank=True, editable=False)
    last_failure_reason = models.CharField(max_length=255, blank=True, default="")
    disabled_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="When the automatic failure guard, or a credential-revocation "
        "sweep (password reset, off-boarding, or revoke_api_tokens --user/"
        "--all-personal/--all), deactivated this subscription. Null when it is "
        "active, or when an admin deactivated it by hand.",
    )
    disabled_reason = models.CharField(max_length=255, blank=True, default="")
    # Per-subscription monotonic counter for outgoing deliveries (#664). Lives on
    # the subscription, NOT derived from WebhookDelivery rows, because the
    # retention purge (ADR-0081) deletes terminal deliveries — deriving the next
    # value from the delivery table would reuse sequence numbers after a purge
    # and silently corrupt the consumer-side gap-detection contract.
    delivery_sequence = models.BigIntegerField(default=0, editable=False)
    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
    )

    class Meta:
        indexes = [
            models.Index(fields=["project", "is_active"], name="webhook_project_active_idx"),
            models.Index(fields=["program", "is_active"], name="webhook_program_active_idx"),
        ]
        constraints = [
            models.CheckConstraint(
                condition=(
                    models.Q(project__isnull=False, program__isnull=True, user__isnull=True)
                    | models.Q(project__isnull=True, program__isnull=False, user__isnull=True)
                    | models.Q(project__isnull=True, program__isnull=True, user__isnull=False)
                ),
                name="webhook_scope_xor",
            ),
            # #2935: every delivery is signed, so a subscription with no stored
            # secret can only ever terminally fail. The serializer already
            # generates or requires one; this holds the same invariant for every
            # other writer (a fixture, ``.update()``, an extension).
            models.CheckConstraint(
                condition=~models.Q(secret_ciphertext=b""),
                name="webhook_secret_present",
            ),
        ]

    def __str__(self) -> str:
        return f"Webhook {self.id} → {self.url}"

    @property
    def is_program_scoped(self) -> bool:
        """True when this webhook fires for events on any project in a program."""
        return self.program_id is not None

    @property
    def secret(self) -> str:
        """The plaintext HMAC signing secret, decrypted from ``secret_ciphertext``.

        Server-side only — it is never serialized to a client (the API echoes an
        auto-generated secret exactly once at create time and a ``secret_set``
        boolean thereafter). Returns ``""`` when no secret is stored, which the
        delivery task treats as a configuration error rather than signing with an
        empty key.
        """
        if not self.secret_ciphertext:
            return ""
        return decrypt_secret(self.secret_ciphertext)

    @secret.setter
    def secret(self, plaintext: str) -> None:
        """Fernet-encrypt ``plaintext`` into ``secret_ciphertext`` (#2885).

        A setter rather than an explicit ``set_secret()`` method so every existing
        write path — ``Webhook.objects.create(secret=...)``, DRF's
        ``setattr``-based ``ModelSerializer.update``, and fixtures — keeps working
        against the encrypted column with no call-site change. Writing a new value
        is the rotation path: the previous ciphertext is overwritten.
        """
        self.secret_ciphertext = encrypt_secret(plaintext) if plaintext else b""

    @property
    def secret_set(self) -> bool:
        """Whether a signing secret is stored (the only thing the API exposes)."""
        return bool(self.secret_ciphertext)

    def record_delivery_success(self) -> None:
        """Clear the failure counters after a delivery succeeds (#2884).

        Guarded on a non-zero counter so the common case (a healthy webhook
        delivering thousands of events) issues no UPDATE at all. Written with a
        queryset update rather than ``save()`` because the caller holds a delivery
        row, not a lock on the subscription, and two concurrent deliveries to the
        same webhook would otherwise race on a stale in-memory copy.
        """
        if not (self.consecutive_failures or self.last_failure_at or self.disabled_at):
            return
        Webhook.objects.filter(pk=self.pk).update(
            consecutive_failures=0,
            first_failure_at=None,
            last_failure_at=None,
            last_failure_reason="",
        )
        self.consecutive_failures = 0
        self.first_failure_at = None
        self.last_failure_at = None
        self.last_failure_reason = ""

    def record_delivery_failure(self, reason: str) -> bool:
        """Count one *terminal* delivery failure; auto-disable past the threshold.

        Called only when a delivery will never be attempted again — a permanent
        client error, an exhausted retry chain, or an SSRF block. Attempts inside a
        live retry chain must not be counted here, or a single event's five
        attempts would trip the guard on their own.

        The increment uses ``F()`` so concurrent fan-out to the same subscription
        cannot lose a count, then re-reads the committed value to decide whether to
        deactivate. Returns ``True`` when this call deactivated the subscription,
        so the caller can log the transition once.
        """
        now = timezone.now()
        Webhook.objects.filter(pk=self.pk).update(
            consecutive_failures=models.F("consecutive_failures") + 1,
            first_failure_at=Coalesce("first_failure_at", models.Value(now)),
            last_failure_at=now,
            last_failure_reason=reason[:255],
        )
        failures, first_failure_at = Webhook.objects.filter(pk=self.pk).values_list(
            "consecutive_failures", "first_failure_at"
        ).first() or (0, None)
        self.consecutive_failures = failures
        self.first_failure_at = first_failure_at
        self.last_failure_at = now
        self.last_failure_reason = reason[:255]

        if failures < AUTO_DISABLE_CONSECUTIVE_FAILURES:
            return False
        if (
            first_failure_at is not None
            and now - first_failure_at < AUTO_DISABLE_MIN_FAILURE_WINDOW
        ):
            return False
        # Only the first call across the threshold flips the flag, so a webhook
        # already deactivated (by the guard or by an admin) is not re-stamped.
        disabled_reason = (
            f"Automatically deactivated after {failures} consecutive failed "
            f"deliveries. Last failure: {reason}"
        )[:255]
        updated = Webhook.objects.filter(pk=self.pk, is_active=True).update(
            is_active=False,
            disabled_at=now,
            disabled_reason=disabled_reason,
        )
        if updated:
            self.is_active = False
            self.disabled_at = now
            self.disabled_reason = disabled_reason
        return bool(updated)


class WebhookEditor(models.Model):
    """Every user who has ever set a webhook's `url`/`secret`, or re-enabled it
    while disabled (#4461).

    **Additive by design — never overwritten.** `revoke_personal_durable_grants`'s
    sweep must deactivate a webhook for every account whose credential compromise
    could have put the webhook's *current* URL/secret in place, not only the one
    who most recently touched it. A single mutable "last modified by" field looked
    like the obvious shape and was tried first, and it broke on the very next
    edit: a project webhook's update has no registrant check, so any project Admin
    may edit any project webhook (ADR-0076's creator-only rule is program-scoped
    only, #4310). Given a hijacked session (Admin B) repoints `url` to an
    attacker's host, a single mutable field fails two ways once a *different*,
    legitimate admin (A) later touches the row at all:

    - A's own later secret rotation overwrites the stamp to A — B's own password
      reset/off-boarding no longer matches, and the row survives it.
    - Even a PUT that only changes `events` carries the (unchanged, still evil)
      `url` in its body — DRF's serializer treats a present-but-unchanged field
      as "set" — so the stamp flips to A on a write that touched neither field in
      substance.

    A row here is therefore inserted once per (webhook, user) and never deleted
    or reassigned to someone else; a later editor can only ADD their own row, not
    remove this one. `set_at` is refreshed on every qualifying edit by the same
    user (informational — "last confirmed", not "only"), via `update_or_create`.
    The sweep matches `created_by=user OR user in webhook.editors` — both legs,
    because `created_by` is the registrant even if they never edited the row at
    all, and this table is editors, not registrants.

    A row is also inserted when a user flips a disabled webhook's `is_active`
    back to `True` (``WebhookViewSet.perform_update``), even with `url`/`secret`
    untouched: a webhook that is disabled still carries whatever `url`/`secret`
    it had, so re-enabling it restarts delivery to wherever it currently
    points. A second hijacked session that does nothing but re-enable the row
    must be recorded, or its own future containment would miss it despite
    being the one that restarted the leak. *Disabling* is deliberately NOT
    recorded — it only shrinks what is live, the opposite shape.

    Mirrors the shape of ``TaskLabel``/``CommentReaction`` (plain through model,
    UUID PK, ``unique(webhook, user)``) rather than a ``ManyToManyField`` so the
    upsert (``update_or_create``) and the `set_at` timestamp have somewhere to
    live.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    webhook = models.ForeignKey(Webhook, on_delete=models.CASCADE, related_name="editors")
    # CASCADE: a deleted user cannot be the subject of a future credential sweep
    # anyway — unlike Webhook.created_by (SET_NULL), there is no "unattributed but
    # still relevant" state to preserve here.
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    set_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["webhook", "user"], name="uniq_webhook_editor"),
        ]

    def __str__(self) -> str:
        return f"WebhookEditor({self.webhook_id}, {self.user_id})"


class WebhookTokenEditor(models.Model):
    """Every API token that has ever registered a webhook, set its `url`/`secret`,
    or re-enabled it while disabled (#2414).

    :class:`WebhookEditor` records the *person*, which is what a person-wide
    containment lever (password reset, off-boarding, ``revoke_api_tokens``) needs.
    It cannot answer the narrower question a single token revocation asks: "which
    webhooks did *this credential* put in place?" A ``webhooks:manage`` token acts
    as its owner, so ``created_by`` and ``WebhookEditor.user`` name the owner and
    are indistinguishable from the owner's own session edits. Without this row,
    revoking a leaked token left the attacker's webhook live and receiving every
    future event, because revoking one token is deliberately not a sweep of
    everything its owner ever configured.

    Same append-only shape and reasoning as :class:`WebhookEditor` — a later edit
    by anyone else never removes or reassigns a row. ``api_token`` CASCADEs: a
    token row is soft-revoked, never deleted, in normal operation.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    webhook = models.ForeignKey(Webhook, on_delete=models.CASCADE, related_name="token_editors")
    api_token = models.ForeignKey("projects.ApiToken", on_delete=models.CASCADE, related_name="+")
    set_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["webhook", "api_token"], name="uniq_webhook_token_editor"
            ),
        ]

    def __str__(self) -> str:
        return f"WebhookTokenEditor({self.webhook_id}, {self.api_token_id})"


def deactivate_webhooks_set_by_token(api_token_id: uuid.UUID) -> int:
    """Deactivate every active webhook a given API token registered or repointed.

    Called when that one token is revoked (``MyApiTokenViewSet.destroy``), in the
    same transaction as the revocation, so a leaked ``webhooks:manage`` token's
    webhook stops delivering the moment the token does (#2414). Same deactivation
    shape as ``revoke_personal_durable_grants`` (#4461): ``dispatch_webhooks``
    fans out only to ``is_active=True`` rows, and an Admin re-enables the row
    after checking its url/secret. Returns the number of webhooks deactivated.
    """
    return Webhook.objects.filter(
        is_active=True,
        pk__in=WebhookTokenEditor.objects.filter(api_token_id=api_token_id).values("webhook_id"),
    ).update(
        is_active=False,
        disabled_at=timezone.now(),
        disabled_reason="Deactivated: the API token that configured this webhook was revoked.",
    )


def _next_delivery_sequence(webhook_id: uuid.UUID | str, *, count: int = 1) -> int:
    """Atomically allocate the next per-subscription delivery sequence number.

    ``count`` reserves that many consecutive numbers for one batch and returns the last.

    One ``UPDATE ... SET delivery_sequence = delivery_sequence + 1 RETURNING`` (via
    :func:`trueppm_api.core.db.increment_returning`) — a single statement, so there
    is no separate ``SELECT FOR UPDATE`` / ``save()`` round-trip pair and no explicit
    transaction to open (#1545). The UPDATE takes the row's write lock and evaluates
    the increment under it, so concurrent deliveries to the same subscription receive
    strictly increasing, *contiguous* numbers — a gap at the consumer therefore
    signals a genuinely lost event, which is the whole point of the gap-detection
    contract (#664). The UPDATE runs inside the caller's transaction, so the row lock is
    held until that transaction commits or rolls back. ``dispatch_webhooks`` is called
    from inside the write transaction (``ATOMIC_REQUESTS=True``; delivery rows commit
    atomically with the change, #5251), so a dispatch holds each subscription's lock
    from the dispatch to the commit and any other dispatch to the same subscription
    waits. Within ONE ``dispatch_webhooks`` call webhooks are processed in pk order,
    which orders the locks; two dispatches in one transaction to different subscription
    sets are not lock-ordered against each other (batch slip creation:
    ``_close_pending_slips`` -> ``_signal_slip_decided`` emits ``scope_changed``, then
    the new row emits ``scope_change_requested``), so a concurrent transaction taking
    the locks in the opposite order can deadlock. Postgres aborts one transaction and
    it surfaces as a 500; an event is never silently lost. An exception raised outside
    the per-webhook ``try`` rolls back the surrounding write.

    Raises:
        Webhook.DoesNotExist: the subscription was deleted (matches the previous
            ``select_for_update().get()`` behavior).
    """
    from trueppm_api.core.db import increment_returning

    seq = increment_returning(Webhook, "delivery_sequence", webhook_id, by=count)
    if seq is None:
        raise Webhook.DoesNotExist(f"Webhook {webhook_id} does not exist")
    return seq


class DeliveryStatus(models.TextChoices):
    PENDING = "pending", "Pending"
    SUCCESS = "success", "Success"
    FAILED = "failed", "Failed"


class WebhookDelivery(models.Model):
    """Record of a single webhook delivery attempt (or series of retries)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    webhook = models.ForeignKey(
        Webhook,
        on_delete=models.CASCADE,
        related_name="deliveries",
    )
    # ``choices`` documents the subscribable domain events; it is validation-only
    # (no DB constraint), which is what lets the reserved PING_EVENT_TYPE — not a
    # WebhookEventType member because nothing can subscribe to it — be recorded
    # here as a real delivery.
    event_type = models.CharField(max_length=30, choices=WebhookEventType.choices)
    payload = models.JSONField()
    # What a personal webhook's event is about, kept apart from ``payload`` because that is
    # rendered per format (a Slack body holds no ids to check). Read before each attempt to
    # ask whether the registrant may still read it (ADR-1810 §7). Null on every other
    # delivery. Internal: never serialized.
    subject = models.JSONField(null=True, blank=True, editable=False)
    # Monotonic per-subscription sequence, allocated once on INSERT and never
    # changed across retries (the same row keeps its number). Sent to the
    # consumer in the X-TruePPM-Webhook-Sequence header so it can detect gaps
    # and reorder out-of-order events. The default of 0 is only a placeholder
    # for the add-column migration; every row created through save() is assigned
    # a real value >= 1 via _next_delivery_sequence().
    sequence_number = models.BigIntegerField(default=0, editable=False)
    status = models.CharField(
        max_length=10,
        choices=DeliveryStatus.choices,
        default=DeliveryStatus.PENDING,
    )
    response_status = models.SmallIntegerField(null=True, blank=True)
    attempt_count = models.SmallIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=["webhook", "created_at"], name="delivery_webhook_created_idx"),
            models.Index(fields=["status", "created_at"], name="delivery_status_created_idx"),
        ]
        ordering = ["-created_at"]

    def __str__(self) -> str:
        return f"Delivery {self.id} [{self.status}]"

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Allocate the per-subscription sequence on INSERT only, so the number is
        # stable across the Celery retry chain (deliver_webhook re-saves the same
        # row on every attempt and must not re-number it).
        if self._state.adding and not self.sequence_number:
            self.sequence_number = _next_delivery_sequence(self.webhook_id)
        super().save(*args, **kwargs)
