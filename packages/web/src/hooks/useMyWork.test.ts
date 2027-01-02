import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { useMyWork, useMyWorkStatusUpdate, type MyWorkPage } from './useMyWork';
import { memoryOutboxStorage, setOutboxStorage } from '@/lib/pwa/outbox';

const firstPage: MyWorkPage = {
  results: [
    {
      id: 'task-1',
      short_id: 'PRJ-01a',
      is_phase: false,
      name: 'Build the login form',
      project_id: 'proj-1',
      project_name: 'Design App',
      program_id: 'prog-1',
      program_name: 'Design Program',
      program_color: '#3366cc',
      sprint_id: 'sprint-12',
      sprint_name: 'Sprint 12',
      status: 'IN_PROGRESS',
      story_points: 3,
      remaining_points: 2,
      due: '2026-05-30',
      due_source: 'planned',
      is_critical: true,
      group: 'this_sprint',
      is_blocked: false,
      blocked_reason: '',
      blocker_type: '',
      blocked_age_seconds: null,
      server_version: 100,
      url: '/projects/proj-1/schedule?task=task-1',
    },
  ],
  next: '/me/work/?cursor=abc',
  previous: null,
  active_sprints: [
    {
      id: 'sprint-12',
      name: 'Sprint 12',
      project_id: 'proj-1',
      project_name: 'Design App',
      finish_date: '2026-06-01',
      days_remaining: 4,
      task_count: 1,
    },
  ],
  due_today_count: 3,
  retro_action_items: [],
};

const getMock = vi.hoisted(() => vi.fn());
const patchMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, patch: patchMock },
}));

function makeWrapper(qc: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }
  return Wrapper;
}

