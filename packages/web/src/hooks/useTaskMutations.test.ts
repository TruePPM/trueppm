/**
 * Tests for useTaskMutations — covers every exported hook so onSuccess
 * invalidation, mutationFn endpoint shape, and the `projectId ?? undefined`
 * branch are all exercised for branch coverage.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import {
  useRescheduleTask,
  useReparentTask,
  useCreateTask,
  useUpdateTask,
  useIndentTask,
  useOutdentTask,
  useDeleteTask,
  BulkRowRejectedError,
  useBulkCreateTasks,
  useBulkDeleteTasks,
  useBulkUpdateTasks,
  useRestoreTask,
  useBulkRestoreTasks,
  BulkRestoreError,
  useReorderTasks,
  usePromoteTask,
  useRemoveDependency,
  useToggleComplete,
  buildCopyName,
  parseGuardrailWarnings,
  parseGuardrailBlockedError,
} from './useTaskMutations';
import type { Task } from '@/types';
import { applyTaskDatesDelta, applyTaskFloatDelta } from '@/hooks/useScheduleTasks';
import { needsBaselineVarianceRefetch } from '@/lib/baselineFinishVariance';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { useDemoOverlayStore } from '@/stores/demoOverlayStore';
import { useReconcileStore } from '@/stores/reconcileStore';
import { queryClient as appQueryClient } from '@/lib/queryClient';

const { patchMock, postMock, deleteMock } = vi.hoisted(() => ({
  patchMock: vi.fn().mockResolvedValue({ data: {} }),
  postMock: vi.fn().mockResolvedValue({ data: { updated: [], warning: null } }),
  deleteMock: vi.fn().mockResolvedValue({ data: {} }),
}));

vi.mock('@/api/client', () => ({
  apiClient: { patch: patchMock, post: postMock, delete: deleteMock },
}));

// Spy on the conflict toast so the suppress-flag branch (#2036) is observable.
// Typed so the captured Reload action can be invoked without an `any` cast.
interface ToastAction {
  label: string;
  onClick: () => void;
  ariaLabel?: string;
}
const toastActionMock = vi.hoisted(() =>
  vi.fn<(message: string, action: ToastAction, opts?: { variant?: string }) => void>(),
);
vi.mock('@/components/Toast', () => ({
  toast: {
    action: toastActionMock,
    success: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    warm: vi.fn(),
    dismiss: vi.fn(),
  },
}));

/** A structured 409 sync-conflict error (ADR-0217) for the toast-suppression tests. */
function makeConflictError(): AxiosError {
  const err = new AxiosError('Conflict');
  err.response = {
    status: 409,
    statusText: 'Conflict',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {
      code: 'sync_conflict',
      detail: 'Someone else changed this.',
      conflict_fields: ['name'],
      server_value: { name: 'Theirs' },
      client_value: { name: 'Mine' },
      server_version: 9,
    },
  };
  return err;
}

const baseTask: Task = {
  id: 't1',
  wbs: '1',
  name: 'Task 1',
  start: '2026-01-01',
  finish: '2026-01-08',
  duration: 7,
  progress: 0,
  parentId: null,
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'NOT_STARTED',
  assignees: [],
  notes: '',
};

function makeWrapper(qc: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }
  return Wrapper;
}

