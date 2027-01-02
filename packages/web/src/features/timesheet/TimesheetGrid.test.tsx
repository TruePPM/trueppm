import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TimesheetGrid } from './TimesheetGrid';
import { buildRows, dailyTotals, weekDays, weekTotalMinutes, type WeeklyEntry } from './weekModel';

vi.mock('@/hooks/useTimesheetAssignments', () => ({
  // One candidate not already a row, so the add-task picker has something to offer (it
  // renders nothing when every candidate is already a row — #4766).
  useTimesheetAssignments: vi.fn(() => ({
    data: {
      tasks: [
        {
          id: 'cand-1',
          short_id: 'ENG-9',
          name: 'Unlogged task',
          project_id: 'p1',
          project_name: 'Web',
        },
      ],
      partial: false,
    },
    isLoading: false,
  })),
}));

const MONDAY = '2026-06-15';

function entry(over: Partial<WeeklyEntry> = {}): WeeklyEntry {
  return {
    id: 'e1',
    task: 't1',
    task_short_id: 'ENG-1',
    task_name: 'Build the grid',
    project: 'p1',
    project_code: 'WEB',
    project_name: 'Web',
    minutes: 540,
    entry_date: MONDAY,
    note: '',
    source: 'manual',
    server_version: 1,
    created_at: '2026-06-15T09:00:00Z',
    ...over,
  };
}

