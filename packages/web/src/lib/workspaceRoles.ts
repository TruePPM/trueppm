/**
 * Workspace role ordinals — mirrors `WorkspaceRole` in `apps/workspace/models.py`
 * (ADR-0072 100-unit banding). Render-gates only; the server is always authoritative.
 *
 * The workspace ladder and the project ladder (`lib/roles.ts`) share the ordinals
 * 100 / 300 / 400 and are both plain numbers on the wire, so comparing a workspace
 * role against `ROLE_ADMIN` (or a project role against `WORKSPACE_ADMIN_ROLE`)
 * type-checks and gives the right answer by coincidence. Decision (#2493): keep the
 * ordinals and forbid raw role literals instead — every ordinal comes from this module
 * or `lib/roles.ts`, enforced by `src/test/roleLiterals.test.ts`. Disjoint ranges
 * would be a second contract-breaking renumber, and branded types would cost a cast
 * at every API boundary for a hazard no current comparison exhibits. Revisit if either
 * ladder gains a tier the other lacks above the bottom rung.
 */

/** `WorkspaceRole.MEMBER`. */
export const WORKSPACE_MEMBER_ROLE = 100;

/**
 * `WorkspaceRole.ADMIN`. Workspace-scoped settings writes gate on
 * `role >= WorkspaceRole.ADMIN` server-side (`IsWorkspaceAdmin`).
 */
export const WORKSPACE_ADMIN_ROLE = 300;

/**
 * `WorkspaceRole.OWNER`. Transfer ownership, export and hard-delete gate on
 * `role >= WorkspaceRole.OWNER` server-side (`IsWorkspaceOwner`).
 */
export const WORKSPACE_OWNER_ROLE = 400;
