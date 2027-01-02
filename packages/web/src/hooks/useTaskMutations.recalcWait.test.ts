/**
 * An accepted drag stays on screen until its recalculation has had time to land. Until
 * then the server still answers with the old dates, so a refetch for any reason a refusal
 * gives would snap the bar back.
 */
import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useUnscheduledWrites,
  type UnscheduledProvenance,
} from '@/features/schedule/unscheduled/useUnscheduled';
import { useTaskDelete } from '@/features/taskDelete/useTaskDelete';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import type { Task } from '@/types';
import { useRemoveAssignment, useUpdateAssignment } from './useAssignmentMutations';
import { useUpdateTaskStatus } from './useBoardTasks';
import { useBaselineDecision } from './useChangeset';
import { useAttachLabel } from './useLabels';
import { useDecideCommitmentRequest } from './useMyCommitmentRequests';
import { useQueueReorder } from './useQueueReorder';
import { useSlipDecision } from './useScopeChangeActions';
import { useRescheduleTask, useUpdateTask } from './useTaskMutations';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: send, patch: send, delete: send },
}));

const KEY = ['tasks', 'p1'];
/** What the server answers until the recalculation has run. */
const PRE_CPM = [
  { id: 't1', name: 'One', start: '2030-01-01', finish: '2030-01-05' },
  { id: 't2', name: 'Two', start: '2030-01-01', finish: '2030-01-05' },
] as Task[];
const MOVED = { start: '2030-02-01', finish: '2030-02-05' };
const LATER = { start: '2030-03-01', finish: '2030-03-05' };

const requests: { resolve: () => void; reject: () => void }[] = [];
/** The body of the next refusal. */
let refusalBody: object = {};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  requests.length = 0;
  refusalBody = {};
  send.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        requests.push({
          resolve: () => resolve({ data: {} }),
          reject: () =>
            reject(
              Object.assign(new Error('refused'), {
                isAxiosError: true,
                response: { status: 409, data: refusalBody },
              }),
            ),
        });
      }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  useSchedulerStore.setState({ isRecalculating: false });
  useWsConnectionStore.getState().markConnecting();
});

function setup<T>(useOther: () => T) {
  const fetcher = vi.fn(() => Promise.resolve(PRE_CPM));
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  qc.setQueryData(KEY, PRE_CPM);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  renderHook(() => useQuery({ queryKey: KEY, queryFn: fetcher }), { wrapper });
  const view = renderHook(() => ({ drag: useRescheduleTask(), other: useOther() }), { wrapper });
  const dates = (id = 't1') => {
    const row = qc.getQueryData<Task[]>(KEY)?.find((t) => t.id === id);
    return { start: row?.start, finish: row?.finish };
  };
  const started = async (run: () => void) => {
    const before = requests.length;
    act(run);
    await waitFor(() => expect(requests.length).toBe(before + 1));
  };
  const drag = (id: string, optimistic: { start: string; finish: string }) =>
    started(() =>
      view.result.current.drag.mutate({
        id,
        projectId: 'p1',
        planned_start: optimistic.start,
        optimistic,
      }),
    );
  return { qc, fetcher, view, dates, drag, started };
}

const none = () => undefined;
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function settle(index: number, how: 'resolve' | 'reject') {
  await act(async () => {
    requests[index][how]();
    await vi.advanceTimersByTimeAsync(50);
  });
}

