import { fireEvent, render as rtlRender, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeopleLoadWeek } from '@/api/types';
import { PersonWeekDrawer } from './PersonWeekDrawer';

const read = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
  args: [] as unknown[],
}));
vi.mock('@/hooks/usePeopleLoad', () => ({
  usePeopleLoadWeek: (...args: unknown[]) => {
    read.args = args;
    return read.current;
  },
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { role_context: 'unified' } }),
}));

function week(over: Partial<PeopleLoadWeek> = {}): PeopleLoadWeek {
  return {
    as_of: '2026-03-02T09:00:00Z',
    window: { start: '2026-03-02', end: '2026-03-08' },
    resource_id: 'r1',
    name: 'Alice Lee',
    initials: 'AL',
    cell: {
      week_start: '2026-03-02',
      load_pct: 110,
      overallocated: true,
      includes_estimate: true,
      reason: null,
    },
    booked_days: 5.5,
    capacity_days: 5,
    task_count: 2,
    projects: [
      {
        id: 'p1',
        name: 'Apollo',
        code: 'APO',
        booked_days: 5,
        task_count: 1,
        tasks: [
          {
            id: 't1',
            name: 'Bare task',
            status: 'IN_PROGRESS',
            start: '2026-02-23',
            finish: '2026-03-06',
            units: 1,
            working_days: 5,
            booked_days: 5,
            is_estimate: true,
          },
        ],
      },
      {
        id: 'p2',
        name: 'Borealis',
        code: '',
        booked_days: 0.5,
        task_count: 1,
        tasks: [
          {
            id: 't2',
            name: 'Tracked task',
            status: 'COMPLETE',
            start: '2026-03-02',
            finish: '2026-03-02',
            units: 0.5,
            working_days: 1,
            booked_days: 0.5,
            is_estimate: false,
          },
        ],
      },
    ],
    scope: {
      project_count: 2,
      withheld_project_count: 0,
      capacity_withheld_project_count: 0,
      program_id: null,
    },
    definitions: { load_pct: 'x' },
    ...over,
  };
}

const ok = (data: PeopleLoadWeek) => ({ data, isError: false, status: 'success' });
const onClose = vi.fn();
const drawer = (withheld: string | null = null) => (
  <PersonWeekDrawer
    resourceId="r1"
    name="Alice Lee"
    initials="AL"
    weekStart="2026-03-02"
    programId="prog-1"
    withheld={withheld}
    onClose={onClose}
  />
);
const render = (ui = drawer()) => rtlRender(ui, { wrapper: MemoryRouter });

describe('PersonWeekDrawer — bookings', () => {
  const booking = { share_pct: 60, start: '2026-02-23', end: '2026-03-27', added_days: 3 };
  const withBooking = (added_days: number, tasks: PeopleLoadWeek['projects'][0]['tasks']) => {
    const base = week();
    return week({
      cell: { ...base.cell, load_pct: 60, overallocated: false, busiest_day_over: true },
      projects: [
        {
          ...base.projects[0],
          booking: { ...booking, added_days },
          task_count: tasks.length,
          tasks,
        },
      ],
    });
  };

  it.each([
    [3, 0, '3 days, with no task behind it yet'],
    [1, 1, '1 day more than the tasks below'],
    [0, 1, 'The tasks below use it up, so it adds nothing'],
  ])('lists a booking that adds %s days beside %s tasks', (added, taskCount, text) => {
    read.current = ok(withBooking(added, week().projects[0].tasks.slice(0, taskCount)));
    render();
    const [row] = within(screen.getByRole('region', { name: 'Apollo' })).getAllByRole('listitem');
    expect(row).toHaveTextContent('Booked at 60%');
    expect(row).toHaveTextContent(text);
    expect(row).toHaveTextContent('Feb 23 → Mar 27');
  });

  it('explains a week whose busiest day is over, and is silent on one that is over anyway', () => {
    read.current = ok(withBooking(3, []));
    const { unmount } = render();
    expect(screen.getByText(/Over capacity on its busiest day/)).toBeInTheDocument();
    unmount();

    const base = week();
    read.current = ok(week({ cell: { ...base.cell, busiest_day_over: true } }));
    render();
    expect(screen.queryByText(/Over capacity on its busiest day/)).not.toBeInTheDocument();
  });
});