describe('useRescheduleTask', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('applies optimistic update for the matching task (id === target)', async () => {
    qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached?.[0].start).toBe('2026-01-05');
    });
  });

  describe('one-shot refetch with the socket not live (#2062)', () => {
    const payload = {
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    };

    afterEach(() => {
      vi.useRealTimers();
      useWsConnectionStore.getState().markLive();
    });

    it('invalidates tasks once after the delay when the socket is not live', async () => {
      useWsConnectionStore.getState().markDisconnected();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const spy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });
      result.current.mutate(payload);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      const tasksCalls = () =>
        spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === '["tasks","proj1"]');
      expect(tasksCalls()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(3500);
      expect(tasksCalls()).toHaveLength(1);
    });

    it.each([
      ['100%', { isComplete: true }],
      ['a recorded finish', { actualFinish: '2026-01-08' }],
    ])('refetches done work (%s) with the socket live', async (_label, done) => {
      // The server can keep it where it was, and then no pushed event replaces the
      // optimistic bar.
      useWsConnectionStore.getState().markLive();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [{ ...baseTask, ...done }]);
      const spy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });
      result.current.mutate(payload);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await vi.advanceTimersByTimeAsync(3500);
      expect(
        spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === '["tasks","proj1"]'),
      ).toHaveLength(1);
    });

    it('does not refetch when a live socket has brought the server dates', async () => {
      useWsConnectionStore.getState().markLive();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const spy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });
      result.current.mutate(payload);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      qc.setQueryData<Task[]>(['tasks', 'proj1'], (old) =>
        old?.map((t) => ({ ...t, start: '2026-01-08', finish: '2026-01-14' })),
      );
      await vi.advanceTimersByTimeAsync(4000);
      expect(
        spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === '["tasks","proj1"]'),
      ).toHaveLength(0);
    });

    it.each([
      ['a float-only delta', (t: Task) => applyTaskFloatDelta(t, ['t1', null, null, 3, 1])],
      ["a teammate's rename", (t: Task) => ({ ...t, name: 'Renamed' })],
    ])('still refetches when %s has replaced the optimistic row (#5530)', async (_n, replace) => {
      useWsConnectionStore.getState().markLive();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [{ ...baseTask, isComplete: true }]);
      const spy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });
      result.current.mutate(payload);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      qc.setQueryData<Task[]>(['tasks', 'proj1'], (old) => old?.map(replace));
      await vi.advanceTimersByTimeAsync(3500);
      expect(
        spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === '["tasks","proj1"]'),
      ).toHaveLength(1);
    });

    it('refetches a write the server held, once the recalculation has finished (#5530)', async () => {
      // Held: no date moves, so no event ever replaces the optimistic row.
      useWsConnectionStore.getState().markLive();
      useSchedulerStore.setState({ isRecalculating: true });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const spy = vi.spyOn(qc, 'invalidateQueries');
      const reads = () =>
        spy.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === '["tasks","proj1"]').length;
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });
      result.current.mutate(payload);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await vi.advanceTimersByTimeAsync(3500);
      expect(reads()).toBe(0);
      useSchedulerStore.setState({ isRecalculating: false });
      await vi.advanceTimersByTimeAsync(3000);
      expect(reads()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads()).toBe(1);
    });
  });

  it('leaves non-matching tasks unchanged in the cache', async () => {
    const other: Task = { ...baseTask, id: 't2', start: '2026-02-01', finish: '2026-02-08' };
    qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask, other]);
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached?.[1].start).toBe('2026-02-01'); // t2 untouched
    });
  });

  it('leaves the cache absent when there is no prior cache entry (#2717)', async () => {
    // old is undefined → the updater is a no-op, not `?? []`. A missing cache
    // entry at onMutate time is a real race (cancelQueries vs. another
    // in-flight invalidation), not "no tasks exist" — coercing it to []
    // previously wiped every other task on the board (#2717).
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached).toBeUndefined();
    });
  });

  it('rolls back the cache to the snapshot on API error', async () => {
    patchMock.mockRejectedValueOnce(new Error('Network error'));

    qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    // onError should restore original start after the API call rejects
    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached?.[0].start).toBe('2026-01-01');
    });
  });

  it('invalidates only the dragged task-history key on success, never tasks (#1867)', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'proj1', 't1'] }),
    );
    // ['tasks'] stays poll-driven — invalidating it here would snap the bar back.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj1'] });
  });

  // -------------------------------------------------------------------------
  // Optimistic mirror of the server-side date-gated NOT_STARTED → IN_PROGRESS
  // rule (#336). Without this the board card would flicker NOT_STARTED →
  // IN_PROGRESS once the server response lands. Pinning Date is enough — we
  // don't need fake timers for setTimeout because waitFor uses real time.
  // -------------------------------------------------------------------------
  // #4203: the drawer and card baseline chip read the server's working-time
  // variance. A drag moves the finish, so the old value must not survive — not
  // even after the CPM delta lands with a finish equal to the optimistic one,
  // which is the case `applyTaskDatesDelta` alone cannot tell apart.
  it('clears the server baseline variance, and an equal-finish CPM delta keeps it cleared', async () => {
    const baselined: Task = {
      ...baseTask,
      baselineFinish: '2026-01-08',
      baselineFinishVarianceDays: 0,
    };
    qc.setQueryData<Task[]>(['tasks', 'proj1'], [baselined]);
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'proj1',
      planned_start: '2026-01-06',
      optimistic: { start: '2026-01-06', finish: '2026-01-13' },
    });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached?.[0].finish).toBe('2026-01-13');
    });
    const dragged = qc.getQueryData<Task[]>(['tasks', 'proj1'])![0];
    expect(dragged.baselineFinishVarianceDays).toBeUndefined();

    const spliced = applyTaskDatesDelta(dragged, {
      id: 't1',
      early_start: '2026-01-06',
      early_finish: '2026-01-13',
      late_start: '2026-01-06',
      late_finish: '2026-01-13',
      total_float: 0,
      free_float: 0,
      is_critical: false,
      planned_start: '2026-01-06',
      duration: 7,
    });
    expect(spliced.finish).toBe('2026-01-13');
    expect(spliced.baselineFinishVarianceDays).toBeUndefined();
    // …so the chip is on its fallback, and the WebSocket handler's refetch
    // trigger (`needsBaselineVarianceRefetch`) fires for this row.
    expect(needsBaselineVarianceRefetch(spliced)).toBe(true);
  });

  describe('date-gated optimistic status promotion (#336)', () => {
    const TODAY = '2026-05-05';

    beforeEach(() => {
      // Pin Date only — leave setTimeout real so waitFor can flush.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('promotes a NOT_STARTED task to IN_PROGRESS when dragged to today', async () => {
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

      result.current.mutate({
        id: 't1',
        projectId: 'proj1',
        planned_start: TODAY,
        optimistic: { start: TODAY },
      });

      await waitFor(() => {
        const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
        expect(cached?.[0].status).toBe('IN_PROGRESS');
        expect(cached?.[0].start).toBe(TODAY);
      });
    });

    it('promotes when dragged to a past date', async () => {
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

      result.current.mutate({
        id: 't1',
        projectId: 'proj1',
        planned_start: '2026-04-01',
        optimistic: { start: '2026-04-01' },
      });

      await waitFor(() => {
        const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
        expect(cached?.[0].status).toBe('IN_PROGRESS');
      });
    });

    it('does not promote when dragged to a future date', async () => {
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

      result.current.mutate({
        id: 't1',
        projectId: 'proj1',
        planned_start: '2026-06-01',
        optimistic: { start: '2026-06-01' },
      });

      await waitFor(() => {
        const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
        expect(cached?.[0].status).toBe('NOT_STARTED');
      });
    });

    it('does not promote a BACKLOG or already-IN_PROGRESS task', async () => {
      const backlog: Task = { ...baseTask, id: 't1', status: 'BACKLOG' };
      const inProgress: Task = { ...baseTask, id: 't2', status: 'IN_PROGRESS' };
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [backlog, inProgress]);
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

      result.current.mutate({
        id: 't1',
        projectId: 'proj1',
        planned_start: TODAY,
        optimistic: { start: TODAY },
      });

      await waitFor(() => {
        const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
        expect(cached?.[0].status).toBe('BACKLOG');
        expect(cached?.[1].status).toBe('IN_PROGRESS'); // untouched
      });
    });

    it('respects an explicit status in the optimistic payload', async () => {
      qc.setQueryData<Task[]>(['tasks', 'proj1'], [baseTask]);
      const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

      result.current.mutate({
        id: 't1',
        projectId: 'proj1',
        planned_start: TODAY,
        optimistic: { start: TODAY, status: 'NOT_STARTED' },
      });

      await waitFor(() => {
        const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
        expect(cached?.[0].status).toBe('NOT_STARTED');
      });
    });
  });
});

