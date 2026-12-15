import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { MobileBoard } from './MobileBoard';

function renderEmpty(readOnly: boolean, canCompose: boolean) {
  const props = {
    columns: [{ status: 'NOT_STARTED', label: 'To Do', wipLimit: null, color: null }],
    tasksByStatus: { NOT_STARTED: [] },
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
