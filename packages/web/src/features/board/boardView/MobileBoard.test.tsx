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