describe('useReparentTask', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('POSTs new_parent_id in the request body to the reparent endpoint', async () => {
    const { result } = renderHook(() => useReparentTask('proj1'), {
      wrapper: makeWrapper(qc),
    });
    result.current.mutate({ taskId: 't1', newParentId: 'summary-99' });

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/proj1/tasks/t1/reparent/', {
        new_parent_id: 'summary-99',
      }),
    );
  });

  it('passes null as new_parent_id when promoting to root', async () => {
    const { result } = renderHook(() => useReparentTask('proj1'), {
      wrapper: makeWrapper(qc),
    });
    result.current.mutate({ taskId: 't1', newParentId: null });

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/proj1/tasks/t1/reparent/', {
        new_parent_id: null,
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Coverage tests for the remaining hooks. Each hook has the same skeleton:
//   1. mutationFn issues an HTTP call to a project-scoped endpoint
//   2. onSuccess invalidates ['tasks', projectId ?? undefined]
// We exercise both projectId branches (string and null) and verify the call
// shape — that is enough to lift branch coverage above the 80% floor.
// ---------------------------------------------------------------------------

describe('useCreateTask', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({
      data: {
        id: 'new',
        name: 'X',
        project: 'p1',
        wbs_path: null,
        duration: 1,
        status: 'NOT_STARTED',
        percent_complete: 0,
      },
    });
  });

  it('POSTs the project id and payload, then invalidates the tasks cache', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'New', duration: 5 });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/tasks/', { project: 'p1', name: 'New', duration: 5 }),
    );
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] }));
  });

  it('forwards board_lane only when the lane compose supplies one (#2952/#2967)', async () => {
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Laned', duration: 1, status: 'REVIEW', board_lane: 'qa' });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/tasks/', {
        project: 'p1',
        name: 'Laned',
        duration: 1,
        status: 'REVIEW',
        board_lane: 'qa',
      }),
    );
  });

  it('omits board_lane entirely on an unladen board (#2952)', async () => {
    // The field is optional on the payload type, so what this pins is not a type
    // error: an unconditional spread would put `board_lane: undefined` on every create
    // the app makes, which the server's lane validation then has to reason about. An
    // unladen board must POST exactly the body it always has.
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Plain', duration: 1 });
    await waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock.mock.calls[0][1]).not.toHaveProperty('board_lane');
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCreateTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'New', duration: 5 });
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });

  it('includes parent_id in the POST body when provided (non-null)', async () => {
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Child Task', duration: 3, parent_id: 'phase-1' });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/tasks/',
        expect.objectContaining({ parent_id: 'phase-1' }),
      ),
    );
  });

  it('includes status in the POST body when provided (non-null)', async () => {
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Status Task', duration: 3, status: 'IN_PROGRESS' });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/tasks/',
        expect.objectContaining({ status: 'IN_PROGRESS' }),
      ),
    );
  });

  it('omits parent_id from the POST body when parent_id is null', async () => {
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Root Task', duration: 3, parent_id: null });
    await waitFor(() => expect(postMock).toHaveBeenCalled());
    const callArgs = postMock.mock.calls[0][1] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('parent_id');
  });

  it('includes story_points in the POST body when provided (#1961)', async () => {
    // Estimate persistence on create was previously dropped by the mutationFn
    // even for agile projects; ADR-0418 forwards it on every methodology.
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'Estimated Task', duration: 3, story_points: 5 });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/tasks/',
        expect.objectContaining({ story_points: 5 }),
      ),
    );
  });

  it('omits story_points from the POST body when undefined', async () => {
    const { result } = renderHook(() => useCreateTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate({ name: 'No Estimate', duration: 3 });
    await waitFor(() => expect(postMock).toHaveBeenCalled());
    const callArgs = postMock.mock.calls[0][1] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('story_points');
  });
});

