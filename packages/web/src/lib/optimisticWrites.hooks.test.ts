/**
 * Every hook that settles through `beginOptimisticWrite` has to call `commit()`. One that
 * does not still looks right until a later write is refused: the accepted write then counts
 * as in flight forever, so the refusal brings its value back over what the server has sent
 * since, and the refetch that would correct it never runs.
 *
 * `useTaskDelete` is not in the table: its `commit` only frees the remembered list order,
 * which changes nothing on screen.
 */
import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePullItem } from '@/features/programs/backlog/hooks/usePullItem';
import type { BacklogItem, MemberProject } from '@/features/programs/backlog/types';
import {
  useReorderBacklog,
  useReparentStory,
} from '@/features/project/backlog/hooks/useProductBacklog';
import type { ProductBacklog } from '@/features/project/backlog/types';
import { useUpdateTaskStatus } from '@/hooks/useBoardTasks';
import { useAttachLabel, useDetachLabel } from '@/hooks/useLabels';
import { useMyWorkStatusUpdate } from '@/hooks/useMyWork';
import {
  usePromoteTask,
  useRescheduleTask,
  useToggleComplete,
  useUpdateTask,
} from '@/hooks/useTaskMutations';
import type { Task } from '@/types';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: send, patch: send, delete: send },
}));

interface Case {
  name: string;
  key: unknown[];
  seed: unknown;
  /** What the server has sent by the time the second write starts. */
  newer: unknown;
  /** Renders the hook's two writes: the accepted one, then the refused one. */
  useWrites: () => [accepted: () => void, refused: () => void];
}

const TASKS = ['tasks', 'p1'];
const task = (fields: Partial<Task>) => [{ id: 't1', status: 'NOT_STARTED', ...fields }];
const backlog = (...ids: string[]) =>
  ({ epics: [], ungrouped: ids.map((id) => ({ id })) }) as unknown as ProductBacklog;
const item = (fields: Partial<BacklogItem>) => [{ id: 'i1', status: 'PROPOSED', ...fields }];
const pill = { id: 'l1', name: 'Risk', color: '#000' };
const project = (id: string) => ({ id, name: id }) as MemberProject;
const myWork = (status: string) => ({
  pages: [{ results: [{ id: 't1', status }] }],
  pageParams: [null],
});

