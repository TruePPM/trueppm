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

/** The area that owns `path` (the hash, and all queries but the one below, ignored). */
export function areaForPath(path: string): WorkspaceCapabilityKey | null {
  const [pathname = '', query = ''] = (path.split('#')[0] ?? '').split('?');
  // The timesheet approval queue is a People view, but it belongs to Time & cost.
  if (/^\/people\/?$/.test(pathname) && new URLSearchParams(query).get('view') === 'timesheets') {
    return 'time_cost';
  }
  return AREA_ROUTES.find(([, re]) => re.test(pathname))?.[0] ?? null;
}

/** The area that owns a project view key (`board`, `resources`, …), or null. */
export function areaForProjectView(view: string): WorkspaceCapabilityKey | null {
  return areaForPath(`/projects/_/${view}`);
}

/** Notification preference rows each area owns, by event-type prefix or name. */
export function areaForEvent(eventType: string): WorkspaceCapabilityKey | null {
  // `sprint.` names account preference rows; `sprint_` names project matrix rows.
  if (/^sprint[._]/.test(eventType) || eventType === 'task.moved_sprint') return 'agile';
  // Card moves are board activity, and budget alerts are cost (ADR-1797).
  if (eventType === 'status_change' || eventType === 'task.status_changed') return 'agile';
  if (eventType === 'budget_alert' || eventType === 'budget.exceeded') return 'time_cost';
  if (eventType.startsWith('resource.') || eventType.startsWith('allocation.')) return 'resources';
  if (eventType.startsWith('timesheet.')) return 'time_cost';
  if (eventType.startsWith('agent.')) return 'agents';
  return null;
}

/**
 * For destinations the app picks itself. ADR-1460 lets a link a person follows
 * land on the explanation page; a default must not, so it goes somewhere that is
 * on: the Schedule for a task or label link (keeping the query), else the
 * project's Dashboard.
 */
export function reachablePath(path: string, isPathOff: (path: string) => boolean): string {
  if (!isPathOff(path)) return path;
  const project = /^\/projects\/[^/]+/.exec(path)?.[0];
  if (!project) return '/';
  const query = path.split('?')[1] ?? '';
  const params = new URLSearchParams(query);
  return params.has('task') || params.has('fl')
    ? `${project}/schedule?${query}`
    : `${project}/overview`;
}