describe('useUpdateTask', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    patchMock.mockResolvedValue({ data: {} });
  });

  it('PATCHes the task without project/projectId fields', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', name: 'Renamed', percent_complete: 50 });
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', {
        name: 'Renamed',
        percent_complete: 50,
      }),
    );
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] }));
  });

  it('refreshes the cached sprint list on success so WIP/completed aggregates stay live (#3568)', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', status: 'IN_PROGRESS' });
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'p1'] }),
    );
  });

  it('invalidates the edited task-history key on success (#1867)', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', name: 'Renamed' });
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'p1', 't1'] }),
    );
  });

  it('optimistically maps snake_case payload to the cached camelCase task (#965)', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask]);
    // Never resolve (once), so the optimistic state from onMutate is observable
    // without leaking a hung mock into later tests.
    patchMock.mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      percent_complete: 65,
      status: 'IN_PROGRESS',
      notes: 'note',
    });

    await waitFor(() => {
      const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
      expect(t.progress).toBe(65); // percent_complete → progress
    });
    const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
    expect(t.status).toBe('IN_PROGRESS');
    expect(t.notes).toBe('note');
  });

  it('rolls the optimistic update back when the PATCH fails (#965)', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask]);
    patchMock.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', percent_complete: 99 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
    expect(t.progress).toBe(0); // restored from the pre-mutation snapshot
  });

  it('surfaces the conflict toast on a 409 by default', async () => {
    patchMock.mockRejectedValueOnce(makeConflictError());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', name: 'X', baseVersion: 2 });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastActionMock).toHaveBeenCalled();
  });

  it('suppresses the conflict toast when suppressConflictToast is set (#2036)', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask]);
    patchMock.mockRejectedValueOnce(makeConflictError());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      name: 'X',
      baseVersion: 2,
      suppressConflictToast: true,
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    // The caller (TaskFormModal) renders its own banner instead.
    expect(toastActionMock).not.toHaveBeenCalled();
    // Rollback still runs.
    const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
    expect(t.name).toBe('Task 1');
  });

  it('never sends the suppressConflictToast flag to the API (#2036)', async () => {
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      name: 'X',
      baseVersion: 2,
      suppressConflictToast: true,
    });
    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const body = patchMock.mock.calls[0][1] as Record<string, unknown>;
    expect(body).not.toHaveProperty('suppressConflictToast');
    expect(body).not.toHaveProperty('baseVersion');
  });
});

