import type { Task, TaskStatus } from '@/types';
import {
  resolveBoardLayout,
  type BoardGroupMode,
  type BoardLayoutVariant,
} from '@/hooks/useBoardToolbarPrefs';
import { isTabVisibleForMethodology } from '@/features/shell/methodologyTabs';
import { epicLaneId, primaryAssigneeLaneId, sprintLaneId } from '../grouping';
import type { EmptyReason } from './emptyReason';

/**
 * The layout on screen. The phone's "Switch to Queue" (#4305) wins for this visit only,
 * so the stored desktop choice survives a look at the backlog on a phone.
 */
export function resolveEffectiveLayout(
  prefs: { layout: BoardLayoutVariant; layoutExplicit: boolean },
  isMobile: boolean,
  mobileQueueOverride: boolean,
): BoardLayoutVariant {
  if (isMobile && mobileQueueOverride) return 'queue';
  return resolveBoardLayout(prefs.layout, prefs.layoutExplicit, isMobile);
}

/**
 * Sprint grouping is withheld where the methodology hides sprints. The stored
 * preference is per user, so it is only overridden here, never rewritten.
 */
export function resolveGroupMode(
  stored: BoardGroupMode,
  methodology: Parameters<typeof isTabVisibleForMethodology>[1] | null | undefined,
): { sprintGroupingAvailable: boolean; groupMode: BoardGroupMode } {
  const sprintGroupingAvailable =
    !methodology || isTabVisibleForMethodology('sprints', methodology);
  return {
    sprintGroupingAvailable,
    groupMode: stored === 'sprint' && !sprintGroupingAvailable ? 'phase' : stored,
  };
}

/**
 * Whether the surface in front of the user draws any card at all. Each layout draws
 * from a different collection, so asking the wrong one would blame facets for a
 * board that is empty without them.
 */
export function boardSurfaceHasCards({
  layout,
  isMobile,
  queueTasks,
  columns,
  mobileTasksByStatus,
  lanes,
  phaseTaskMap,
}: {
  layout: BoardLayoutVariant;
  isMobile: boolean;
  queueTasks: readonly Task[];
  columns: readonly { status: TaskStatus }[];
  mobileTasksByStatus: Record<TaskStatus, readonly Task[]>;
  lanes: readonly { id: string }[];
  phaseTaskMap: ReadonlyMap<string, Record<string, readonly Task[]>>;
}): boolean {
  if (layout === 'queue') return queueTasks.length > 0;
  if (isMobile) return columns.some((c) => mobileTasksByStatus[c.status].length > 0);
  return lanes.some((l) =>
    Object.values(phaseTaskMap.get(l.id) ?? {}).some((cards) => cards.length > 0),
  );
}

/**
 * "Show all" leaves the iteration alone while it still has cards to show, so the way out
 * of the "mine" empty state does not also widen the sprint. The queue ignores iteration.
 */
export function keepsIterationOnShowAll(
  layout: BoardLayoutVariant,
  reason: EmptyReason | null,
): boolean {
  return layout === 'queue' || (reason?.kind === 'mine' && !reason.scopeEmpty);
}

/** The iteration an empty state names, or `null` when the board is not scoped to one. */
export function emptyStateIteration(
  selectedSprintId: string | null,
  name: string | undefined,
  label: { lower: string; lowerPlural: string },
) {
  if (!selectedSprintId) return null;
  return { name, label: label.lower, labelPlural: label.lowerPlural };
}

/**
 * True when a drop landed in a different assignee, epic or sprint lane. Drag-to-reassign
 * is deferred, so the lane never changes that field and the caller must say so.
 * Sprint lanes (608) are read-only the same way: only the sprint *view* assigns one, so a
 * drop landing the card in the lane it is about to join needs no hint.
 */
export function isReassignDeferred(
  task: Task,
  targetLaneId: string,
  groupMode: BoardGroupMode,
  assignSprintId: string | undefined,
): boolean {
  if (groupMode === 'sprint') return targetLaneId !== (assignSprintId ?? sprintLaneId(task));
  if (groupMode === 'assignee') return targetLaneId !== primaryAssigneeLaneId(task);
  return groupMode === 'epic' && targetLaneId !== epicLaneId(task);
}

/** The hint for a deferred reassign that moved nothing else. */
export function reassignDeferredNotice(
  taskName: string,
  groupMode: BoardGroupMode,
  iterationLower: string,
): string {
  let noun = 'assignee';
  if (groupMode === 'sprint') noun = iterationLower;
  else if (groupMode === 'epic') noun = 'epic';
  return `Drag-to-reassign isn't available yet — open ${taskName} to change its ${noun}.`;
}
