import type { DeliveryMode, GovernanceClass, Task } from '@/types';

/**
 * The subtree root plus, when cascading, every descendant — resolved through
 * `parentId` rather than `wbs_path`.
 *
 * For the scope sentence only. What a cascade would change comes from the server's dry
 * run (`useTaskClassificationState`), never from a copy of its rule here.
 *
 * Returned in the order the walk reaches them, root first.
 */
export function resolveSubtree(tasks: Task[], subtreeId: string, cascade: boolean): Task[] {
  const root = tasks.find((t) => t.id === subtreeId);
  if (!root) return [];
  if (!cascade) return [root];

  const childIds = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.parentId) continue;
    const siblings = childIds.get(task.parentId);
    if (siblings) siblings.push(task);
    else childIds.set(task.parentId, [task]);
  }

  const out: Task[] = [];
  const queue: Task[] = [root];
  const seen = new Set<string>();
  while (queue.length) {
    const task = queue.shift();
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    out.push(task);
    for (const child of childIds.get(task.id) ?? []) queue.push(child);
  }
  return out;
}

/** The three presets the popover offers, each writing **both** axes. */
export const CLASSIFICATION_PRESETS = [
  {
    key: 'gated',
    label: 'Gated',
    governanceClass: 'gated' as GovernanceClass,
    deliveryMode: 'waterfall' as DeliveryMode,
  },
  {
    key: 'scrum',
    label: 'Scrum',
    governanceClass: 'flow' as GovernanceClass,
    deliveryMode: 'scrum' as DeliveryMode,
  },
  {
    key: 'flow',
    label: 'Flow',
    governanceClass: 'flow' as GovernanceClass,
    deliveryMode: 'kanban' as DeliveryMode,
  },
] as const;

export type ClassificationPresetKey = (typeof CLASSIFICATION_PRESETS)[number]['key'];

/** The preset matching the current pair, or null for a combination no preset names. */
export function matchingPreset(
  governanceClass: GovernanceClass | null,
  deliveryMode: DeliveryMode | null,
): ClassificationPresetKey | null {
  const hit = CLASSIFICATION_PRESETS.find(
    (p) => p.governanceClass === governanceClass && p.deliveryMode === deliveryMode,
  );
  return hit ? hit.key : null;
}