describe('useMyWork', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    getMock.mockResolvedValue({ data: firstPage });
  });

  it('fetches /me/work/ on first mount', async () => {
    const { result } = renderHook(() => useMyWork(), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalledWith('/me/work/');
    expect(result.current.data?.pages[0].results[0].name).toBe('Build the login form');
    expect(result.current.data?.pages[0].due_today_count).toBe(3);
  });

  it('follows the cursor to fetch the next page', async () => {
    const { result } = renderHook(() => useMyWork(), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    getMock.mockResolvedValueOnce({
      data: { ...firstPage, results: [], next: null, previous: null },
    });
    await act(async () => {
      await result.current.fetchNextPage();
    });
    expect(getMock).toHaveBeenCalledWith('/me/work/?cursor=abc');
  });

  it('normalizes an ABSOLUTE cursor to a baseURL-relative path (#3467)', async () => {
    // The fixture above uses a relative `next`, which DRF never sends — it
    // builds the link with `request.build_absolute_uri`. Passing that through
    // untouched makes axios skip its `/api/v1` baseURL and request whichever
    // host the server wrote into the link, which under the dev proxy's
    // `changeOrigin` is the API container rather than the page origin.
    getMock.mockResolvedValueOnce({
      data: { ...firstPage, next: 'http://api:8000/api/v1/me/work/?cursor=xyz' },
    });
    const { result } = renderHook(() => useMyWork(), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    getMock.mockResolvedValueOnce({
      data: { ...firstPage, results: [], next: null, previous: null },
    });
    await act(async () => {
      await result.current.fetchNextPage();
    });

    expect(getMock).toHaveBeenCalledWith('/me/work/?cursor=xyz');
    expect(getMock).not.toHaveBeenCalledWith('http://api:8000/api/v1/me/work/?cursor=xyz');
  });
});

describe('useMyWorkStatusUpdate', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('sends PATCH with X-Source: my_work header', async () => {
    patchMock.mockResolvedValueOnce({ data: { id: 'task-1', status: 'COMPLETE' } });
    const { result } = renderHook(() => useMyWorkStatusUpdate(), {
      wrapper: makeWrapper(qc),
    });
    await act(async () => {
      await result.current.mutateAsync({
        taskId: 'task-1',
        next: 'COMPLETE',
        previous: 'IN_PROGRESS',
      });
    });
    expect(patchMock).toHaveBeenCalledWith(
      '/tasks/task-1/',
      { status: 'COMPLETE' },
      { headers: { 'X-Source': 'my_work' } },
    );
  });

  it('refreshes the timesheet assignment cache when a status settles (#4766)', async () => {
    patchMock.mockResolvedValueOnce({ data: { id: 'task-1', status: 'COMPLETE' } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useMyWorkStatusUpdate(), { wrapper: makeWrapper(qc) });
    await act(async () => {
      await result.current.mutateAsync({
        taskId: 'task-1',
        next: 'COMPLETE',
        previous: 'IN_PROGRESS',
      });
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['me', 'work'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['timesheet', 'assignments'] });
  });

  it.each([
    ['older first', [0, 1]],
    ['newer first', [1, 0]],
  ])('returns to the confirmed status when two writes are refused, %s', async (_name, order) => {
    const refuse: (() => void)[] = [];
    for (let i = 0; i < 2; i += 1) {
      patchMock.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          refuse.push(() => reject(Object.assign(new Error('400'), { response: { status: 400 } })));
        }),
      );
    }
    // The row sits on the second page: the adapter has to find it across pages.
    qc.setQueryData(['me', 'work'], {
      pages: [{ ...firstPage, results: [] }, firstPage],
      pageParams: [null, 'next'],
    });
    const status = () =>
      qc.getQueryData<{ pages: MyWorkPage[] }>(['me', 'work'])?.pages[1].results[0].status;
    const { result } = renderHook(() => useMyWorkStatusUpdate(), { wrapper: makeWrapper(qc) });
    const runs: Promise<unknown>[] = [];
    for (const [i, next] of (['REVIEW', 'COMPLETE'] as const).entries()) {
      runs.push(
        result.current
          .mutateAsync({ taskId: 'task-1', next, previous: 'IN_PROGRESS' })
          .catch(() => undefined),
      );
      await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(i + 1));
    }
    expect(status()).toBe('COMPLETE');
    for (const i of order) {
      refuse[i]();
      await act(async () => {
        await runs[i];
      });
    }
    expect(status()).toBe('IN_PROGRESS');
  });

  it('optimistically updates the cached My Work pages', async () => {
    // Seed cache with a known page.
    const seeded = { pages: [firstPage], pageParams: [null] };
    qc.setQueryData(['me', 'work'], seeded);
    patchMock.mockResolvedValueOnce({ data: { id: 'task-1', status: 'COMPLETE' } });

    const { result } = renderHook(() => useMyWorkStatusUpdate(), {
      wrapper: makeWrapper(qc),
    });
    await act(async () => {
      await result.current.mutateAsync({
        taskId: 'task-1',
        next: 'COMPLETE',
        previous: 'IN_PROGRESS',
      });
    });

    // onMutate flips the cached task's status synchronously (optimistic), ahead
    // of the server response. onSettled's invalidateQueries is a no-op here
    // because this cache entry has no active `useMyWork()` observer in this
    // test — so the optimistic write is the value that persists and is safe
    // to assert on directly.
    const cached = qc.getQueryData<typeof seeded>(['me', 'work']);
    expect(cached?.pages[0].results[0].status).toBe('COMPLETE');
    // Every other field on the row is untouched by the optimistic patch.
    expect(cached?.pages[0].results[0]).toMatchObject({
      ...firstPage.results[0],
      status: 'COMPLETE',
    });
  });

  it('rolls back the cache when the PATCH fails', async () => {
    const seeded = { pages: [firstPage], pageParams: [null] };
    qc.setQueryData(['me', 'work'], seeded);
    patchMock.mockRejectedValueOnce(new Error('500 server error'));

    const { result } = renderHook(() => useMyWorkStatusUpdate(), {
      wrapper: makeWrapper(qc),
    });
    await act(async () => {
      try {
        await result.current.mutateAsync({
          taskId: 'task-1',
          next: 'COMPLETE',
          previous: 'IN_PROGRESS',
        });
      } catch {
        // expected
      }
    });
    // The mutation eventually settles in the error state...
    await waitFor(() => expect(result.current.isError).toBe(true));
    // ...and onError's snapshot restoration puts the cache back to exactly
    // what was seeded before the optimistic write — not just "some" status.
    expect(qc.getQueryData(['me', 'work'])).toEqual(seeded);
  });
});

describe('useMyWorkStatusUpdate offline (ADR-1523 §6 outbox)', () => {
  let qc: QueryClient;
  let store: ReturnType<typeof memoryOutboxStorage>;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(['current-user'], { id: 7 });
    store = memoryOutboxStorage();
    setOutboxStorage(store);
    patchMock.mockReset();
  });

  afterEach(() => {
    setOutboxStorage(null);
    vi.restoreAllMocks();
  });

  it('queues the change with the task’s base version instead of PATCHing', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = renderHook(() => useMyWorkStatusUpdate(), { wrapper: makeWrapper(qc) });

    act(() =>
      result.current.mutate({
        taskId: 'task-1',
        next: 'COMPLETE',
        previous: 'IN_PROGRESS',
        taskName: 'Pour slab',
        baseVersion: 4,
      }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(patchMock).not.toHaveBeenCalled();
    expect([...store.rows.values()]).toEqual([
      expect.objectContaining({
        kind: 'set_status',
        userId: '7',
        state: 'pending',
        payload: { taskId: 'task-1', taskName: 'Pour slab', status: 'COMPLETE', baseVersion: 4 },
      }),
    ]);
  });
});
