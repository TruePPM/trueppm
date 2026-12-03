/**
 * "Schedule selected…" placement (ADR-1485 D5, #5132) — the client half's pure logic.
 *
 * The server places; this file only decides which tasks to name as unlinked, which
 * `unlinked` choice to preselect, and how to say what happened. It computes no dates:
 * the engine places every task after its predecessors in one recalculation.
 */
import type { TaskBulkPlacementResult, PlacementUnlinkedChoice } from '@/hooks/useTaskMutations';
import type { Task, TaskLink, TaskSourceKind } from '@/types';

export const PLACEMENT_CHOICES: ReadonlyArray<{ value: PlacementUnlinkedChoice; label: string }> = [
  { value: 'leave', label: 'Leave them undated' },
  { value: 'chain_in_list_order', label: 'Chain them in list order' },
  { value: 'start_on_floor', label: 'Start them on the floor date' },
];

/** Selected tasks with no dependency edge in either direction, in list order. */
export function unlinkedTasks(tasks: readonly Task[], links: readonly TaskLink[]): Task[] {
  const linked = new Set<string>();
  for (const link of links) {
    linked.add(link.sourceId);
    linked.add(link.targetId);
  }
  return tasks.filter((t) => !linked.has(t.id));
}

/** Sources whose rows arrive in the file's outline order. */
const OUTLINE_ORDERED_SOURCES: ReadonlySet<TaskSourceKind> = new Set<TaskSourceKind>([
  'msproject_import',
  'csv_import',
  'jira_import',
  'seed_import',
]);

/**
 * First-use suggestion: chain when every unlinked task came from an import that
 * carried an outline order (the list order then means something), otherwise leave
 * them alone — the choice that writes nothing a person did not ask for.
 */
export function suggestedChoice(unlinked: readonly Task[]): PlacementUnlinkedChoice {
  if (
    unlinked.length > 1 &&
    unlinked.every((t) => t.sourceKind !== undefined && OUTLINE_ORDERED_SOURCES.has(t.sourceKind))
  ) {
    return 'chain_in_list_order';
  }
  return 'leave';
}

/**
 * The per-user, per-project key for the last choice (D5: client-side, no server field).
 * Returns null when there is no person to key it to — on a shared-credential
 * deployment (rule 431) the stored value would be the last visitor's, so the
 * preference is neither read nor written there.
 */
export function placementPreferenceKey(
  userId: string | number | null | undefined,
  projectId: string | null,
  sharedLogin: boolean,
): string | null {
  if (sharedLogin || userId === null || userId === undefined || !projectId) return null;
  return `trueppm.schedule.placeUnlinked.${String(userId)}.${projectId}`;
}

const VALID: ReadonlySet<string> = new Set(PLACEMENT_CHOICES.map((c) => c.value));

export function readPlacementPreference(key: string | null): PlacementUnlinkedChoice | null {
  if (!key) return null;
  try {
    const v = window.localStorage.getItem(key);
    return v !== null && VALID.has(v) ? (v as PlacementUnlinkedChoice) : null;
  } catch {
    return null;
  }
}

export function writePlacementPreference(
  key: string | null,
  choice: PlacementUnlinkedChoice,
): void {
  if (!key) return;
  try {
    window.localStorage.setItem(key, choice);
  } catch {
    // Storage can be unavailable (private window, blocked site data); the choice
    // still applies to this placement.
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const REASONS: Record<string, string> = {
  phase: 'a phase',
  started: 'already started',
  forbidden: 'you cannot edit it',
  chain_forbidden: 'chaining needs the dependency permission',
  commitment_slip_requires_acceptance: 'waiting for the sprint owner to accept',
  slip_reason_required: 'moves committed work past the sprint end; add a reason',
  not_found: 'no longer exists',
  id_unavailable: 'not available',
  invalid: 'refused',
  conflict: 'changed by someone else',
};

/**
 * Whether the caller may accept a slip the placement refused for want of a reason,
 * so the sheet asks for one. Only the server knows the caller's accept authority;
 * it says so with `slip_reason_required`, never with the generic `invalid`.
 */
export function needsSlipReason(result: TaskBulkPlacementResult): boolean {
  return result.unplaceable.some((u) => u.code === 'slip_reason_required');
}

/** One sentence that states what the placement did, for the sheet's live region. */
export function placementResultLine(result: TaskBulkPlacementResult): string {
  const parts: string[] = [];
  const chained = result.placed.filter((p) => p.chained).length;
  parts.push(
    `Placed ${plural(result.placed.length, 'task', 'tasks')} from ${result.floor_date}` +
      (chained > 0 ? `, ${chained} chained in list order` : '') +
      '.',
  );
  if (result.left_undated.length > 0) {
    parts.push(`${plural(result.left_undated.length, 'task', 'tasks')} left undated.`);
  }
  if (result.unplaceable.length > 0) {
    const named = result.unplaceable
      .map((u) => `${u.name ?? 'Unknown task'} (${REASONS[u.code] ?? u.code})`)
      .join(', ');
    parts.push(`Not placed: ${named}.`);
  }
  if (result.placed.length > 0) parts.push('Dates update after the schedule recalculates.');
  return parts.join(' ');
}
