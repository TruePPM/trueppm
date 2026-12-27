/**
 * The getting-started checklist's pure model (#1413, #3134 `T7`, #3272 `D16`).
 *
 * Four fixed items (design `G`; the fourth added by the 2026-11-23 design update).
 * Each is a first-run milestone (`D15`): a would-be fifth item that is upkeep of a plan
 * ("link your dependencies", "set a baseline") belongs to ADR-0799's derived Next strip,
 * which is continuous, not to this terminal ledger. "Set a commitment" is here because
 * project health cannot be computed without one (ADR-1464). Rows never reorder
 * and never leave (`D8`).
 */

/** `GET /auth/me/getting-started/` — mirrors `GettingStartedSerializer`. */
export interface GettingStartedFacts {
  project_count: number;
  teammate_invited: boolean;
  schedule_project_id: string | null;
  schedule_has_items: boolean;
  schedule_has_dependencies: boolean;
  /** That project has a commitment from any source: baseline, its own date, program target. */
  commitment_set: boolean;
}

export type ChecklistItemState = 'not-started' | 'partial' | 'done';

export interface ChecklistItem {
  key: 'project' | 'invite' | 'schedule' | 'commitment';
  label: string;
  to: string;
  state: ChecklistItemState;
  /** Visible status text (`D9`: every state has a text carrier). */
  status: string | null;
}

/**
 * Whether the checklist mounts at all.
 *
 * `T7` sequences it after the rail's "No projects yet" empty state by
 * `projectCount > 0`: three of the four items are not actionable before a project
 * exists, so its first appearance is a receipt (item 1 already Done), never a nag.
 * Mutually exclusive with the rail empty state by construction — this function
 * never consults that surface, and that surface never consults this one.
 *
 * `D16` / #3272 Option A: the audience is workspace admins only. `=== true`, not
 * `!== false`, on purpose: `useIsWorkspaceAdmin()` is `null` while `/auth/me` is
 * loading and when the payload carries no role, and for a dismissible teaching
 * panel a late mount (or none) is a smaller harm than a flash-then-vanish or a
 * nag shown to a contributor. The cost is stated: a stale or field-less payload
 * hides the panel for a real admin, silently.
 */
export function showChecklist(args: {
  isWorkspaceAdmin: boolean | null;
  dismissed: boolean;
  projectCount: number;
}): boolean {
  return eligibleForChecklist(args) && !args.dismissed;
}

/**
 * Whether the user may see the checklist at all, dismissed or not. The user
 * menu's re-open row (`D6`) is gated on this, so a non-admin has nothing to
 * dismiss and no row that would restore a panel that will not render (#3272).
 */
export function eligibleForChecklist(args: {
  isWorkspaceAdmin: boolean | null;
  projectCount: number;
}): boolean {
  return args.isWorkspaceAdmin === true && args.projectCount > 0;
}

export function deriveChecklistItems(facts: GettingStartedFacts): ChecklistItem[] {
  const hasProject = facts.project_count > 0;
  const scheduleState: ChecklistItemState = facts.schedule_has_dependencies
    ? 'done'
    : facts.schedule_has_items
      ? 'partial'
      : 'not-started';
  const statusFor = (state: ChecklistItemState): string | null =>
    state === 'done' ? 'Done' : state === 'partial' ? '1 of 2' : null;
  return [
    {
      key: 'project',
      label: 'Create a project',
      to: '/',
      state: hasProject ? 'done' : 'not-started',
      status: statusFor(hasProject ? 'done' : 'not-started'),
    },
    {
      key: 'invite',
      label: 'Invite a teammate',
      to: '/settings?invite=1#members',
      state: facts.teammate_invited ? 'done' : 'not-started',
      status: statusFor(facts.teammate_invited ? 'done' : 'not-started'),
    },
    {
      key: 'schedule',
      // Deliberately not ROW_VOCABULARY.empty's copy: that empty state already
      // teaches the timeline/critical-path lesson on the destination (#1413 E3).
      label: 'Build a schedule',
      to: facts.schedule_project_id ? `/projects/${facts.schedule_project_id}/schedule` : '/',
      state: scheduleState,
      status: statusFor(scheduleState),
    },
    {
      key: 'commitment',
      label: 'Set a commitment',
      to: facts.schedule_project_id
        ? `/projects/${facts.schedule_project_id}/overview?commitment=1`
        : '/',
      state: facts.commitment_set ? 'done' : 'not-started',
      status: statusFor(facts.commitment_set ? 'done' : 'not-started'),
    },
  ];
}

/** Items not yet done — the re-open row's residual counter (`D6`). */
export function remainingCount(items: readonly ChecklistItem[]): number {
  return items.filter((i) => i.state !== 'done').length;
}

/** The counter paragraph's text, e.g. `1 of 4 done`. */
export function progressText(items: readonly ChecklistItem[]): string {
  const done = items.length - remainingCount(items);
  return `${done} of ${items.length} done`;
}