function renderGrid(
  overrides: Partial<Parameters<typeof TimesheetGrid>[0]> = {},
  entries: WeeklyEntry[] = [entry()],
) {
  const rows = buildRows(entries);
  const days = weekDays(MONDAY, MONDAY);
  const props = {
    rows,
    days,
    dayTotals: dailyTotals(rows, days),
    weekTotal: weekTotalMinutes(rows),
    existingTaskIds: new Set(rows.map((r) => r.taskId)),
    submitted: false,
    cellErrors: {},
    onCellSave: vi.fn(),
    onOpenCell: vi.fn(),
    onAddTask: vi.fn(),
    onFillAcross: vi.fn(),
    ...overrides,
  };
  render(<TimesheetGrid {...props} />);
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('TimesheetGrid', () => {
  it('renders the grid, the task row, and the week total', () => {
    renderGrid();
    expect(screen.getByRole('grid', { name: /weekly timesheet/i })).toBeInTheDocument();
    expect(screen.getByText('Build the grid')).toBeInTheDocument();
    expect(screen.getByText('ENG-1')).toBeInTheDocument();
    expect(screen.getByLabelText(/week total 9:00/i)).toBeInTheDocument();
  });

  it('flags a daily total over 8 hours', () => {
    renderGrid();
    expect(screen.getByLabelText(/total 9:00, over 8 hours/i)).toBeInTheDocument();
  });

  it('commits a typed cell edit to onCellSave in minutes', () => {
    const { onCellSave } = renderGrid();
    const input = screen.getByDisplayValue('9:00');
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCellSave).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1' }), MONDAY, 480);
  });

  it('renders future-day cells inert so time cannot be logged ahead (#1926)', () => {
    // days = weekDays(MONDAY, MONDAY) → Mon is today, Tue..Sun are future.
    renderGrid();
    const futureCells = screen
      .getAllByRole('gridcell')
      .filter((c) => /future date, not loggable/.test(c.getAttribute('aria-label') ?? ''));
    // One inert future cell per row for each of Tue..Sun (6 days).
    expect(futureCells).toHaveLength(6);
    futureCells.forEach((c) => expect(c).toHaveAttribute('aria-readonly', 'true'));
  });

  it('surfaces a per-cell validation error passed for that (task, date) key (#1945)', () => {
    renderGrid({ cellErrors: { [`t1|${MONDAY}`]: 'Entry date cannot be in the future.' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Entry date cannot be in the future.');
  });

  it('renders the add-task row while the week is open', () => {
    renderGrid();
    expect(screen.getByRole('button', { name: /add project or task/i })).toBeInTheDocument();
  });

  it('hides the add-task row and makes cells read-only once submitted', () => {
    renderGrid({ submitted: true });
    expect(screen.queryByRole('button', { name: /add project or task/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('a submitted week points cells to Withdraw, never to My Work (#2174)', () => {
    renderGrid({ submitted: true });
    // The single-entry Monday cell (9:00) is locked by the submission, so its guidance
    // must name the real remedy.
    const submittedCell = screen
      .getAllByRole('gridcell')
      .find((c) =>
        /9:00 — week submitted, withdraw to edit/.test(c.getAttribute('aria-label') ?? ''),
      );
    expect(submittedCell).toBeDefined();
    expect(submittedCell).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/Withdraw, in the banner above/),
    );
    expect(screen.queryByRole('button', { name: /open the list/ })).not.toBeInTheDocument();
  });

  it('a cell with two entries opens its list, in a submitted week too (ADR-1810)', () => {
    const props = renderGrid({ submitted: true }, [
      entry({ id: 'e1', minutes: 300 }),
      entry({ id: 'e2', minutes: 240 }),
    ]);
    const cell = screen.getByRole('button', {
      name: /9:00, 2 entries, week submitted — open the list/,
    });
    // The small number after the time is what says "several entries".
    expect(cell).toHaveTextContent('9:00· 2');
    fireEvent.click(cell);
    expect(props.onOpenCell).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 't1' }),
      MONDAY,
    );
  });

  it('keeps a Jira issue with no task as its own row that nothing is typed into', () => {
    renderGrid({ days: weekDays(MONDAY, '2026-06-17') }, [
      entry({
        id: 'j1',
        task: null,
        task_short_id: null,
        task_name: null,
        project: null,
        project_code: null,
        project_name: null,
        minutes: 90,
        source: 'jira',
        read_only: true,
        external: { key: 'MT-118', title: 'Anchor spec', title_withheld: false, url: '' },
      }),
    ]);
    const row = screen.getByRole('row', { name: /Anchor spec/ });
    expect(within(within(row).getByRole('rowheader')).getByText('in Jira')).toBeInTheDocument();
    expect(within(row).queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Fill across/ })).not.toBeInTheDocument();
    expect(
      within(row).getByRole('button', {
        name: /MT-118 Anchor spec, Mon 15, 1:30, in Jira, 1 entry/,
      }),
    ).toBeInTheDocument();
  });

  it('offers Fill across on an open week with empty past weekdays (#1950)', () => {
    const props = renderGrid({ days: weekDays(MONDAY, '2026-06-17') });
    const btn = screen.getByRole('button', { name: /Fill across the week for ENG-1/ });
    fireEvent.click(btn);
    expect(props.onFillAcross).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1' }));
  });

  it('hides Fill across on a submitted week (#1950)', () => {
    renderGrid({ days: weekDays(MONDAY, '2026-06-17'), submitted: true });
    expect(screen.queryByRole('button', { name: /Fill across/ })).not.toBeInTheDocument();
  });

  it('groups Non-project rows under their own heading, with the cost note', () => {
    renderGrid({}, [
      entry(),
      entry({ id: 'p', task: 'tp', task_name: 'Holiday', category: 'pto' }),
    ]);
    expect(screen.getByRole('rowheader', { name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Non-project' })).toBeInTheDocument();
    expect(screen.getByText(/PTO excluded from cost/)).toBeInTheDocument();
    expect(within(screen.getByRole('grid')).getByText('Paid time off')).toBeInTheDocument();
  });

  it('labels a task-less non-project row by category with "No task" (#5243)', () => {
    renderGrid({}, [
      entry({
        id: 'p',
        task: null,
        task_short_id: null,
        task_name: null,
        project: null,
        project_code: null,
        project_name: null,
        category: 'pto',
      }),
    ]);
    const grid = within(screen.getByRole('grid'));
    expect(grid.getByText('Paid time off')).toBeInTheDocument();
    expect(grid.getByText('No task')).toBeInTheDocument();
  });

  it('offers the add non-project time control while the week is open', () => {
    renderGrid();
    expect(screen.getByLabelText('Add non-project time')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add row' })).toBeInTheDocument();
  });

  it('renders no group headings for a project-only week', () => {
    renderGrid();
    expect(screen.queryByRole('rowheader', { name: 'Non-project' })).not.toBeInTheDocument();
  });

  it('marks a day over 10 hours with a diamond and an outline, and leaves 9h unmarked', () => {
    renderGrid({}, [entry({ minutes: 660 })]);
    const total = screen.getByLabelText(/Mon total 11:00, over 8 hours, over 10 hours: check/);
    expect(total).toHaveAttribute('data-flagged', 'true');
    expect(total).toHaveTextContent('◆');
  });
});
