import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import { usePromoteTask, useRescheduleTask } from './useTaskMutations';

const patchMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: patchMock, delete: vi.fn() },
}));

const KEY = ['tasks', 'p1'];

interface Deferred {
  resolve: (this: void) => void;
  reject: (this: void) => void;
}

function setup() {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  qc.setQueryData(KEY, [
    { id: 't1', name: 'One', status: 'NOT_STARTED', plannedStart: '2030-01-01' },
    { id: 't2', name: 'Two', status: 'NOT_STARTED', plannedStart: '2030-01-01' },
  ] as Task[]);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  const row = (id = 't1') => qc.getQueryData<Task[]>(KEY)!.find((t) => t.id === id)!;
  return { qc, wrapper, row };
}

const requests: Deferred[] = [];

beforeEach(() => {
  requests.length = 0;
  patchMock.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        requests.push({
          resolve: () => resolve({ data: {} }),
          reject: () => reject(new Error('refused')),
        });
      }),
  );
});

async function settle(index: number, how: keyof Deferred) {
  await act(async () => {
    requests[index][how]();
    await Promise.resolve();
  });
}

describe.each(['drag', 'move'] as const)('overlapping %s writes', (kind) => {
  async function start() {
    const ctx = setup();
    const { result } = renderHook(() => ({ drag: useRescheduleTask(), move: usePromoteTask() }), {
      wrapper: ctx.wrapper,
    });
    for (const [i, date] of ['2030-02-01', '2030-03-01'].entries()) {
      act(() => {
        const base = { id: 't1', projectId: 'p1', planned_start: date };
        if (kind === 'drag') {
          result.current.drag.mutate({ ...base, optimistic: { plannedStart: date } });
        } else {
          result.current.move.mutate(base);
        }
      });
      await waitFor(() => expect(requests).toHaveLength(i + 1));
    }
    expect(ctx.row().plannedStart).toBe('2030-03-01');
    return ctx;
  }

  it.each([
    ['A then B', 0, 1],
    ['B then A', 1, 0],
  ])('returns to the confirmed date when both are refused, %s', async (_name, first, second) => {
    const { row } = await start();
    await settle(first, 'reject');
    await settle(second, 'reject');
    await waitFor(() => expect(row().plannedStart).toBe('2030-01-01'));
  });

  it('keeps the newer accepted date when the older write is refused', async () => {
    const { row } = await start();
    await settle(1, 'resolve');
    await settle(0, 'reject');
    expect(row().plannedStart).toBe('2030-03-01');
  });

  it('does not revert another task', async () => {
    const { qc, row } = await start();
    qc.setQueryData<Task[]>(KEY, (old) =>
      old!.map((t) => (t.id === 't2' ? { ...t, name: 'Renamed' } : t)),
    );
    await settle(0, 'reject');
    await settle(1, 'reject');
    expect(row('t2').name).toBe('Renamed');
  });
});
