/**
 * Workspace area switches (ADR-1460, #4888): which web routes each area owns.
 *
 * A switch is visibility only. It hides navigation, ⌘K results and notification
 * preference rows, and swaps a direct link for the AreaOff page. It is never a
 * permission check: the server enforces roles whatever these say.
 */
import type { WorkspaceCapabilityKey } from '@/api/types';

/** Order areas are listed in, matching the server's `capabilities[]`. */
export const AREA_KEYS: readonly WorkspaceCapabilityKey[] = [
  'agile',
  'resources',
  'time_cost',
  'agents',
];

export const AREA_LABEL: Record<WorkspaceCapabilityKey, string> = {
  agile: 'Agile',
  resources: 'Resources',
  time_cost: 'Time & cost',
  agents: 'Agents',
};

/**
 * Project views match the server's `CAPABILITY_VIEWS`. Time & cost and Agents own
 * no project view; they live in workspace and personal pages.
 */
const AREA_ROUTES: ReadonlyArray<[WorkspaceCapabilityKey, RegExp]> = [
  ['agile', /^\/projects\/[^/]+\/(board|sprints|product-backlog)(\/|$)/],
  ['resources', /^\/(projects|programs)\/[^/]+\/resources(\/|$)/],
  ['resources', /^\/(resources|people)(\/|$)/],
  ['time_cost', /^\/me\/timesheet(\/|$)/],
  ['agents', /^\/agents(\/|$)/],
  ['agents', /^\/programs\/[^/]+\/agents(\/|$)/],
];

/** The area that owns `path` (query and hash ignored), or null. */
export function areaForPath(path: string): WorkspaceCapabilityKey | null {
  const pathname = path.split(/[?#]/)[0] ?? '';
  return AREA_ROUTES.find(([, re]) => re.test(pathname))?.[0] ?? null;
}

/** The area that owns a project view key (`board`, `resources`, …), or null. */
export function areaForProjectView(view: string): WorkspaceCapabilityKey | null {
  return areaForPath(`/projects/_/${view}`);
}

/** Notification preference rows each area owns, by event-type prefix or name. */
export function areaForEvent(eventType: string): WorkspaceCapabilityKey | null {
  if (eventType.startsWith('sprint.') || eventType === 'task.moved_sprint') return 'agile';
  if (eventType.startsWith('resource.') || eventType.startsWith('allocation.')) return 'resources';
  if (eventType.startsWith('timesheet.')) return 'time_cost';
  if (eventType.startsWith('agent.')) return 'agents';
  return null;
}