describe('useIndentTask / useOutdentTask', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: { updated: [], warning: null } });
  });

  it('useIndentTask POSTs to /indent/ and invalidates with the projectId', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useIndentTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/t1/indent/'));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] }));
  });

  it('useIndentTask falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useIndentTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });

  it('useOutdentTask POSTs to /outdent/ for the given projectId', async () => {
    const { result } = renderHook(() => useOutdentTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/t1/outdent/'));
  });

  it('useOutdentTask falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useOutdentTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

describe('useReparentTask null projectId branch', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useReparentTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate({ taskId: 't1', newParentId: null });
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

describe('useDeleteTask', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('issues DELETE for the task and invalidates the project cache', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/tasks/t1/'));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] }));
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

describe('useBulkDeleteTasks', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: {} });
  });

  it('POSTs delete operations to the bulk endpoint', async () => {
    const { result } = renderHook(() => useBulkDeleteTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1', 't2']);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/bulk/', {
        operations: [
          { op: 'delete', id: 't1' },
          { op: 'delete', id: 't2' },
        ],
      }),
    );
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkDeleteTasks(null), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1']);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });

  it('fails the mutation when the 207 response refuses a row (#2723)', async () => {
    // The endpoint applies rows independently, so a refused delete comes back inside
    // a 2xx. Without this the mutation would resolve and the UI would report a
    // deletion that never happened.
    postMock.mockResolvedValue({
      data: {
        applied: [],
        rejected: [
          { index: 0, id: 't1', code: 'forbidden', message: 'You may not edit this task.' },
        ],
        skipped: [],
      },
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkDeleteTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1']);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as BulkRowRejectedError).rejected).toHaveLength(1);
    expect((result.current.error as BulkRowRejectedError).rejected[0].code).toBe('forbidden');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('succeeds when the 207 response refuses nothing', async () => {
    postMock.mockResolvedValue({ data: { applied: [], rejected: [], skipped: [] } });
    const { result } = renderHook(() => useBulkDeleteTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1']);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });
});

describe('useBulkCreateTasks (#3038)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({
      data: { applied: [], rejected: [], skipped: [], operation_id: null },
    });
  });

  it('POSTs create operations with no `origin` key when none is given', async () => {
    // The keyboard `⌘⌥P` phase-adopt create (ScheduleView) calls the hook this way —
    // the server keeps today's default provenance (HAND) when the body carries no
    // `origin` at all.
    const { result } = renderHook(() => useBulkCreateTasks('p1'), { wrapper: makeWrapper(qc) });
    const operations = [{ op: 'create' as const, id: 't1', data: { name: 'A' } }];
    result.current.mutate(operations);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/bulk/', { operations }),
    );
    expect(postMock.mock.calls[0][1]).not.toHaveProperty('origin');
  });

  it("forwards `origin: 'paste'` when the hook is instantiated for paste-many", async () => {
    const { result } = renderHook(() => useBulkCreateTasks('p1', 'paste'), {
      wrapper: makeWrapper(qc),
    });
    const operations = [{ op: 'create' as const, id: 't1', data: { name: 'A' } }];
    result.current.mutate(operations);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/bulk/', {
        operations,
        origin: 'paste',
      }),
    );
  });
});

describe('useBulkUpdateTasks (#2756 pt.2)', () => {
  let qc: QueryClient;
  const BODY = {
    applied: [{ index: 0, id: 't1', op: 'update', outcome: 'updated' }],
    rejected: [{ index: 1, id: 't2', code: 'forbidden', message: 'You may not edit this task.' }],
    skipped: [],
    operation_id: null,
  };

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: BODY });
  });

  it('POSTs the update operations verbatim to the bulk endpoint', async () => {
    const { result } = renderHook(() => useBulkUpdateTasks('p1'), { wrapper: makeWrapper(qc) });
    const operations = [{ op: 'update' as const, id: 't1', data: { delivery_mode: 'scrum' } }];
    result.current.mutate(operations);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/bulk/', { operations }),
    );
  });

  it('resolves with the 207 body instead of throwing on a partial batch', async () => {
    // Diverges from useBulkDeleteTasks deliberately: "12 of 15 updated" is the
    // everyday outcome of a mixed selection, and a throw would collapse the
    // per-row report back to all-or-nothing (ADR-0810).
    const { result } = renderHook(() => useBulkUpdateTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate([{ op: 'update', id: 't1', data: {} }]);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(BODY);
  });

  it('invalidates the resource pool — an owner write creates TaskResource rows', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkUpdateTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate([{ op: 'update', id: 't1', data: {} }]);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-resource-pool', 'p1'] }),
    );
  });

  it('refreshes the sprint totals, which a batch can move', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkUpdateTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate([{ op: 'update', id: 't1', data: {} }]);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'p1'] }),
    );
  });

  it('refreshes history only for rows the server actually changed', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkUpdateTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate([{ op: 'update', id: 't1', data: {} }]);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'p1', 't1'] }),
    );
    // t2 was rejected — it wrote no history entry to refresh.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['task-history', 'p1', 't2'] });
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkUpdateTasks(null), { wrapper: makeWrapper(qc) });
    result.current.mutate([{ op: 'update', id: 't1', data: {} }]);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

describe('useRestoreTask (#2078)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: { id: 't1', name: 'Foundation' } });
  });

  it('POSTs to the restore endpoint and invalidates the tasks + task-history caches', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRestoreTask('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/tasks/t1/restore/'));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] }));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'p1', 't1'] });
  });
});