const CASES: Case[] = [
  {
    name: 'useUpdateTask',
    key: TASKS,
    seed: task({ name: 'first' }),
    newer: task({ name: 'newer' }),
    useWrites: () => {
      const { mutate } = useUpdateTask();
      const write = (name: string) => () => mutate({ id: 't1', projectId: 'p1', name });
      return [write('accepted'), write('refused')];
    },
  },
  {
    name: 'useRescheduleTask',
    key: TASKS,
    seed: task({ start: '2030-01-01' }),
    newer: task({ start: '2030-04-01' }),
    useWrites: () => {
      const { mutate } = useRescheduleTask();
      const write = (start: string) => () =>
        mutate({ id: 't1', projectId: 'p1', planned_start: start, optimistic: { start } });
      return [write('2030-02-01'), write('2030-03-01')];
    },
  },
  {
    name: 'usePromoteTask',
    key: TASKS,
    seed: task({ plannedStart: null }),
    newer: task({ plannedStart: '2090-04-01' }),
    useWrites: () => {
      const { mutate } = usePromoteTask();
      const write = (date: string) => () =>
        mutate({ id: 't1', projectId: 'p1', planned_start: date });
      return [write('2090-02-01'), write('2090-03-01')];
    },
  },
  {
    name: 'useToggleComplete',
    key: TASKS,
    seed: task({ progress: 0 }),
    newer: task({ status: 'IN_PROGRESS', progress: 40, isComplete: false }),
    useWrites: () => {
      const { mutate } = useToggleComplete();
      const write = (previousStatus: Task['status']) => () =>
        mutate({ id: 't1', projectId: 'p1', previousStatus });
      return [write('NOT_STARTED'), write('IN_PROGRESS')];
    },
  },
  {
    name: 'useUpdateTaskStatus',
    key: TASKS,
    seed: task({}),
    newer: task({ status: 'REVIEW' }),
    useWrites: () => {
      const { mutate } = useUpdateTaskStatus();
      const write = (status: Task['status']) => () =>
        mutate({ taskId: 't1', projectId: 'p1', status });
      return [write('IN_PROGRESS'), write('COMPLETE')];
    },
  },
  {
    name: 'useAttachLabel',
    key: TASKS,
    seed: task({ labels: [] }),
    newer: task({ labels: [] }),
    useWrites: () => {
      const { mutate } = useAttachLabel('p1');
      const write = () => mutate({ taskId: 't1', label: pill });
      return [write, write];
    },
  },
  {
    name: 'useDetachLabel',
    key: TASKS,
    seed: task({ labels: [pill] }),
    newer: task({ labels: [pill] }),
    useWrites: () => {
      const { mutate } = useDetachLabel('p1');
      const write = () => mutate({ taskId: 't1', labelId: 'l1' });
      return [write, write];
    },
  },
  {
    name: 'useMyWorkStatusUpdate',
    key: ['me', 'work'],
    seed: myWork('NOT_STARTED'),
    newer: myWork('REVIEW'),
    useWrites: () => {
      const { mutate } = useMyWorkStatusUpdate();
      const write = (next: Task['status']) => () =>
        mutate({ taskId: 't1', next, previous: 'NOT_STARTED' });
      return [write('IN_PROGRESS'), write('COMPLETE')];
    },
  },
  {
    name: 'usePullItem',
    key: ['program-backlog', 'g1', 'items'],
    seed: item({ updatedAt: 'd0' }),
    newer: item({ updatedAt: 'd9' }),
    useWrites: () => {
      const { pull } = usePullItem('g1');
      const write = (to: string) => () =>
        pull({ item: { id: 'i1' } as BacklogItem, project: project(to) });
      return [write('a'), write('b')];
    },
  },
  {
    name: 'useReorderBacklog',
    key: ['product-backlog', 'p1'],
    seed: backlog('a', 'b', 'c'),
    newer: backlog('c', 'b', 'a'),
    useWrites: () => {
      const { mutate } = useReorderBacklog('p1');
      const write = (optimistic: ProductBacklog) => () => mutate({ stories: [], optimistic });
      return [write(backlog('b', 'a', 'c')), write(backlog('b', 'c', 'a'))];
    },
  },
  {
    name: 'useReparentStory',
    key: ['product-backlog', 'p1'],
    seed: backlog('a', 'b', 'c'),
    newer: backlog('c', 'b', 'a'),
    useWrites: () => {
      const { mutate } = useReparentStory('p1');
      const write = (optimistic: ProductBacklog) => () =>
        mutate({ taskId: 'a', parentEpicId: 'e1', optimistic });
      return [write(backlog('b', 'a', 'c')), write(backlog('b', 'c', 'a'))];
    },
  },
];

const requests: { resolve: () => void; reject: () => void }[] = [];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  requests.length = 0;
  send.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        requests.push({
          resolve: () => resolve({ data: { task: { id: 'x' } } }),
          reject: () =>
            reject(
              Object.assign(new Error('refused'), {
                isAxiosError: true,
                response: { status: 400, data: {} },
              }),
            ),
        });
      }),
  );
});
afterEach(() => vi.useRealTimers());

describe('a refusal after an accepted write and a newer server value', () => {
  it.each(CASES)('$name: shows the server value and refetches once', async (c) => {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    qc.setQueryData(c.key, c.seed);
    const { result } = renderHook(c.useWrites, { wrapper });

    act(() => result.current[0]());
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(qc.getQueryData(c.key)).not.toEqual(c.seed);
    await act(async () => {
      requests[0].resolve();
      // Past the wait an accepted drag holds the refetch for.
      await vi.advanceTimersByTimeAsync(3500);
    });

    qc.setQueryData(c.key, c.newer);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    act(() => result.current[1]());
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(qc.getQueryData(c.key)).not.toEqual(c.newer);
    await act(async () => {
      requests[1].reject();
      await vi.advanceTimersByTimeAsync(3500);
    });

    expect(qc.getQueryData(c.key)).toEqual(c.newer);
    const reads = invalidate.mock.calls.filter(
      ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(c.key),
    );
    expect(reads).toHaveLength(1);
  });
});

describe('a refusal when the entry was not loaded', () => {
  const reconciling = [
    'useAttachLabel',
    'useDetachLabel',
    'useMyWorkStatusUpdate',
    'useReorderBacklog',
    'useReparentStory',
  ];
  it.each(CASES.filter((c) => reconciling.includes(c.name)))('$name: refetches', async (c) => {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(c.useWrites, { wrapper });
    act(() => result.current[1]());
    await waitFor(() => expect(requests).toHaveLength(1));
    act(() => requests[0].reject());
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: c.key }));
  });
});
