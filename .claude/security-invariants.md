# Security Invariants Registry

Some security rules apply on more than one surface: REST views, WebSocket consumers and
broadcasts, Celery tasks, management commands, the MCP server, the sync protocol, and
MS Project import/export. A fix on one surface is incomplete until every other surface
that must enforce the same rule has been checked, and a reviewer of one diff only sees
the surface in front of them.

One rule per section, each naming every surface that has to enforce it. `architect`,
`rbac-check`, `security-review` and `threat-model` read this file: a design or diff that
touches a rule walks the whole table and reports a surface that does not enforce it as a
finding.

This file is public. It records what is enforced today, not open gaps; a gap goes in a
confidential issue. Entry points and enforcement points name files and symbols, never
line numbers. Paths are relative to `packages/api/src/trueppm_api/`.

## Rule 1: Workspace-wide authority comes only from a stored workspace role

**Rule.** Exporting, destroying, or configuring something of workspace-wide or
catalog-wide scope requires a stored `WorkspaceRole` (or the install operator), never a
role derived from project membership. Any account can create a project and so make itself
its Owner. A program spans projects too, but is the exception: its update, destroy and
export are gated on the caller's program role
(`apps/projects/program_views.py: ProgramViewSet.get_permissions`, `IsProgramAdmin` /
`IsProgramOwner`).

