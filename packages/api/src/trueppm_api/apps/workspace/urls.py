"""URL routing for the workspace app (#517/#518/#519, ADR-0087)."""

from __future__ import annotations

from django.urls import path

from trueppm_api.apps.workspace.views import (
    GroupDetailView,
    GroupListView,
    GroupMemberAddView,
    GroupMemberRemoveView,
    GroupProjectAddView,
    GroupProjectRemoveView,
    InviteAcceptView,
    InviteLinkRedeemView,
    TransferOwnershipView,
    WorkspaceAuditEventListView,
    WorkspaceCapabilitiesView,
    WorkspaceExportDetailView,
    WorkspaceExportDownloadView,
    WorkspaceExportView,
    WorkspaceInviteBulkView,
    WorkspaceInviteDetailView,
    WorkspaceInviteLinkView,
    WorkspaceInviteListView,
    WorkspaceInviteResendAllView,
    WorkspaceInviteResendView,
    WorkspaceLogoView,
    WorkspaceMemberDetailView,
    WorkspaceMemberListView,
    WorkspaceMemberSetPasswordLinkView,
    WorkspaceMethodologyProvenanceView,
    WorkspaceOnboardingView,
    WorkspaceSettingsView,
)

urlpatterns = [
    # #517 — General settings (singleton); DELETE = hard delete (#641, ADR-0174)
    path("workspace/", WorkspaceSettingsView.as_view(), name="workspace-settings"),
    # ADR-1460 — the area switches alone; MCP-readable (mcp:read tokens)
    path(
        "workspace/capabilities/",
        WorkspaceCapabilitiesView.as_view(),
        name="workspace-capabilities",
    ),
    path(
        "workspace/methodology-provenance/",
        WorkspaceMethodologyProvenanceView.as_view(),
        name="workspace-methodology-provenance",
    ),
    # First-run onboarding state; ADMIN+ on every method
    path(
        "workspace/onboarding/",
        WorkspaceOnboardingView.as_view(),
        name="workspace-onboarding",
    ),
    # #969 — Workspace logo (ADR-0149); GET public, POST/DELETE admin
    path("workspace/logo/", WorkspaceLogoView.as_view(), name="workspace-logo"),
    # #641 — Lifecycle (ADR-0174)
    path(
        "workspace/transfer-ownership/",
        TransferOwnershipView.as_view(),
        name="workspace-transfer-ownership",
    ),
    path("workspace/export/", WorkspaceExportView.as_view(), name="workspace-export"),
    path(
        "workspace/export/<uuid:job_id>/",
        WorkspaceExportDetailView.as_view(),
        name="workspace-export-detail",
    ),
    path(
        "workspace/export/<uuid:job_id>/download/",
        WorkspaceExportDownloadView.as_view(),
        name="workspace-export-download",
    ),
    # #859 — Operational audit log (ADR-0157); Owner/Admin read-only
    path(
        "workspace/audit-events/",
        WorkspaceAuditEventListView.as_view(),
        name="workspace-audit-events",
    ),
    # #518 — Members
    path("workspace/members/", WorkspaceMemberListView.as_view(), name="workspace-members"),
    path(
        "workspace/members/<int:user_id>/",
        WorkspaceMemberDetailView.as_view(),
        name="workspace-member-detail",
    ),
    # #2927 — admin-issued set-password link (recovery for SSO-only members)
    path(
        "workspace/members/<int:user_id>/send-set-password-link/",
        WorkspaceMemberSetPasswordLinkView.as_view(),
        name="workspace-member-send-set-password-link",
    ),
    # #518 — Invites
    path("workspace/invites/", WorkspaceInviteListView.as_view(), name="workspace-invites"),
    path(
        "workspace/invites/accept/",
        InviteAcceptView.as_view(),
        name="workspace-invite-accept",
    ),
    # #1410 — shareable link redemption. Under invites/accept/ on purpose: the edge
    # auth rate limit matches that prefix, so this public route inherits it.
    path(
        "workspace/invites/accept/link/",
        InviteLinkRedeemView.as_view(),
        name="workspace-invite-link-redeem",
    ),
    # #1410 — multi-invite for the first-run setup step
    path(
        "workspace/invites/bulk/",
        WorkspaceInviteBulkView.as_view(),
        name="workspace-invite-bulk",
    ),
    path(
        "workspace/invite-link/",
        WorkspaceInviteLinkView.as_view(),
        name="workspace-invite-link",
    ),
    # #969 — Resend invite emails (ADR-0149); bulk route before the uuid detail route
    path(
        "workspace/invites/resend-all/",
        WorkspaceInviteResendAllView.as_view(),
        name="workspace-invite-resend-all",
    ),
    path(
        "workspace/invites/<uuid:invite_id>/resend/",
        WorkspaceInviteResendView.as_view(),
        name="workspace-invite-resend",
    ),
    path(
        "workspace/invites/<uuid:invite_id>/",
        WorkspaceInviteDetailView.as_view(),
        name="workspace-invite-detail",
    ),
    # #519 — Groups & teams
    path("workspace/groups/", GroupListView.as_view(), name="workspace-groups"),
    path(
        "workspace/groups/<uuid:group_id>/",
        GroupDetailView.as_view(),
        name="workspace-group-detail",
    ),
    path(
        "workspace/groups/<uuid:group_id>/members/",
        GroupMemberAddView.as_view(),
        name="workspace-group-members",
    ),
    path(
        "workspace/groups/<uuid:group_id>/members/<int:user_id>/",
        GroupMemberRemoveView.as_view(),
        name="workspace-group-member-detail",
    ),
    path(
        "workspace/groups/<uuid:group_id>/projects/",
        GroupProjectAddView.as_view(),
        name="workspace-group-projects",
    ),
    path(
        "workspace/groups/<uuid:group_id>/projects/<uuid:project_id>/",
        GroupProjectRemoveView.as_view(),
        name="workspace-group-project-detail",
    ),
]
