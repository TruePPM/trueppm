/**
 * The first read of each destination the v2 shell can warm on intent (#5544).
 *
 * Every entry builds its query from the same options factory and the same initial
 * arguments as the page, and `prefetchQuery` leaves fresh data alone. Left out on
 * purpose: reads that opt out of caching (Rates, Grants: `gcTime: 0`), reads the
 * viewer may not have, and heavy project reads (the Schedule task set, the board).
 */
import { agentsQueryOptions } from '@/features/agents/useAgents';
import { assetFeedQueryOptions, DEFAULT_ASSET_FILTERS } from '@/features/assets/useAssets';
import {
  workspaceInvitesQueryOptions,
  workspaceMembersQueryOptions,
} from '@/features/settings/hooks/useWorkspaceMembers';
import { INBOX_DEFAULT_CATEGORY, INBOX_DEFAULT_FILTER } from '@/features/shell/notificationFilters';
import { resolveHomeSurface } from '@/features/shell2/homeModel';
import type { RailItemKey } from '@/features/shell2/railItems';
import { localTodayIso, mondayOf } from '@/features/timesheet/weekModel';
import type { Prefetch } from './useIntentPrefetch';
import { myWorkQueryOptions } from './useMyWork';
import { notificationPreferencesQueryOptions } from './useNotificationPreferences';
import { notificationsQueryOptions } from './useNotifications';
import { peopleLoadQueryOptions } from './usePeopleLoad';
import { programsQueryOptions } from './usePrograms';
import { projectsQueryOptions } from './useProjects';
import { resourcesQueryOptions } from './useResources';
import { risksQueryOptions } from './useRisks';
import { myReportsQueryOptions } from './useTimesheetReview';

/** One prefetch per fixed destination. */
export const prefetch = {
  inbox: (c) =>
    c.prefetchInfiniteQuery(
      notificationsQueryOptions(INBOX_DEFAULT_FILTER, INBOX_DEFAULT_CATEGORY),
    ),
  work: (c) =>
    Promise.all([c.prefetchQuery(programsQueryOptions()), c.prefetchQuery(projectsQueryOptions())]),
  peopleCapacity: (c) => c.prefetchQuery(peopleLoadQueryOptions()),
  directory: (c) => c.prefetchQuery(resourcesQueryOptions()),
  timesheets: (c) => c.prefetchQuery(myReportsQueryOptions(mondayOf(localTodayIso()))),
  agents: (c) => c.prefetchQuery(agentsQueryOptions()),
  myWork: (c) => c.prefetchInfiniteQuery(myWorkQueryOptions()),
  notificationPreferences: (c) => c.prefetchQuery(notificationPreferencesQueryOptions()),
  /**
   * Only for a control already gated on workspace admin. The link lands on
   * `#members`, which waits for these two; the user menu already holds `/workspace/`.
   */
  workspaceSettings: (c) =>
    Promise.all([
      c.prefetchQuery(workspaceMembersQueryOptions()),
      c.prefetchQuery(workspaceInvitesQueryOptions()),
    ]),
} satisfies Record<string, Prefetch>;

/** The People tabs that have a prefetch, by view key. Rates and Grants never do. */
export const PEOPLE_TAB_PREFETCH: Partial<Record<string, Prefetch>> = {
  capacity: prefetch.peopleCapacity,
  directory: prefetch.directory,
  timesheets: prefetch.timesheets,
};

/**
 * The prefetch for a rail or bottom-bar item. Home depends on which home the
 * server resolved for this person, and only the single-read homes are warmed.
 */
export function railPrefetch(
  key: RailItemKey,
  landing?: Parameters<typeof resolveHomeSurface>[0],
): Prefetch | undefined {
  if (key === 'inbox') return prefetch.inbox;
  if (key === 'work') return prefetch.work;
  if (key === 'people') return prefetch.peopleCapacity;
  if (key === 'agents') return prefetch.agents;
  if (!landing) return undefined;
  const { kind } = resolveHomeSurface(landing);
  if (kind === 'resources') return prefetch.peopleCapacity;
  if (kind === 'contributor') return prefetch.myWork;
  return undefined;
}

/**
 * The prefetch for a project or program view link, for the views whose first read
 * is a single cheap one: Assets, and a project's risk register.
 */
export function viewPrefetch(
  scope: 'project' | 'program',
  view: string,
  id: string | undefined,
): Prefetch | undefined {
  if (!id) return undefined;
  if (view === 'assets') {
    const plural = scope === 'project' ? 'projects' : 'programs';
    return (c) => c.prefetchInfiniteQuery(assetFeedQueryOptions(plural, id, DEFAULT_ASSET_FILTERS));
  }
  if (view === 'risk' && scope === 'project') {
    return (c) => c.prefetchQuery(risksQueryOptions(id));
  }
  return undefined;
}