describe('PersonWeekDrawer', () => {
  beforeEach(() => {
    onClose.mockReset();
    read.current = ok(week());
  });

  it('lists the projects and tasks behind the week, each task linked, with the server figures', () => {
    render();
    expect(read.args).toEqual(['r1', '2026-03-02', 'prog-1']);
    const dialog = screen.getByRole('dialog', { name: /Alice Lee.*Week of Mar 2/ });
    expect(within(dialog).getByTestId('overalloc-chip')).toHaveTextContent('▲110%');
    expect(dialog).toHaveTextContent('5.5 days of load, 5 days available');

    const apollo = screen.getByRole('region', { name: 'Apollo' });
    expect(apollo).toHaveTextContent('5 days');
    expect(within(apollo).getByRole('link', { name: 'Bare task' })).toHaveAttribute(
      'href',
      '/projects/APO/schedule?task=t1',
    );
    expect(apollo).toHaveTextContent(/≈ 5 days: counted as full time/);
    expect(apollo).toHaveTextContent('In progress · Feb 23 → Mar 6');

    const borealis = screen.getByRole('region', { name: 'Borealis' });
    // No key: the project is addressed by its id.
    expect(within(borealis).getByRole('link', { name: 'Tracked task' })).toHaveAttribute(
      'href',
      '/projects/p2/schedule?task=t2',
    );
    expect(borealis).toHaveTextContent('0.5 days: 0.5 units on 1 working day');
    expect(borealis).not.toHaveTextContent('≈');
    expect(dialog).not.toHaveTextContent('Showing the');
  });

  it('heads the drawer with a tile for an AI agent, and initials for a person (#5621)', () => {
    const { rerender } = render();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('AL')).toBeInTheDocument();
    expect(dialog.querySelector('[data-kind]')).toBeNull();

    rerender(
      <PersonWeekDrawer
        resourceId="r1"
        name="Alice Lee"
        initials="AL"
        resourceKind="ai_agent"
        weekStart="2026-03-02"
        programId="prog-1"
        withheld={null}
        onClose={onClose}
      />,
    );
    expect(within(dialog).getByRole('img', { name: 'AI agent' })).toBeInTheDocument();
    expect(within(dialog).queryByText('AL')).toBeNull();
  });

  it('shows no over-allocation mark under capacity', () => {
    const cell = { ...week().cell, load_pct: 45, overallocated: false };
    read.current = ok(week({ cell }));
    render();
    expect(screen.queryByTestId('overalloc-chip')).not.toBeInTheDocument();
    expect(screen.getByText('45%')).toBeInTheDocument();
  });

  it('says there is no capacity, and still lists what is booked', () => {
    const cell = { ...week().cell, load_pct: null, reason: 'no_capacity' as const };
    read.current = ok(week({ cell, capacity_days: 0 }));
    render();
    expect(screen.getByTestId('overalloc-chip')).toHaveTextContent('▲No capacity');
    expect(screen.getByText('5.5 days of load, 0 days available')).toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('says so when nothing is booked, and repeats the withheld sentence', () => {
    read.current = ok(week({ projects: [], task_count: 0, booked_days: 0 }));
    render(drawer('2 projects withheld.'));
    expect(screen.getByText(/^No bookings or tasks this week/)).toBeInTheDocument();
    expect(screen.getByText('2 projects withheld.')).toBeInTheDocument();
  });

  it('says how many tasks a capped list leaves out', () => {
    read.current = ok(week({ task_count: 230 }));
    render();
    expect(screen.getByText(/Showing the 2 largest of 230 tasks/)).toBeInTheDocument();
  });

  it('shows a skeleton while loading, then a retryable error that keeps focus in the drawer', () => {
    read.current = { data: undefined, isError: false, status: 'pending' };
    const view = render();
    expect(screen.getByRole('status', { name: /Loading this week/ })).toBeInTheDocument();

    const refetch = vi.fn();
    read.current = {
      data: undefined,
      isError: true,
      error: new Error('x'),
      status: 'error',
      refetch,
    };
    view.rerender(drawer());
    expect(screen.getByText("Couldn't load this week's tasks.")).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: /retry/i });
    retry.focus();
    fireEvent.click(retry);
    expect(refetch).toHaveBeenCalledOnce();

    read.current = { data: undefined, isError: false, status: 'pending' };
    view.rerender(drawer());
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('closes on Escape, the scrim and the button, and returns focus to what opened it', () => {
    function Host() {
      const [open, setOpen] = useState(false);
      onClose.mockImplementation(() => setOpen(false));
      return (
        <>
          <button onClick={() => setOpen(true)}>cell</button>
          {open && drawer()}
        </>
      );
    }
    render(<Host />);
    const cell = screen.getByRole('button', { name: 'cell' });
    for (const close of [
      () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
      () => fireEvent.pointerDown(screen.getByTestId('person-week-scrim')),
      () => fireEvent.click(screen.getByRole('button', { name: 'Close' })),
    ]) {
      cell.focus();
      fireEvent.click(cell);
      expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
      close();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(cell).toHaveFocus();
    }
  });
});