describe.each(['live', 'down'])('an accepted drag beside a refused one, socket %s', (socket) => {
  beforeEach(() => {
    if (socket === 'live') useWsConnectionStore.getState().markLive();
    else useWsConnectionStore.getState().markDisconnected();
  });

  it('stays put when another task is refused, then refetches once', async () => {
    const { fetcher, dates, drag } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await drag('t2', LATER);
    await settle(1, 'reject');
    expect(dates('t2')).toEqual({ start: '2030-01-01', finish: '2030-01-05' });
    await pass(2000);
    expect(dates()).toEqual(MOVED);
    expect(fetcher).not.toHaveBeenCalled();
    await pass(1500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await pass(40_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stays put when an older move of the same task was refused first', async () => {
    const { fetcher, dates, drag } = setup(none);
    await drag('t1', MOVED);
    await drag('t1', LATER);
    await settle(0, 'reject');
    await settle(1, 'resolve');
    await pass(2000);
    expect(dates()).toEqual(LATER);
    expect(fetcher).not.toHaveBeenCalled();
    await pass(1500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await pass(40_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refetches at once after a refusal when no accepted drag is waiting', async () => {
    const { fetcher, drag } = setup(none);
    await drag('t2', LATER);
    await settle(0, 'reject');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('the wait after an accepted drag', () => {
  beforeEach(() => useWsConnectionStore.getState().markLive());

  it('lasts while the recalculation runs', async () => {
    useSchedulerStore.setState({ isRecalculating: true });
    const { fetcher, dates, drag } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await drag('t2', LATER);
    await settle(1, 'reject');
    await pass(10_000);
    expect(dates()).toEqual(MOVED);
    expect(fetcher).not.toHaveBeenCalled();
    useSchedulerStore.setState({ isRecalculating: false });
    await pass(3100);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('ends even when the recalculation never reports back', async () => {
    useSchedulerStore.setState({ isRecalculating: true });
    const { fetcher, drag } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await pass(40_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps the refetch a refusal is owed when a pushed event brought the new dates', async () => {
    const { qc, fetcher, drag } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await drag('t2', LATER);
    await settle(1, 'reject');
    act(() => {
      qc.setQueryData<Task[]>(KEY, (old) =>
        old?.map((t) => (t.id === 't1' ? { ...t, finish: '2030-02-09' } : t)),
      );
    });
    await pass(3500);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('starts over at the next accepted drag, and still refetches once', async () => {
    const { fetcher, dates, drag } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await pass(2000);
    await drag('t2', LATER);
    await settle(1, 'resolve');
    await pass(2000);
    expect(dates('t2')).toEqual(LATER);
    expect(fetcher).not.toHaveBeenCalled();
    await pass(1500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await pass(40_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('outlives the view that started it', async () => {
    const { fetcher, drag, view } = setup(none);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    view.unmount();
    await pass(3500);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not hold back another project', async () => {
    const { qc, drag, started, view } = setup(() => useUpdateTask());
    qc.setQueryData(['tasks', 'p2'], [{ id: 'x1', name: 'Other' }]);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    await started(() =>
      view.result.current.other.mutate({ id: 'x1', projectId: 'p2', name: 'Refused' }),
    );
    await settle(1, 'reject');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tasks', 'p2'] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: KEY });
  });
});

describe('any other refused write during the wait', () => {
  const refusals: { name: string; useWrite: () => () => void; body?: object }[] = [
    {
      name: 'accept dates',
      useWrite: () => {
        const { accept } = useUnscheduledWrites('p1');
        const provenance = { plan_version: 1, computed_at: null } as UnscheduledProvenance;
        return () => void accept({ taskIds: ['t2'], provenance }).catch(none);
      },
    },
    {
      name: 'bulk act',
      useWrite: () => {
        const { bulk } = useUnscheduledWrites('p1');
        return () => void bulk({ task_ids: ['t2'] }).catch(none);
      },
    },
    {
      name: 'stale commitment request',
      body: { code: 'commitment_slip_stale', detail: 'This date change no longer applies.' },
      useWrite: () => {
        const { mutate } = useDecideCommitmentRequest();
        return () => mutate({ id: 'c1', accept: true });
      },
    },
    {
      name: 'field edit',
      useWrite: () => {
        const { mutate } = useUpdateTask();
        return () => mutate({ id: 't2', projectId: 'p1', name: 'X' });
      },
    },
    {
      name: 'card move',
      useWrite: () => {
        const { mutate } = useUpdateTaskStatus();
        return () => mutate({ taskId: 't2', projectId: 'p1', status: 'REVIEW' });
      },
    },
    {
      name: 'phase move',
      useWrite: () => {
        const { mutate } = useUpdateTaskStatus();
        return () => mutate({ taskId: 't2', projectId: 'p1', status: 'REVIEW', parentId: 'ph' });
      },
    },
    {
      name: 'label',
      useWrite: () => {
        const { mutate } = useAttachLabel('p1');
        return () => mutate({ taskId: 't2', label: { id: 'l1', name: 'L', color: '#000' } });
      },
    },
    {
      name: 'delete',
      useWrite: () => {
        const { deleteTasks } = useTaskDelete('p1');
        return () => deleteTasks([{ id: 't2', name: 'Two' }]);
      },
    },
    {
      name: 'allocation change',
      useWrite: () => {
        const { mutate } = useUpdateAssignment('t2', 'p1');
        return () => mutate({ id: 'a1', resourceId: 'r1', units: 1 });
      },
    },
    {
      name: 'allocation removal',
      useWrite: () => {
        const { mutate } = useRemoveAssignment('t2', 'p1');
        return () => mutate('a1');
      },
    },
    {
      name: 'baseline decision',
      useWrite: () => {
        const { mutate } = useBaselineDecision('p1');
        return () => mutate({ kind: 'kept', expected_open_count: 1 });
      },
    },
    {
      name: 'queue reorder',
      useWrite: () => {
        const { mutate } = useQueueReorder('p1');
        return () => mutate([{ id: 't2', serverVersion: 1 }]);
      },
    },
    {
      name: 'slip decision',
      useWrite: () => {
        const { mutate } = useSlipDecision('p1', 's1');
        return () => mutate({ accept: true, id: 'c1' });
      },
    },
  ];

  it.each(refusals)('$name: leaves the accepted drag on screen', async ({ useWrite, body }) => {
    useWsConnectionStore.getState().markLive();
    const { qc, fetcher, dates, drag, started, view } = setup(useWrite);
    await drag('t1', MOVED);
    await settle(0, 'resolve');
    await started(() => view.result.current.other());
    refusalBody = body ?? {};
    await settle(1, 'reject');
    await pass(1000);
    expect(dates()).toEqual(MOVED);
    expect(fetcher).not.toHaveBeenCalled();
    // The pushed dates answer the drag, so the one refetch left is the refusal's.
    act(() => {
      qc.setQueryData<Task[]>(KEY, (old) =>
        old?.map((t) => (t.id === 't1' ? { ...t, finish: '2030-02-09' } : t)),
      );
    });
    await pass(2500);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