**Why.** A project-derived "org admin" is self-grantable, so a gate built on it is only
`IsAuthenticated` (ADR-0034's #3600 amendment).

| Surface | Entry point | Enforced via |
|---|---|---|
| REST, resource catalog | `apps/resources/views.py: ResourceViewSet.get_permissions` | `apps/workspace/permissions.py: IsWorkspaceAdminStrict` |
| REST, field-level exposure and writes | `apps/resources/serializers.py: ResourceSerializer` | `ResourceSerializer._caller_is_workspace_admin` → `apps/workspace/permissions.py: is_workspace_admin` |
| REST, identity provider configuration | `apps/sso/views.py: SsoProviderCollectionView` and its sibling admin views | `IsNotTokenAuthenticated` + `IsWorkspaceAdminStrict` |
| REST, install-operator settings | `apps/access/permissions.py: IsWorkspaceOperator` callers | `apps/access/permissions.py: is_workspace_operator` |
| Agent controls | `apps/agents/control.py: is_workspace_admin` | the stored role, through `apps/workspace/permissions.py: workspace_role_for_user` |
| MCP server | `packages/mcp/src/trueppm_mcp/client.py: TruePPMClient` | no path of its own: it calls the REST API with the caller's token, so the REST rows apply |

A new gate picks `IsWorkspaceAdminStrict` for work an owner should be able to delegate
and `IsWorkspaceOperator` for work only whoever runs the install may do.

## Rule 2: A public share link is minted and served only while sharing policy allows it

**Rule.** No path creates a share link the effective `public_sharing` policy (ADR-0135)
forbids, and no public read serves one once it is revoked, expired, its project is
trashed, its creator is deactivated, or sharing is turned off.

**Why.** Minting and serving are separate gates. A check that lives only in a view is
missed by every caller that is not that view (#2781, #3049).

| Surface | Entry point | Enforced via |
|---|---|---|
| Service (the shared mint) | `apps/projects/share_services.py: mint_share_link` | `public_sharing_allowed`, checked before the row is written |
| REST mint | `apps/projects/share_views.py: ProjectShareLinkListCreateView.post` | instance switch and policy pre-check, then `mint_share_link` |
| Management command | `apps/projects/management/commands/create_demo_share_link.py` | `mint_share_link` |
| Seed import | `apps/projects/seed/importer.py` | `mint_share_link` |
| Public read (board, schedule, status update) | `apps/projects/share_views.py: _serve_public_share` | `_serve_public_share_inner`: instance switch, revoked, creator active, expired, project trashed, policy |
| Credential containment (off-boarding, password reset, `revoke_api_tokens`) | `apps/access/services.py: revoke_personal_durable_grants` | sets `revoked_at`, which the public read honors |

## Rule 3: Live project events reach only current Member+ subscribers

**Rule.** A socket receives a project's events only while its account is active and holds
a role that may subscribe. Losing either closes the socket. A broadcast payload is
forwarded unchanged to every subscriber, so it must carry nothing that any one of them
may not read.

**Why.** Membership is read at connect, so every later revocation has to reach the open
socket, and there is no per-recipient filter after the send.

| Surface | Entry point | Enforced via |
|---|---|---|
| WebSocket connect and replay | `apps/sync/consumers.py: ProjectConsumer.websocket_connect` | `apps/access/permissions.py: role_can_subscribe_live`, then `apps/sync/ws_auth.py: recheck_after_join`; replay runs only on the admitted socket |
| REST (tells the client whether to dial) | `apps/projects/serializers.py` field `can_subscribe_live` | the same `role_can_subscribe_live` |
| Send side (views, services, Celery tasks) | `apps/sync/broadcast.py: broadcast_board_event` | group per project; callers defer with `transaction.on_commit`; the payload rule is per call site |
| Membership removed or demoted | `apps/access/signals.py` receivers | `apps/sync/broadcast.py: evict_project_connection` |
| Account deactivated | `apps/access/signals.py: _evict_on_account_deactivation` | `evict_all_live_project_sockets` |
| Password reset | `core/password_reset.py` | `evict_all_live_project_sockets` |
| Management commands (`revoke_api_tokens`, `create_admin`) | `apps/access/management/commands/` | `evict_all_live_project_sockets` |
| Project moved to Trash | `apps/projects/services.py` (the `project_deleted` broadcast site) | `apps/sync/broadcast.py: evict_project_group` |

## Rule 4: Inline `owners` on a task write carry no authority of their own

**Rule.** Writing assignments inline on a task is allowed exactly when the surrounding
task write is (ADR-0774), and binds only people the project already knows. Every surface
that accepts a task write applies its own endpoint gate and the same roster scoping. A
file import may also create new resources, within its cap; it never binds an existing
person the project does not know.

**Why.** Because the field inherits the endpoint's gate, a new task-write surface with a
weaker gate silently becomes a weaker assignment path. `Resource` is workspace-global,
so an unscoped id could bind a stranger.

| Surface | Entry point | Enforced via |
|---|---|---|
| REST create and update | `apps/projects/views.py: TaskViewSet.get_permissions` | `IsProjectPlanAuthor` on create, `IsProjectMemberWriteOrOwn` on update; `TaskSerializer._resolve_owners` scopes to the roster |
| REST bulk | `apps/projects/views.py: TaskBulkView` → `apps/projects/task_bulk.py` | `IsProjectPlanAuthor`, per-row `can_user_edit_task`; `TaskSerializer` |
| Sync upload | `apps/sync/upload.py: apply_task_changes` | `can_user_author_plan` for a new row, `can_user_edit_task` otherwise; `TaskSerializer` |
| MS Project import | `apps/msproject/views.py: MsProjectImportView` | `IsProjectAdmin`; `apps/msproject/importer.py: _build_people_index` binds only to this project's roster and members |
| CSV/Excel import | `apps/csvimport/views.py: CsvImportView` → `apps/csvimport/tasks.py` | `IsProjectAdmin` (and `_require_project_import_role`); the shared `apps/msproject/importer.py: import_project` scoping |
| Jira import | `apps/jiraimport/views.py: JiraImportView` → `apps/jiraimport/tasks.py` | `IsProjectAdmin` (and `_require_project_admin`); the shared `import_project` scoping |
| Seed import (creates new projects) | `apps/projects/program_views.py: ProgramViewSet.import_seed` → `apps/projects/seed/importer.py: _assign_resources` | `IsAuthenticated`, caller owns the new program; no existing roster, so `_resolve_resources` creates fresh resources and `_resolve_accounts` drops pre-existing users other than the owner. The server-curated sample and operator command paths bind by their own payload |
| Recurrence sweep (system) | `apps/projects/services.py` → `apps/resources/services.py: apply_task_owners` | no request principal; copies the template task's own assignments |
| Dedicated assignment routes | `apps/resources/views.py: TaskResourceViewSet` | `CanAssignResource` (removal goes only through here) |

## Adding a rule

1. State the behavior that must hold, for which principals, and why.
2. Walk every surface: REST, WebSocket, Celery, management commands, MCP, sync, import
   and export, extension points.
3. Open each file and confirm the enforcement before writing its row.
4. Prefer one shared implementation and point every row at it.

A change that adds a new entry point adds its row to every rule that applies, in the same
change.