describe('useBulkRestoreTasks (#2078)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: {} });
  });

  it('sends one restore POST per id (the single endpoint, not a bulk op)', async () => {
    const { result } = renderHook(() => useBulkRestoreTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1', 't2']);
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/tasks/t1/restore/'));
    expect(postMock).toHaveBeenCalledWith('/tasks/t2/restore/');
    expect(postMock).toHaveBeenCalledTimes(2);
  });

  it('caps concurrent restore POSTs (#3121)', async () => {
    let inFlight = 0;
    let peak = 0;
    postMock.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return { data: {} };
    });
    const ids = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const { result } = renderHook(() => useBulkRestoreTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(ids);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledTimes(30);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('attempts every id on partial failure and reports restored vs failed (#3121)', async () => {
    postMock.mockImplementation((url: string) => {
      if (url === '/tasks/t2/restore/') return Promise.reject(new Error('409'));
      return Promise.resolve({ data: {} });
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkRestoreTasks('p1'), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1', 't2', 't3']);
    await waitFor(() => expect(result.current.isError).toBe(true));
    const err = result.current.error as BulkRestoreError;
    expect(err).toBeInstanceOf(BulkRestoreError);
    expect(err.restored).toEqual(['t1', 't3']);
    expect(err.failed).toEqual(['t2']);
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] });
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useBulkRestoreTasks(null), { wrapper: makeWrapper(qc) });
    result.current.mutate(['t1']);
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

describe('useReorderTasks', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: {} });
  });

  it('POSTs the parent_path and ordered_ids payload', async () => {
    const { result } = renderHook(() => useReorderTasks('p1'), { wrapper: makeWrapper(qc) });
    const payload = { parent_path: '1', ordered_ids: ['t2', 't1'] };
    result.current.mutate(payload);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/projects/p1/tasks/reorder/', payload),
    );
  });

  it('falls back to undefined query key when projectId is null', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useReorderTasks(null), { wrapper: makeWrapper(qc) });
    result.current.mutate({ parent_path: '', ordered_ids: ['t1'] });
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
  });
});

// ---------------------------------------------------------------------------
// usePromoteTask — sends only `planned_start`. The date-gated status
// transition is enforced server-side in TaskSerializer.update so every
// `planned_start` mutation path (gutter promote, Gantt drag, drawer date
// edit, integration sync) behaves identically (#336).
// ---------------------------------------------------------------------------
describe('usePromoteTask', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('PATCHes only planned_start; status transition is decided server-side', async () => {
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'proj1', planned_start: '2026-06-15' });

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', {
        planned_start: '2026-06-15',
      }),
    );
  });

  it('clears the server baseline variance on the promoted row (#4203)', async () => {
    qc.setQueryData<Task[]>(
      ['tasks', 'proj1'],
      [{ ...baseTask, baselineFinish: '2026-01-08', baselineFinishVarianceDays: 0 }],
    );
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'proj1', planned_start: '2026-06-15' });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'proj1']);
      expect(cached?.[0].plannedStart).toBe('2026-06-15');
    });
    expect(qc.getQueryData<Task[]>(['tasks', 'proj1'])![0].baselineFinishVarianceDays).toBe(
      undefined,
    );
  });

  it('invalidates the tasks cache for the project on success', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'proj1', planned_start: '2026-07-01' });

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj1'] }),
    );
  });
});

// --- Sprint/Phase/WBS guardrail parsers (ADR-0101) ----------------------------

describe('parseGuardrailWarnings', () => {
  it('returns the warnings array from a successful response', () => {
    const data = {
      id: 't1',
      warnings: [
        { rule: 'phase_in_sprint', detail: 'Phases group work; assign the tasks inside it.' },
      ],
    };
    const out = parseGuardrailWarnings(data);
    expect(out).toHaveLength(1);
    expect(out[0].rule).toBe('phase_in_sprint');
  });

  it('returns [] when there are no warnings', () => {
    expect(parseGuardrailWarnings({ id: 't1' })).toEqual([]);
  });

  it('filters out malformed entries', () => {
    const data = {
      warnings: [{ rule: 'summary_in_sprint', detail: 'x' }, { rule: 123 }, null, 'nope'],
    };
    expect(parseGuardrailWarnings(data)).toHaveLength(1);
  });

  it('returns [] for non-object input', () => {
    expect(parseGuardrailWarnings(null)).toEqual([]);
    expect(parseGuardrailWarnings('x')).toEqual([]);
  });

  it('drops a dropped_fields notice — it is not an overridable guardrail (#2899)', () => {
    // The server's warnings array carries two kinds now. Both call sites render this
    // result as a sprint assignment the user can Undo, so letting a dropped-key notice
    // through would offer an Undo for a write that never happened.
    const data = {
      warnings: [{ rule: 'dropped_fields', detail: 'Ignored key(s) not written: predecessors.' }],
    };
    expect(parseGuardrailWarnings(data)).toEqual([]);
  });

  it('keeps the guardrail entries when both kinds arrive together', () => {
    const data = {
      warnings: [
        { rule: 'dropped_fields', detail: 'Ignored key(s) not written: parent_id.' },
        { rule: 'task_outside_sprint_window', detail: 'Outside the sprint window.' },
      ],
    };
    const out = parseGuardrailWarnings(data);
    expect(out).toHaveLength(1);
    expect(out[0].rule).toBe('task_outside_sprint_window');
  });

  it('drops an unrecognized rule rather than assuming it is overridable', () => {
    expect(parseGuardrailWarnings({ warnings: [{ rule: 'invented_later', detail: 'x' }] })).toEqual(
      [],
    );
  });
});

