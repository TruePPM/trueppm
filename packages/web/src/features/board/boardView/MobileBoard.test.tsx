import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MinePlaces } from './emptyReason';
import { MobileBoard } from './MobileBoard';

function renderEmpty(readOnly: boolean, canCompose: boolean) {
  const props = {
    columns: [{ status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null }],
    tasksByStatus: { NOT_STARTED: [] },
    boardReason: { kind: 'none' },
    columnReasons: { NOT_STARTED: { kind: 'none' } },
    iteration: null,
    focusedCardId: null,
    facetMatchIds: null,
    wipTrendSeriesByStatus: {},
    onCardFocus: vi.fn(),
    readOnly,
    canCompose,
  } as unknown as ComponentProps<typeof MobileBoard>;
  render(<MobileBoard {...props} />);
  return screen.getByRole('status').textContent;
}

describe('MobileBoard empty-column copy (#2209)', () => {
  it('names Add task only when it is offered', () => {
    expect(renderEmpty(false, true)).toBe(
      'Nothing here yet — tap Add task, or move a card here from its ··· menu.',
    );
  });

  it('keeps the move path but drops Add task when composing is withheld', () => {
    expect(renderEmpty(false, false)).toBe(
      'Nothing here yet — move a card here from its ··· menu.',
    );
  });

  it('offers no action on a read-only board', () => {
    expect(renderEmpty(true, false)).toBe('Nothing here yet.');
  });
});

const FILTERS = { kind: 'filters' };
const NONE = { kind: 'none' };
const mine = (places: Partial<MinePlaces> = {}) => ({
  kind: 'mine',
  scopeEmpty: false,
  places: {
    here: 0,
    otherIteration: 0,
    noIteration: 0,
    parkedHere: 0,
    parkedElsewhere: 0,
    parkedInBacklogOnly: true,
    ...places,
  },
});

/** A phone board whose two columns, To Do and Doing, are both empty. */
function renderColumns(over: Record<string, unknown>) {
  const handlers = { onClearFilters: vi.fn(), onShowAllTasks: vi.fn(), onShowAllMine: vi.fn() };
  const props = {
    columns: [
      { status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null },
      { status: 'IN_PROGRESS', label: 'Doing', wipLimit: null, color: null },
    ],
    tasksByStatus: { NOT_STARTED: [], IN_PROGRESS: [] },
    boardReason: NONE,
    columnReasons: { NOT_STARTED: NONE, IN_PROGRESS: NONE },
    iteration: { name: 'Sprint 3', label: 'sprint', labelPlural: 'sprints' },
    focusedCardId: null,
    facetMatchIds: null,
    wipTrendSeriesByStatus: {},
    onCardFocus: vi.fn(),
    readOnly: true,
    canCompose: false,
    ...handlers,
    ...over,
  } as unknown as ComponentProps<typeof MobileBoard>;
  render(<MobileBoard {...props} />);
  return handlers;
}

describe('MobileBoard filtered columns', () => {
  it('gives a filtered column its own copy, and leaves a truly empty one alone', () => {
    const { onClearFilters } = renderColumns({
      boardReason: FILTERS,
      columnReasons: { NOT_STARTED: FILTERS, IN_PROGRESS: NONE },
    });
    // The emptied column, plus the notice.
    expect(screen.getAllByText('No tasks match these filters.')).toHaveLength(2);
    // Only the column that never had a card keeps its status region.
    expect(screen.getByRole('status')).toHaveTextContent('Nothing here yet.');
    screen.getByRole('button', { name: 'Clear filters' }).click();
    expect(onClearFilters).toHaveBeenCalledOnce();
  });

  it('shows no notice when no column is empty because of a filter', () => {
    renderColumns({});
    expect(screen.queryByTestId('mobile-filter-notice')).toBeNull();
    expect(screen.queryByText(/No tasks match/)).toBeNull();
  });
});

describe('MobileBoard with "My tasks" on', () => {
  it('leaves the clear to the banner when the user has no task to point at', () => {
    renderColumns({
      boardReason: mine(),
      columnReasons: { NOT_STARTED: mine(), IN_PROGRESS: mine() },
    });
    expect(screen.getAllByText('No tasks in this column are assigned to you.')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Clear filters|Show all/ })).toBeNull();
    expect(screen.queryByTestId('mobile-filter-notice')).toBeNull();
  });

  it('says once, above the columns, where the tasks are, and offers them once', () => {
    const { onShowAllMine } = renderColumns({
      boardReason: mine({ otherIteration: 2, parkedElsewhere: 1 }),
      columnReasons: { NOT_STARTED: mine({ otherIteration: 2 }), IN_PROGRESS: mine() },
    });
    expect(screen.getByTestId('mobile-filter-notice')).toHaveTextContent(
      'Nothing assigned to you is in Sprint 3. You have 2 tasks in other sprints and 1 in the backlog.',
    );
    expect(
      screen.getByText(
        'Nothing assigned to you in Sprint 3 is in this column. 2 of your tasks here are outside it.',
      ),
    ).toBeInTheDocument();
    screen.getByRole('button', { name: 'Show all my tasks' }).click();
    expect(onShowAllMine).toHaveBeenCalledOnce();
  });

  it('offers no way out in the notice when every task is in the backlog', () => {
    renderColumns({ boardReason: mine({ parkedHere: 1 }) });
    expect(screen.getByTestId('mobile-filter-notice')).toHaveTextContent(
      'Your task in Sprint 3 is in the backlog.',
    );
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });

  it('puts the way out in the column while another column still has a card', () => {
    const { onShowAllMine } = renderColumns({
      columns: [{ status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null }],
      boardReason: NONE,
      columnReasons: { NOT_STARTED: mine({ noIteration: 1 }) },
    });
    expect(
      screen.getByText(
        'Nothing assigned to you in Sprint 3 is in this column. 1 of your tasks here is outside it.',
      ),
    ).toBeInTheDocument();
    screen.getByRole('button', { name: 'Show all my tasks' }).click();
    expect(onShowAllMine).toHaveBeenCalledOnce();
  });
});

describe('MobileBoard columns under an iteration scope', () => {
  it('blames the iteration only for the column it emptied, and offers the way out there', () => {
    const { onShowAllTasks } = renderColumns({
      columnReasons: { NOT_STARTED: { kind: 'iteration', outside: 2 }, IN_PROGRESS: NONE },
    });
    expect(
      screen.getByText('Nothing in Sprint 3 is in this column. 2 tasks here are outside it.'),
    ).toBeInTheDocument();
    // The other column is empty with or without the iteration: it keeps the plain copy.
    expect(screen.getAllByText(/^Nothing here yet/)).toHaveLength(1);
    screen.getByRole('button', { name: 'Show all tasks' }).click();
    expect(onShowAllTasks).toHaveBeenCalledOnce();
  });

  it('uses the singular and falls back to the project label when the iteration has no name', () => {
    renderColumns({
      iteration: { label: 'iteration', labelPlural: 'iterations' },
      columnReasons: { NOT_STARTED: { kind: 'iteration', outside: 1 } },
    });
    expect(
      screen.getByText('Nothing in this iteration is in this column. 1 task here is outside it.'),
    ).toBeInTheDocument();
  });
});
