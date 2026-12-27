import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import { TaskViewLinks } from './TaskViewLinks';

const visible = vi.fn();
vi.mock('@/features/shell/useVisibleProjectViews', () => ({
  useVisibleProjectViews: () => visible() as unknown,
}));

const task = { id: 't1', isSummary: false, status: 'IN_PROGRESS', sprintId: 's1' } as Task;

function Probe() {
  const { pathname, search, hash } = useLocation();
  return <p data-testid="at">{pathname + search + hash}</p>;
}

function renderAt(view: string, over: Partial<Task> = {}) {
  render(
    <MemoryRouter initialEntries={[`/projects/p1/${view}`]}>
      <TaskViewLinks task={{ ...task, ...over }} projectId="p1" />
      <Probe />
    </MemoryRouter>,
  );
}
const link = (name: string) => screen.queryByRole('link', { name });

beforeEach(() => {
  visible.mockReturnValue({ visibleViews: new Set(['schedule', 'board']), isPending: false });
});

describe('TaskViewLinks', () => {
  it('offers both views from a third view and navigates to the task', async () => {
    renderAt('grid');
    expect(link('Show in Schedule')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Show on Board' }));
    await waitFor(() =>
      expect(screen.getByTestId('at')).toHaveTextContent('/projects/p1/board?task=t1&sprint=s1'),
    );
  });

  it('omits the current view', () => {
    renderAt('schedule');
    expect(link('Show in Schedule')).toBeNull();
    expect(link('Show on Board')).toBeInTheDocument();
  });

  it('omits a view hidden for the user', () => {
    visible.mockReturnValue({ visibleViews: new Set(['board']), isPending: false });
    renderAt('grid');
    expect(link('Show in Schedule')).toBeNull();
  });

  it.each([{ isSummary: true }, { status: 'BACKLOG' as const }, { status: 'ON_HOLD' as const }, { taskType: 'epic' as const }])(
    'offers no Board link for a task with no card: %o',
    (over) => {
      renderAt('grid', over);
      expect(link('Show on Board')).toBeNull();
      expect(link('Show in Schedule')).toBeInTheDocument();
    },
  );
});