describe('parseGuardrailBlockedError', () => {
  it('narrows a guardrail_blocked error payload', () => {
    const err = {
      response: {
        data: {
          code: 'guardrail_blocked',
          rule: 'phase_in_sprint',
          detail: 'Summary tasks distort velocity.',
          suggested_action: 'assign_child_tasks',
        },
      },
    };
    const out = parseGuardrailBlockedError(err);
    expect(out).not.toBeNull();
    expect(out?.rule).toBe('phase_in_sprint');
  });

  it('returns null for a different error code', () => {
    const err = { response: { data: { code: 'milestone_rollup_locked' } } };
    expect(parseGuardrailBlockedError(err)).toBeNull();
  });

  it('returns null for non-object input', () => {
    expect(parseGuardrailBlockedError(null)).toBeNull();
    expect(parseGuardrailBlockedError(undefined)).toBeNull();
  });

  it('returns null when the error carries no response body', () => {
    // A transport-level failure (no HTTP response at all) must not be mistaken
    // for a guardrail block — response?.data is undefined, not an object.
    expect(parseGuardrailBlockedError(new Error('Network Error'))).toBeNull();
    expect(parseGuardrailBlockedError({ response: { data: null } })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Remaining branch coverage: the "no snapshot to roll back to" error paths, the
// non-matching-task arms of every optimistic cache map, the conflict toast's
// Reload action, the null-projectId invalidation keys the sibling specs skip,
// and usePromoteTask's sprint passthrough (#2170).
// ---------------------------------------------------------------------------

describe('optimistic rollback with no prior cache snapshot', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    patchMock.mockResolvedValue({ data: {} });
  });

  it('useRescheduleTask leaves the absent cache alone when there was nothing to snapshot (#2717)', async () => {
    patchMock.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useRescheduleTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      planned_start: '2026-01-05',
      optimistic: { start: '2026-01-05' },
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    // onMutate no-ops on a missing cache entry (#2717) → nothing to restore.
    expect(qc.getQueryData<Task[]>(['tasks', 'p1'])).toBeUndefined();
  });

  it('usePromoteTask survives an error with no prior cache entry (#2717)', async () => {
    patchMock.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', planned_start: '2026-01-05' });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(qc.getQueryData<Task[]>(['tasks', 'p1'])).toBeUndefined();
  });

  it('useToggleComplete survives an error with no prior cache entry (#2717)', async () => {
    patchMock.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useToggleComplete(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', previousStatus: 'NOT_STARTED' });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(qc.getQueryData<Task[]>(['tasks', 'p1'])).toBeUndefined();
  });
});

describe('optimistic patches never touch sibling tasks', () => {
  let qc: QueryClient;
  const other: Task = { ...baseTask, id: 't2', name: 'Untouched', progress: 10 };

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    // Hang the request so the onMutate state stays observable.
    patchMock.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    patchMock.mockReset();
    patchMock.mockResolvedValue({ data: {} });
  });

  it('useUpdateTask patches only the edited row', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask, other]);
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', name: 'Renamed', percent_complete: 80 });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'p1']);
      expect(cached?.[0].name).toBe('Renamed');
    });
    const cached = qc.getQueryData<Task[]>(['tasks', 'p1']);
    expect(cached?.[1].name).toBe('Untouched');
    expect(cached?.[1].progress).toBe(10);
  });

  it('usePromoteTask moves only the promoted row', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask, other]);
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', planned_start: '2026-09-09' });

    await waitFor(() => {
      const cached = qc.getQueryData<Task[]>(['tasks', 'p1']);
      expect(cached?.[0].plannedStart).toBe('2026-09-09');
    });
    expect(qc.getQueryData<Task[]>(['tasks', 'p1'])?.[1].plannedStart ?? null).toBeNull();
  });
});

describe('usePromoteTask sprint passthrough (#2170)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    patchMock.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    patchMock.mockReset();
    patchMock.mockResolvedValue({ data: {} });
  });

  it('sends the sprint in the PATCH and lands the card in that sprint optimistically', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [baseTask]);
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      planned_start: '2026-09-09',
      status: 'NOT_STARTED',
      sprint: 'sprint-9',
    });

    await waitFor(() => {
      const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
      expect(t.sprintId).toBe('sprint-9');
    });
    expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', {
      planned_start: '2026-09-09',
      status: 'NOT_STARTED',
      sprint: 'sprint-9',
    });
  });

  it('clears the sprint when null is passed (unscoped promote)', async () => {
    qc.setQueryData<Task[]>(['tasks', 'p1'], [{ ...baseTask, sprintId: 'sprint-1' }]);
    const { result } = renderHook(() => usePromoteTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({
      id: 't1',
      projectId: 'p1',
      planned_start: '2026-09-09',
      sprint: null,
    });

    await waitFor(() => {
      const [t] = qc.getQueryData<Task[]>(['tasks', 'p1']) ?? [];
      expect(t.sprintId).toBeNull();
    });
  });
});

