/**
 * The view a user last had open on a project, kept in this browser, and the one
 * rule for where "open this project" lands: that view if the user can still see
 * it, else their role lens's default, else Overview. `Project.default_view` is a
 * hint and is deliberately not read here (ADR-0162).
 *
 * Keyed by user id, like the other per-user keys, so a shared browser never
 * carries one person's place to the next. Only a known view segment is stored,
 * never a path or query string. Storage access is wrapped: private windows and
 * blocked site data throw, and the project must still open.
 */
import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { useCurrentUser, type RoleContext } from '@/hooks/useCurrentUser';
import { segmentAfterRef } from '@/lib/refPath';
import { lensDefaultView } from './lensOrder';

/** Project views worth returning to. Settings and task-detail pages are not views. */
const LANDING_VIEWS: ReadonlySet<string> = new Set([
  'overview',
  'today',
  'schedule',
  'grid',
  'calendar',
  'board',
  'sprints',
  'product-backlog',
  'risk',
  'resources',
  'reports',
  'activity',
  'assets',
]);

const KEY_PREFIX = 'trueppm:last-view:';
/** Most recently used projects kept per user; older ones fall back to the lens default. */
export const MAX_REMEMBERED_PROJECTS = 50;

/** `[projectId, view]` pairs, oldest first. Anything malformed is dropped. */
function readEntries(userId: string): Array<[string, string]> {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(`${KEY_PREFIX}${userId}`) ?? '[]',
    );
    if (!Array.isArray(value)) return [];
    return value.filter(
      (e): e is [string, string] =>
        Array.isArray(e) &&
        e.length === 2 &&
        typeof e[0] === 'string' &&
        typeof e[1] === 'string' &&
        LANDING_VIEWS.has(e[1]),
    );
  } catch {
    return [];
  }
}

export function readLastProjectView(userId: string, projectId: string): string | null {
  return readEntries(userId).find(([id]) => id === projectId)?.[1] ?? null;
}

export function writeLastProjectView(userId: string, projectId: string, view: string): void {
  if (!LANDING_VIEWS.has(view)) return;
  const entries = readEntries(userId).filter(([id]) => id !== projectId);
  entries.push([projectId, view]);
  try {
    window.localStorage.setItem(
      `${KEY_PREFIX}${userId}`,
      JSON.stringify(entries.slice(-MAX_REMEMBERED_PROJECTS)),
    );
  } catch {
    // Storage unavailable — the project opens on the lens default.
  }
}

/** Where a project opens, given the views this user can currently see. */
export function resolveProjectLandingView({
  lastView,
  lens,
  visibleViews,
}: {
  lastView: string | null;
  lens: RoleContext;
  visibleViews: ReadonlySet<string>;
}): string {
  if (lastView && visibleViews.has(lastView)) return lastView;
  const lensView = lensDefaultView(lens);
  return visibleViews.has(lensView) ? lensView : 'overview';
}

/** Remember the view the current URL names, for the next time this project is opened. */
export function useRecordLastProjectView(projectId: string | null | undefined): void {
  const { user } = useCurrentUser();
  const { pathname } = useLocation();
  const view = segmentAfterRef(pathname, 'project');
  const userId = user?.id;
  useEffect(() => {
    if (userId && projectId && view) writeLastProjectView(userId, projectId, view);
  }, [userId, projectId, view]);
}
