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

  it('backlog only: names the backlog, and keeps the ways to add work', () => {
    renderEmpty({ backlogOnly: true });
    expect(screen.getByText('Every card on this board is in the backlog')).toBeInTheDocument();
    expect(buttons()).toEqual(['+ Add task', 'Open the schedule']);
  });

  it('backlog only: a viewer gets the statement with no action row', () => {
    renderEmpty({ backlogOnly: true, canCreate: false });
    expect(screen.getByText('Every card on this board is in the backlog')).toBeInTheDocument();
    expect(buttons()).toEqual([]);
  });

  it.each([
    [{ name: 'Sprint 4', label: 'sprint' }, 'Every card in Sprint 4 is in the backlog'],
    [{ label: 'iteration' }, 'Every card in this iteration is in the backlog'],
  ])('backlog only, scoped to %o', (scope, title) => {
    renderEmpty({ backlogOnly: true, sprintScope: { ...scope, onShowAll: vi.fn() } });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(buttons()).toEqual(['Show all tasks']);
  });

  it('a filter wins over backlog only, and backlog only wins over "My tasks"', () => {
    const { unmount } = renderEmpty({ backlogOnly: true, filtered: true });
    expect(buttons()).toEqual(['Clear filters']);
    unmount();
    renderEmpty({ backlogOnly: true, mineActive: true });
    expect(screen.getByText('Every card on this board is in the backlog')).toBeInTheDocument();
  });
});

describe('BoardPhaseLanes "My tasks" empty state names where the tasks are', () => {
  const scope = (onShowAll = vi.fn()) => ({
    name: 'Sprint 3',
    label: 'sprint',
    labelPlural: 'sprints',
    onShowAll,
  });
  const text = () => screen.getByRole('status').querySelector('p')?.textContent;

  it('keeps the plain statement when the user has no tasks anywhere in the project', () => {
    renderEmpty({ mineActive: true, mineElsewhere: { backlog: 0, otherIteration: 0 } });
    expect(text()).toBe('No tasks assigned to you in this project yet.');
  });

  it('points at the backlog instead of denying the tasks exist', () => {
    renderEmpty({ mineActive: true, mineElsewhere: { backlog: 2, otherIteration: 0 } });
    expect(text()).toBe('Nothing assigned to you is on this board. You have 2 tasks in the backlog.');
  });

  it('names the other iterations from the project label, never a hard-coded one', () => {
    renderEmpty({
      mineActive: true,
      sprintScope: { name: 'Iteration 4', label: 'iteration', labelPlural: 'iterations', onShowAll: vi.fn() },
      mineElsewhere: { backlog: 0, otherIteration: 1 },
    });
    expect(text()).toBe(
      'Nothing assigned to you is in Iteration 4. You have 1 task in other iterations.',
    );
  });

  it('names both places, and offers the iteration switch beside My tasks', () => {
    const onShowAll = vi.fn();
    renderEmpty({
      mineActive: true,
      sprintScope: scope(onShowAll),
      mineElsewhere: { backlog: 1, otherIteration: 3 },
    });
    expect(text()).toBe(
      'Nothing assigned to you is in Sprint 3. You have 3 tasks in other sprints and 1 in the backlog.',
    );
    expect(buttons()).toEqual(['Show all sprints', 'Show all tasks']);
    screen.getByRole('button', { name: 'Show all sprints' }).click();
    expect(onShowAll).toHaveBeenCalledOnce();
  });

  it('ignores another-iteration tasks when the board is not scoped to an iteration', () => {
    renderEmpty({ mineActive: true, mineElsewhere: { backlog: 0, otherIteration: 5 } });
    expect(text()).toBe('No tasks assigned to you in this project yet.');
    expect(buttons()).toEqual(['Show all tasks']);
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
