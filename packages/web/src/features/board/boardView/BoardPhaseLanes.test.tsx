import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { BoardPhaseLanes, laneFilterActive } from './BoardPhaseLanes';

function renderEmpty(props: Partial<Parameters<typeof BoardPhaseLanes>[0]> = {}) {
  return render(
    <MemoryRouter>
      <BoardPhaseLanes
        lanes={[]}
        renderLane={() => null}
        mineActive={false}
        onShowAllTasks={vi.fn()}
        filtered={false}
        onClearFilters={vi.fn()}
        canCreate
        onAddTask={vi.fn()}
        onOpenSchedule={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );
}

const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent);

describe('BoardPhaseLanes empty states (#1413 E2)', () => {
  it('first run: board copy, add first, schedule second', () => {
    renderEmpty();
    expect(screen.getByText('No tasks yet on this board')).toBeInTheDocument();
    expect(buttons()).toEqual(['+ Add task', 'Open the schedule']);
  });

  it('a read-only viewer gets the statement with no action row', () => {
    renderEmpty({ canCreate: false });
    expect(screen.getByText('No tasks yet on this board')).toBeInTheDocument();
    expect(buttons()).toEqual([]);
  });

  it('a viewer can still clear filters, which is not a write', () => {
    renderEmpty({ canCreate: false, filtered: true });
    expect(screen.getByText('No tasks match these filters')).toBeInTheDocument();
    expect(buttons()).toEqual(['Clear filters']);
  });

  it('the filtered state wins over "My tasks", whose button would not restore the lanes', () => {
    renderEmpty({ mineActive: true, filtered: true });
    expect(buttons()).toEqual(['Clear filters']);
  });
});

describe('laneFilterActive', () => {
  const off = { cpOnly: false, dueSoonDays: null, debtOnly: false, riskLinkedOnly: false };
  it.each([
    ['nothing', {}, false],
    ['critical path', { cpOnly: true }, true],
    ['due today', { dueSoonDays: 0 }, true],
    ['tech debt', { debtOnly: true }, true],
    ['risk-linked', { riskLinkedOnly: true }, true],
  ])('%s', (_name, patch, expected) => {
    expect(laneFilterActive({ ...off, ...patch })).toBe(expected);
  });
});
