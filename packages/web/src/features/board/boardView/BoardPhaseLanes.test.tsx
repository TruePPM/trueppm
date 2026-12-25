import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { BoardPhaseLanes, laneFilterActive } from './BoardPhaseLanes';
import type { EmptyReason, MinePlaces } from './emptyReason';

function renderEmpty(props: Partial<Parameters<typeof BoardPhaseLanes>[0]> = {}) {
  return render(
    <MemoryRouter>
      <BoardPhaseLanes
        lanes={[]}
        renderLane={() => null}
        reason={{ kind: 'none' }}
        iteration={null}
        onShowAllTasks={vi.fn()}
        onShowAllMine={vi.fn()}
        onClearFilters={vi.fn()}
        canCreate
        onAddTask={vi.fn()}
        onOpenSchedule={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );
}

const SPRINT_4 = { name: 'Sprint 4', label: 'sprint', labelPlural: 'sprints' };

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
    renderEmpty({ canCreate: false, reason: { kind: 'filters' } });
    expect(screen.getByText('No tasks match these filters')).toBeInTheDocument();
    expect(buttons()).toEqual(['Clear filters']);
  });

  const inProject = { kind: 'notDrawn', scope: 'project', inBacklogOnly: true } as const;
  const inIteration = { kind: 'notDrawn', scope: 'iteration', inBacklogOnly: true } as const;

  it('backlog only: names the backlog, and keeps the ways to add work', () => {
    renderEmpty({ reason: inProject });
    expect(screen.getByText('Every card on this board is in the backlog')).toBeInTheDocument();
    expect(buttons()).toEqual(['+ Add task', 'Open the schedule']);
  });

  it('backlog only: a viewer gets the statement with no action row', () => {
    renderEmpty({ reason: inProject, canCreate: false });
    expect(screen.getByText('Every card on this board is in the backlog')).toBeInTheDocument();
    expect(buttons()).toEqual([]);
  });

  it('backlog only across the project offers no "Show all tasks", which would show nothing', () => {
    renderEmpty({ reason: inProject, iteration: SPRINT_4 });
    expect(buttons()).toEqual(['+ Add task', 'Open the schedule']);
  });

  it.each([
    [SPRINT_4, 'Every card in Sprint 4 is in the backlog'],
    [
      { label: 'iteration', labelPlural: 'iterations' },
      'Every card in this iteration is in the backlog',
    ],
  ])('backlog only, scoped to %o', (iteration, title) => {
    renderEmpty({ reason: inIteration, iteration });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(buttons()).toEqual(['Show all tasks']);
  });

  it.each([
    [inProject, 'This board has no cards to show'],
    [inIteration, 'Sprint 4 has no cards to show'],
  ])('does not say "backlog" when a card is on hold or in a hidden column', (reason, title) => {
    renderEmpty({ reason: { ...reason, inBacklogOnly: false }, iteration: SPRINT_4 });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(
      screen.getByText('Its cards are in the backlog, on hold or in a hidden column.'),
    ).toBeInTheDocument();
  });
});

describe('BoardPhaseLanes "My tasks" empty state names where the tasks are', () => {
  const mine = (places: Partial<MinePlaces>): EmptyReason => ({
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
  const text = () => screen.getByRole('status').querySelector('p')?.textContent;

  it('keeps the plain statement when the user has no tasks anywhere in the project', () => {
    renderEmpty({ reason: mine({}), iteration: SPRINT_4 });
    expect(text()).toBe('No tasks assigned to you in this project yet.');
    expect(buttons()).toEqual(['Show all tasks']);
  });

  it('names every place, and offers the user\'s own tasks beside everyone\'s', () => {
    const onShowAllMine = vi.fn();
    renderEmpty({
      reason: mine({ otherIteration: 3, parkedElsewhere: 1 }),
      iteration: SPRINT_4,
      onShowAllMine,
    });
    expect(text()).toBe(
      'Nothing assigned to you is in Sprint 4. You have 3 tasks in other sprints and 1 in the backlog.',
    );
    expect(buttons()).toEqual(['Show all my tasks', 'Show all tasks']);
    screen.getByRole('button', { name: 'Show all my tasks' }).click();
    expect(onShowAllMine).toHaveBeenCalledOnce();
  });

  it('offers no "Show all my tasks" when they are all in the backlog', () => {
    renderEmpty({ reason: mine({ parkedHere: 2 }), iteration: SPRINT_4 });
    expect(text()).toBe('Your 2 tasks in Sprint 4 are in the backlog.');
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
