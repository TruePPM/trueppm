import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { MobileBoard } from './MobileBoard';

function renderEmpty(readOnly: boolean, canCompose: boolean) {
  const props = {
    columns: [{ status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null }],
    tasksByStatus: { NOT_STARTED: [] },
    totalByStatus: { NOT_STARTED: 0 },
    lensActive: false,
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

describe('MobileBoard filtered columns', () => {
  function renderFiltered(over: Record<string, unknown>) {
    const onClearFilters = vi.fn();
    const props = {
      columns: [
        { status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null },
        { status: 'IN_PROGRESS', label: 'Doing', wipLimit: null, color: null },
        { status: 'REVIEW', label: 'Review', wipLimit: null, color: null },
      ],
      tasksByStatus: { NOT_STARTED: [], IN_PROGRESS: [], REVIEW: [] },
      totalByStatus: { NOT_STARTED: 2, IN_PROGRESS: 1, REVIEW: 0 },
      lensActive: true,
      onClearFilters,
      focusedCardId: null,
      facetMatchIds: null,
      wipTrendSeriesByStatus: {},
      onCardFocus: vi.fn(),
      readOnly: true,
      canCompose: false,
      ...over,
    } as unknown as ComponentProps<typeof MobileBoard>;
    render(<MobileBoard {...props} />);
    return { onClearFilters };
  }

  it('gives a filtered column its own copy, and leaves a truly empty one alone', () => {
    const { onClearFilters } = renderFiltered({});
    // The two emptied columns, plus the notice.
    expect(screen.getAllByText('No tasks match these filters.')).toHaveLength(3);
    // Only the column that never had a card keeps its status region.
    expect(screen.getByRole('status')).toHaveTextContent('Nothing here yet.');
    screen.getByRole('button', { name: 'Clear filters' }).click();
    expect(onClearFilters).toHaveBeenCalledOnce();
  });

  it('shows no notice when the filter on hides nothing', () => {
    renderFiltered({ totalByStatus: { NOT_STARTED: 0, IN_PROGRESS: 0, REVIEW: 0 } });
    expect(screen.queryByTestId('mobile-filter-notice')).toBeNull();
    expect(screen.queryByText(/No tasks match/)).toBeNull();
  });

  it('blames My tasks, and leaves its clear to the banner, when no other lens is on', () => {
    renderFiltered({ lensActive: false });
    expect(screen.getAllByText('No tasks in this column are assigned to you.')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });
});

describe('MobileBoard columns under an iteration scope', () => {
  function renderScoped(over: Record<string, unknown>) {
    const onShowAll = vi.fn();
    const props = {
      columns: [
        { status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null },
        { status: 'IN_PROGRESS', label: 'Doing', wipLimit: null, color: null },
      ],
      tasksByStatus: { NOT_STARTED: [], IN_PROGRESS: [] },
      totalByStatus: { NOT_STARTED: 0, IN_PROGRESS: 0 },
      lensActive: false,
      onClearFilters: vi.fn(),
      sprintScope: { name: 'Sprint 3', label: 'sprint', onShowAll },
      sprintHiddenByStatus: { NOT_STARTED: 2 },
      focusedCardId: null,
      facetMatchIds: null,
      wipTrendSeriesByStatus: {},
      onCardFocus: vi.fn(),
      readOnly: false,
      canCompose: true,
      ...over,
    } as unknown as ComponentProps<typeof MobileBoard>;
    render(<MobileBoard {...props} />);
    return { onShowAll };
  }

  it('blames the iteration only for the column it emptied, and offers the way out there', () => {
    const { onShowAll } = renderScoped({});
    expect(
      screen.getByText('Nothing in Sprint 3 is in this column. 2 tasks here are outside it.'),
    ).toBeInTheDocument();
    // The other column is empty with or without the iteration: it keeps the plain copy.
    expect(screen.getAllByText(/^Nothing here yet/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Show all tasks' })).toHaveLength(1);
    screen.getByRole('button', { name: 'Show all tasks' }).click();
    expect(onShowAll).toHaveBeenCalledOnce();
  });

  it('uses the singular and falls back to the project label when the iteration has no name', () => {
    renderScoped({
      sprintScope: { label: 'iteration', onShowAll: vi.fn() },
      sprintHiddenByStatus: { NOT_STARTED: 1 },
    });
    expect(
      screen.getByText('Nothing in this iteration is in this column. 1 task here is outside it.'),
    ).toBeInTheDocument();
  });

  it('says nothing about the iteration when no card in the column is outside it', () => {
    renderScoped({ sprintHiddenByStatus: {} });
    expect(screen.queryByText(/outside it/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show all tasks' })).toBeNull();
    expect(screen.getAllByText(/^Nothing here yet/)).toHaveLength(2);
  });

  it('names a lens before the iteration when the lens hid the cards', () => {
    renderScoped({
      lensActive: true,
      totalByStatus: { NOT_STARTED: 1, IN_PROGRESS: 0 },
    });
    expect(screen.queryByText(/outside it/)).toBeNull();
    expect(screen.getAllByText('No tasks match these filters.').length).toBeGreaterThan(0);
  });
});
