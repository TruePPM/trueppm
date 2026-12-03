/**
 * The offline board snapshot must not persist the slim Schedule bootstrap (#3382).
 *
 * The bootstrap paints `['tasks', projectId]` with rows that omit 66 of the list's
 * fields, and the only record that they are slim is `useScheduleTasks`' module state.
 * A snapshot taken then would be seeded back on the next offline open as FULL rows —
 * nothing in IndexedDB carries the flag — and every board reader would treat the
 * omitted defaults (no notes, no blockers, no `can_edit`) as the stored values.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Task, TaskLink } from '@/types';

const { putBoardSnapshotMock, getBoardSnapshotMock, slimMock } = vi.hoisted(() => ({
  putBoardSnapshotMock: vi.fn().mockResolvedValue(undefined),
  getBoardSnapshotMock: vi.fn().mockResolvedValue(undefined),
  slimMock: vi.fn<(projectId: string | undefined) => boolean>(() => false),
}));

vi.mock('./cardStatusQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cardStatusQueue')>()),
  putBoardSnapshot: putBoardSnapshotMock,
  getBoardSnapshot: getBoardSnapshotMock,
  getAllQueuedOps: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/hooks/useScheduleTasks', () => ({ isSlimScheduleCache: slimMock }));

import { useBoardOffline } from './useBoardOffline';

const PID = 'p1';
const TASKS = [{ id: 't1', name: 'Draft', status: 'NOT_STARTED' }] as unknown as Task[];
const DEPS = [{ id: 'd1', predecessorId: 't1', successorId: 't2' }] as unknown as TaskLink[];
const CONFIG = [{ status: 'NOT_STARTED', label: 'To do' }];

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

function seededClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['tasks', PID], TASKS);
  qc.setQueryData(['dependencies', PID], DEPS);
  qc.setQueryData(['boardConfig', PID], CONFIG);
  return qc;
}

describe('useBoardOffline — the snapshot waits for the full rows (#3382)', () => {
  beforeEach(() => {
    putBoardSnapshotMock.mockClear();
    slimMock.mockReset().mockReturnValue(false);
  });

  it('does not persist while the cached rows are the slim bootstrap projection', () => {
    slimMock.mockReturnValue(true);
    const qc = seededClient();
    renderHook(() => useBoardOffline(PID), { wrapper: wrapperFor(qc) });
    // A cache event while slim (a WebSocket splice, an optimistic write) is not a snapshot.
    qc.setQueryData(['tasks', PID], [...TASKS]);
    expect(slimMock).toHaveBeenCalledWith(PID);
    expect(putBoardSnapshotMock).not.toHaveBeenCalled();
  });

  it('persists once the full rows replace the slim ones — the guard delays, it does not disable', () => {
    slimMock.mockReturnValue(true);
    const qc = seededClient();
    renderHook(() => useBoardOffline(PID), { wrapper: wrapperFor(qc) });
    expect(putBoardSnapshotMock).not.toHaveBeenCalled();

    slimMock.mockReturnValue(false);
    qc.setQueryData(['tasks', PID], [...TASKS]);
    expect(putBoardSnapshotMock).toHaveBeenCalledTimes(1);
    expect(putBoardSnapshotMock.mock.calls[0][0]).toMatchObject({ tasks: TASKS });
  });
});