describe('null-projectId invalidation keys', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    postMock.mockResolvedValue({ data: {} });
    deleteMock.mockResolvedValue({ data: {} });
  });

  it('useRestoreTask coerces a null projectId to undefined on both keys', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRestoreTask(null), { wrapper: makeWrapper(qc) });
    result.current.mutate('t1');

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', undefined, 't1'] });
  });

  it('useRemoveDependency coerces a null projectId to undefined', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRemoveDependency(null), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 'd1', predecessor: 'a', successor: 'b' });

    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/dependencies/d1/'));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', undefined] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', undefined] });
  });
});

describe('conflict toast Reload action (ADR-0217)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    patchMock.mockResolvedValue({ data: {} });
  });

  it('refetches the project tasks when the user presses Reload', async () => {
    patchMock.mockRejectedValueOnce(makeConflictError());
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ id: 't1', projectId: 'p1', name: 'Mine', baseVersion: 2 });
    await waitFor(() => expect(toastActionMock).toHaveBeenCalled());

    // Nothing is refetched until the user acts on the toast.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] });

    const [, action] = toastActionMock.mock.calls[0];
    expect(action.label).toBe('Reload');
    action.onClick();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p1'] });
  });
});

describe('buildCopyName exhaustion fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-05T12:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('falls back to a timestamped suffix once every numbered copy is taken', () => {
    const taken = ['Foo (copy)'];
    for (let n = 2; n < 1000; n++) taken.push(`Foo (copy ${n})`);

    const name = buildCopyName('Foo', taken);

    expect(name).toBe(`Foo (copy ${Date.now()})`);
    expect(taken).not.toContain(name);
  });
});

describe('useUpdateTask — read-only demo date edits (ADR-1197 D4, #3926)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
    useDemoOverlayStore.getState().clear();
    useReconcileStore.setState({ entries: {} });
    // `isDemoReadOnlySync` reads the app SINGLETON, not this test's client.
    appQueryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: true });
  });

  afterEach(() => {
    useDemoOverlayStore.getState().clear();
    appQueryClient.removeQueries({ queryKey: ['edition'] });
  });

  function rejectWith(err: AxiosError) {
    patchMock.mockRejectedValueOnce(err);
  }

  const demo403 = () => {
    const err = new AxiosError('Request failed with status code 403');
    err.config = { headers: new AxiosHeaders() };
    err.response = {
      status: 403,
      data: { detail: 'read-only demo', code: 'demo_read_only' },
      statusText: '',
      headers: {},
      config: err.config,
    } as AxiosError['response'];
    return err;
  };

  const plain403 = () => {
    const err = new AxiosError('Request failed with status code 403');
    err.config = { headers: new AxiosHeaders() };
    err.response = {
      status: 403,
      data: { detail: 'Not permitted.' },
      statusText: '',
      headers: {},
      config: err.config,
    } as AxiosError['response'];
    return err;
  };

  it('keeps an authored planned_start in the overlay and skips the rejection strip', async () => {
    // The milestone date popover and build-mode date edits write through THIS hook,
    // not useRescheduleTask — so a demo visitor moving a milestone must see it hold.
    rejectWith(demo403());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', planned_start: '2026-07-14' });

    await waitFor(() =>
      expect(useDemoOverlayStore.getState().entries.get('t1')).toEqual({ start: '2026-07-14' }),
    );
    // ADR-0784's strip offers a Retry that can never succeed here.
    expect(Object.values(useReconcileStore.getState().entries).map((e) => e.status)).not.toContain(
      'rejected',
    );
  });

  // NEGATIVE CONTROL — without it the branch above could be passing vacuously.
  it('a plain 403 still takes the ordinary rejection path and writes no overlay', async () => {
    rejectWith(plain403());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', planned_start: '2026-07-14' });

    await waitFor(() =>
      expect(Object.values(useReconcileStore.getState().entries).map((e) => e.status)).toContain(
        'rejected',
      ),
    );
    expect(useDemoOverlayStore.getState().entries.size).toBe(0);
  });

  it('writes no overlay on a demo-coded 403 when the deployment is NOT a demo', async () => {
    appQueryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: false });
    rejectWith(demo403());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', planned_start: '2026-07-14' });

    await waitFor(() =>
      expect(Object.values(useReconcileStore.getState().entries).map((e) => e.status)).toContain(
        'rejected',
      ),
    );
    expect(useDemoOverlayStore.getState().entries.size).toBe(0);
  });

  it('leaves a refused NON-date edit on the ordinary path (the named asymmetry)', async () => {
    rejectWith(demo403());
    const { result } = renderHook(() => useUpdateTask(), { wrapper: makeWrapper(qc) });
    result.current.mutate({ id: 't1', projectId: 'p1', name: 'Renamed' });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDemoOverlayStore.getState().entries.size).toBe(0);
  });
});
