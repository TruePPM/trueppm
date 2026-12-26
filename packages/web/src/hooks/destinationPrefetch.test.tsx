/**
 * Key parity (#5544): prefetch a destination, mount the hook its page mounts with
 * the page's own initial arguments on the same client, and count one request. A
 * prefetch under a different key or params makes two.
 */
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgents } from '@/features/agents/useAgents';
import {
  DEFAULT_ASSET_FILTERS,
  useProgramAssets,
  useProjectAssets,
} from '@/features/assets/useAssets';
import { useWorkspaceMembers } from '@/features/settings/hooks/useWorkspaceMembers';
import { localTodayIso, mondayOf } from '@/features/timesheet/weekModel';
import { queryClient as appQueryClient } from '@/lib/queryClient';
import { PEOPLE_TAB_PREFETCH, prefetch, railPrefetch, viewPrefetch } from './destinationPrefetch';
import type { Prefetch } from './useIntentPrefetch';
import { useMyWork } from './useMyWork';
import { useNotificationPreferences } from './useNotificationPreferences';
import { useNotifications } from './useNotifications';
import { usePeopleLoad } from './usePeopleLoad';
import { usePrograms } from './usePrograms';
import { useProjects } from './useProjects';
import { useResources } from './useResources';
import { useRisks } from './useRisks';
import { useMyReports } from './useTimesheetReview';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));

/** One body every mapper here accepts. */
const BODY = {
  count: 0,
  next: null,
  previous: null,
  results: [],
  next_cursor: null,
  work_week: [],
};

/** The app's own defaults, so `staleTime` is what production uses. */
const makeClient = () => new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() });

function mountOn(client: QueryClient, useHook: () => unknown) {
  return renderHook(useHook, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

const CASES: ReadonlyArray<[string, Prefetch, () => unknown, number]> = [
  ['Inbox', prefetch.inbox, () => useNotifications({ filter: 'unread', category: 'all' }), 1],
  [
    'Work',
    prefetch.work,
    () => {
      usePrograms();
      useProjects();
    },
    2,
  ],
  ['People > Capacity', prefetch.peopleCapacity, () => usePeopleLoad(), 1],
  [
    'People > Directory',
    prefetch.directory,
    () => useResources({ search: '', includeDeleted: false }),
    1,
  ],
  ['People > Timesheets', prefetch.timesheets, () => useMyReports(mondayOf(localTodayIso())), 1],
  ['Agents', prefetch.agents, () => useAgents(), 1],
  ['My Work', prefetch.myWork, () => useMyWork(), 1],
  [
    'Notification preferences',
    prefetch.notificationPreferences,
    () => useNotificationPreferences(),
    1,
  ],
  ['Workspace settings', prefetch.workspaceSettings, () => useWorkspaceMembers(), 2],
  [
    'Project assets',
    viewPrefetch('project', 'assets', 'p1')!,
    () => useProjectAssets('p1', DEFAULT_ASSET_FILTERS),
    1,
  ],
  [
    'Program assets',
    viewPrefetch('program', 'assets', 'g1')!,
    () => useProgramAssets('g1', DEFAULT_ASSET_FILTERS),
    1,
  ],
  ['Project risks', viewPrefetch('project', 'risk', 'p1')!, () => useRisks('p1'), 1],
];

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: BODY });
});

describe('destination prefetch', () => {
  it.each(CASES)('%s: the page reuses the response', async (_name, run, useHook, requests) => {
    const client = makeClient();
    await run(client);
    expect(get).toHaveBeenCalledTimes(requests);
    mountOn(client, useHook);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(get).toHaveBeenCalledTimes(requests);
  });

  it.each(CASES)('%s: fresh data is not requested again', async (_name, run, _h, requests) => {
    const client = makeClient();
    await run(client);
    await run(client);
    expect(get).toHaveBeenCalledTimes(requests);
  });

  it('warms each read the Members section waits for, once', async () => {
    const client = makeClient();
    await prefetch.workspaceSettings(client);
    mountOn(client, () => useWorkspaceMembers());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(get.mock.calls.map((c) => c[0] as string).sort()).toEqual([
      '/workspace/invites/',
      '/workspace/members/',
    ]);
  });

  it('is silent when the read fails, and the page asks again itself', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    get.mockRejectedValueOnce(new Error('offline'));
    await expect(prefetch.directory(client)).resolves.toBeUndefined();
    const page = mountOn(client, () => useResources());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(page.result.current).toMatchObject({ data: [], error: null }));
  });

  it('never prefetches the uncached People tabs', () => {
    expect(PEOPLE_TAB_PREFETCH.rates).toBeUndefined();
    expect(PEOPLE_TAB_PREFETCH.grants).toBeUndefined();
  });

  it('warms Home only when the home it opens is a single read', () => {
    const at = (home: string) => railPrefetch('home', { home, path: '/' } as never);
    expect(at('rm')).toBe(prefetch.peopleCapacity);
    expect(at('contributor')).toBe(prefetch.myWork);
    expect(at('pm')).toBeUndefined();
    expect(at('exec')).toBeUndefined();
    expect(railPrefetch('home')).toBeUndefined();
  });

  it('leaves the heavy project views alone', () => {
    for (const view of ['overview', 'schedule', 'grid', 'board', 'sprints', 'resources']) {
      expect(viewPrefetch('project', view, 'p1')).toBeUndefined();
    }
    expect(viewPrefetch('program', 'risk', 'g1')).toBeUndefined();
    expect(viewPrefetch('project', 'assets', undefined)).toBeUndefined();
  });
});
