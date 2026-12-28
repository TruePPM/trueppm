"""URL routing for /api/v1/me/notifications/ and /api/v1/me/notification-preferences/."""

from __future__ import annotations

from django.urls import path

from .digest_recipient_views import (
    DigestUnsubscribeView,
    ProgramDigestRecipientDetailView,
    ProgramDigestRecipientListView,
)
from .views import (
    LegacyWorkspaceEmailHealthView,
    MyNotificationSettingsView,
    NotificationPreferenceViewSet,
    NotificationViewSet,
    ProjectNotificationPreferenceView,
    WorkspaceEmailHealthView,
    WorkspaceEmailSettingsView,
    WorkspaceEmailTestView,
)

urlpatterns = [
    # Notification inbox
    path(
        "me/notifications/",
        NotificationViewSet.as_view({"get": "list"}),
        name="me-notifications-list",
    ),
    path(
        "me/notifications/<uuid:pk>/",
        NotificationViewSet.as_view({"get": "retrieve", "patch": "partial_update"}),
        name="me-notifications-detail",
    ),
    # Per-notification snooze / un-snooze (ADR-0216 §1). Explicit path because
    # this app wires the viewset with as_view() rather than a router, so @action
    # isn't auto-routed.
    path(
        "me/notifications/<uuid:pk>/snooze/",
        NotificationViewSet.as_view({"post": "snooze"}),
        name="me-notifications-snooze",
    ),
    path(
        "me/notifications/mark-all-read/",
        NotificationViewSet.as_view({"post": "mark_all_read"}),
        name="me-notifications-mark-all-read",
    ),
    # Notification preference matrix
    path(
        "me/notification-preferences/",
        NotificationPreferenceViewSet.as_view({"get": "list"}),
        name="me-notification-preferences-list",
    ),
    # Signal-only / everything preset (#855). Explicit path because this app wires
    # the viewset with as_view() rather than a router, so @action isn't auto-routed.
    # pagination_class=None is load-bearing for the published schema, not for
    # runtime (the action never calls paginate_queryset). drf-spectacular wraps any
    # many=True response in the *view's* paginator, so the sibling list route's
    # pagination leaked onto this action and re-published the wrong response shape
    # — PaginatedNotificationPreferenceList — even once the many=True response was
    # declared correctly (#2840). The handler returns the whole matrix as a bare
    # JSON array. Set here rather than as an @action initkwarg because this app
    # wires the viewset with as_view(), where @action kwargs are never applied.
    path(
        "me/notification-preferences/apply-preset/",
        NotificationPreferenceViewSet.as_view({"post": "apply_preset"}, pagination_class=None),
        name="me-notification-preferences-apply-preset",
    ),
    path(
        "me/notification-preferences/<int:pk>/",
        NotificationPreferenceViewSet.as_view({"patch": "partial_update"}),
        name="me-notification-preferences-detail",
    ),
    # Account-wide notification settings — Do-Not-Disturb switch (#1707, ADR-0292)
    path(
        "me/notification-settings/",
        MyNotificationSettingsView.as_view(),
        name="me-notification-settings",
    ),
    # Project-scoped routing matrix + quiet hours (#522)
    path(
        "projects/<uuid:pk>/notification-preferences/",
        ProjectNotificationPreferenceView.as_view(),
        name="project-notification-preferences",
    ),
    # Who a program's managers send its weekly digest to, and the signed-out opt-out (#2705)
    path(
        "programs/<uuid:program_pk>/digest-recipients/",
        ProgramDigestRecipientListView.as_view(),
        name="program-digest-recipients",
    ),
    path(
        "programs/<uuid:program_pk>/digest-recipients/<uuid:pk>/",
        ProgramDigestRecipientDetailView.as_view(),
        name="program-digest-recipient-detail",
    ),
    path(
        "digest-unsubscribe/",
        DigestUnsubscribeView.as_view(),
        name="digest-unsubscribe",
    ),
    # Workspace Email & SMTP — writable transport config (#712, ADR-0213),
    # upgrading the #639 read-only status surface at the same path.
    path(
        "workspace/email-settings/",
        WorkspaceEmailSettingsView.as_view(),
        name="workspace-email-settings",
    ),
    path(
        "workspace/email-settings/send-test/",
        WorkspaceEmailTestView.as_view(),
        name="workspace-email-settings-send-test",
    ),
    # Email health has one home, /health/email/ (#4485): the Prometheus gauges at
    # the root (observability app) and the SPF/DKIM/DMARC posture here.
    path(
        "health/email/deliverability/",
        WorkspaceEmailHealthView.as_view(),
        name="email-deliverability",
    ),
    # Deprecated 0.4 alias of the route above; earliest removal 0.6.
    path(
        "workspace/email-settings/health/",
        LegacyWorkspaceEmailHealthView.as_view(),
        name="workspace-email-settings-health",
    ),
]
