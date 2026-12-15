import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { Task } from '@/types';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';

// The drawer itself is out of scope here: stub it to print the row it was handed.
vi.mock('@/features/schedule/TaskDetailDrawer', () => ({
  TaskDetailDrawer: ({ task }: { task: Task | null }) => (
    <div data-testid="drawer">{task?.assignees[0]?.name ?? 'Unassigned'}</div>
  ),
}));

const useScheduleTasksMock = vi.fn();
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: (...args: unknown[]) => useScheduleTasksMock(...args) as unknown,
}));

import { GlobalTaskDrawer, resolveLiveTask } from './GlobalTaskDrawer';

function makeTask(id: string, owner: string | null): Task {
  return {
    id,
    name: 'Demo script',
    assignees: owner ? [{ resourceId: `r-${owner}`, name: owner, units: 1 }] : [],
  } as unknown as Task;
}

describe('resolveLiveTask (#5354)', () => {
  it('returns the live row for the opened task', () => {
    const snapshot = makeTask('t1', 'Clara Mendes');
    const live = makeTask('t1', 'Alex Rivera');
    expect(resolveLiveTask(snapshot, [makeTask('t0', 'Other'), live])).toBe(live);
  });

  it('keeps the snapshot until the live list is loaded', () => {
    const snapshot = makeTask('t1', 'Clara Mendes');
    expect(resolveLiveTask(snapshot, undefined)).toBe(snapshot);
  });

  it('keeps the snapshot when the live list does not carry the task', () => {
    const snapshot = makeTask('t1', 'Clara Mendes');
    expect(resolveLiveTask(snapshot, [makeTask('t2', 'Alex Rivera')])).toBe(snapshot);
  });
});

describe('GlobalTaskDrawer (#5354)', () => {
  beforeEach(() => {
    useScheduleTasksMock.mockReset();
  });
  afterEach(() => {
    act(() => useTaskDrawerStore.getState().close());
  });

  it('renders the live row, so a reassignment reaches the drawer after it opened', () => {
    useScheduleTasksMock.mockReturnValue({ tasks: [makeTask('t1', 'Clara Mendes')] });
    act(() => useTaskDrawerStore.getState().openTask(makeTask('t1', 'Clara Mendes'), 'p1'));
    const { rerender } = render(<GlobalTaskDrawer />);
    expect(screen.getByTestId('drawer')).toHaveTextContent('Clara Mendes');

    // The Assignees section swapped Clara for Alex and the task list refetched;
    // the store still holds the row the opener handed it.
    useScheduleTasksMock.mockReturnValue({ tasks: [makeTask('t1', 'Alex Rivera')] });
    rerender(<GlobalTaskDrawer />);
    expect(screen.getByTestId('drawer')).toHaveTextContent('Alex Rivera');
    expect(useTaskDrawerStore.getState().task?.assignees[0]?.name).toBe('Clara Mendes');
  });

  it('reads the opened project, and keeps the read disabled while closed', () => {
    useScheduleTasksMock.mockReturnValue({ tasks: undefined });
    const { container } = render(<GlobalTaskDrawer />);
    expect(container).toBeEmptyDOMElement();
    expect(useScheduleTasksMock).toHaveBeenLastCalledWith(undefined, { enabled: false });

    act(() => useTaskDrawerStore.getState().openTask(makeTask('t1', 'Clara Mendes'), 'p1'));
    expect(useScheduleTasksMock).toHaveBeenLastCalledWith('p1', { enabled: true });
    expect(screen.getByTestId('drawer')).toHaveTextContent('Clara Mendes');
  });
});
