import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import {
  emptyReason,
  mineEmptyCopy,
  mineOutside,
  type EmptyReason,
  type IterationScope,
} from './emptyReason';

/** One kind of card: every axis that can decide whether a board draws it. */
interface Kind {
  status: 'IN_PROGRESS' | 'BACKLOG' | 'ON_HOLD';
  sprintId: 's1' | 's2' | null;
  mine: boolean;
  passes: boolean;
}

const STATUSES = ['IN_PROGRESS', 'BACKLOG', 'ON_HOLD'] as const;
const SPRINTS = ['s1', 's2', null] as const;
const BOTH = [true, false] as const;
const KINDS: Kind[] = STATUSES.flatMap((status) =>
  SPRINTS.flatMap((sprintId) =>
    BOTH.flatMap((mine) => BOTH.map((passes) => ({ status, sprintId, mine, passes }))),
  ),
);

const task = (kind: Partial<Kind> & { isSummary?: boolean }): Task =>
  ({
    status: 'IN_PROGRESS',
    sprintId: null,
    isSummary: false,
    // Read by `shown` below, never by `emptyReason`.
    name: kind.passes ? 'passes' : 'fails',
    ...kind,
    assignees: [{ resourceId: kind.mine ? 'me' : 'someone' }],
  }) as unknown as Task;
const SUMMARY = task({ isSummary: true });

interface View {
  iteration: string | null;
  filters: boolean;
  mine: boolean;
}

const isDrawn = (t: Task) => t.status === 'IN_PROGRESS';
/** What a board with these settings draws, written without reference to `emptyReason`. */
const shown = (tasks: Task[], view: View) =>
  tasks.filter(
    (t) =>
      !t.isSummary &&
      isDrawn(t) &&
      (!view.iteration || t.sprintId === view.iteration) &&
      (!view.filters || t.name === 'passes') &&
      (!view.mine || t.assignees[0].resourceId === 'me'),
  ).length;

const reasonOf = (tasks: Task[], view: View) =>
  emptyReason({
    tasks,
    isDrawn,
    selectedIterationId: view.iteration,
    filtersOn: view.filters,
    mineOn: view.mine,
    myResourceId: 'me',
  });

const VIEWS: View[] = [null, 's1'].flatMap((iteration) =>
  BOTH.flatMap((filters) => BOTH.map((mine) => ({ iteration, filters, mine }))),
);

/** Every project of up to three cards, one per kind, with and without a summary row. */
function* projects(): Generator<Task[]> {
  const cards = KINDS.map(task);
  yield [];
  yield [SUMMARY];
  for (let a = 0; a < cards.length; a += 1) {
    yield [cards[a]];
    yield [SUMMARY, cards[a]];
    for (let b = a; b < cards.length; b += 1) {
      yield [cards[a], cards[b]];
      for (let c = b; c < cards.length; c += 1) yield [cards[a], cards[b], cards[c]];
    }
  }
}

const SCOPE: IterationScope = { name: 'Sprint 1', label: 'sprint', labelPlural: 'sprints' };

/** The promises each reason makes, checked against `shown`. Returns the broken ones. */
function brokenPromises(tasks: Task[], view: View, reason: EmptyReason): string[] {
  const broken: string[] = [];
  const must = (ok: boolean, promise: string) => {
    if (!ok) broken.push(promise);
  };
  const cards = tasks.filter((t) => !t.isSummary);
  const inIteration = cards.filter((t) => !view.iteration || t.sprintId === view.iteration);
  const everything = shown(tasks, { iteration: null, filters: false, mine: false });
  const wholeIteration = shown(tasks, { ...view, filters: false, mine: false });

  must((reason.kind === 'none') === (cards.length === 0), '"no tasks" iff the project has none');
  switch (reason.kind) {
    case 'filters':
      must(view.filters, 'a filter is on');
      must(wholeIteration > 0, '"Clear filters" shows a card');
      break;
    case 'iteration':
      must(view.iteration !== null, 'an iteration is selected');
      must(inIteration.length === 0, 'the iteration has no cards at all');
      must(everything > 0 && everything === reason.outside, '"Show all tasks" shows the count');
      break;
    case 'notDrawn': {
      const scoped = reason.scope === 'iteration' ? inIteration : cards;
      must(scoped.length > 0 && scoped.every((t) => !isDrawn(t)), 'cards exist, none drawn');
      must(everything > 0 === (reason.scope === 'iteration'), 'clearing the iteration helps');
      must(
        reason.inBacklogOnly === scoped.every((t) => t.status === 'BACKLOG'),
        'the backlog is named only when it holds every card',
      );
      break;
    }
    case 'mine': {
      const { places } = reason;
      const mine = cards.filter((t) => t.assignees[0].resourceId === 'me');
      must(view.mine, 'My tasks is on');
      must(places.here === 0, 'nothing of mine is hidden by a filter alone');
      must((reason.scopeEmpty ? everything : wholeIteration) > 0, '"Show all tasks" shows a card');
      must(
        mineOutside(places) === shown(tasks, { iteration: null, filters: false, mine: true }),
        '"Show all my tasks" shows the count',
      );
      const copy = mineEmptyCopy(places, view.iteration ? SCOPE : null);
      must(/No tasks assigned/.test(copy) === (mine.length === 0), '"none assigned" iff true');
      // A lone "Your task in …" counts one without a digit.
      const counted = (copy.replace('Sprint 1', '').match(/\d+/g) ?? []).map(Number);
      const said = counted.reduce((a, b) => a + b, /^Your task /.test(copy) ? 1 : 0);
      must(said === mine.length, `the sentence counts every one of my tasks once: ${copy}`);
      break;
    }
  }
  return broken;
}

describe('emptyReason keeps its promises', () => {
  it('over every small project and every combination of iteration, filter and My tasks', () => {
    const failures: unknown[] = [];
    const seen = new Set<string>();
    let checked = 0;
    for (const tasks of projects()) {
      for (const view of VIEWS) {
        if (shown(tasks, view) > 0) continue; // not empty: there is no reason to give
        const reason = reasonOf(tasks, view);
        checked += 1;
        seen.add(reason.kind);
        const broken = brokenPromises(tasks, view, reason);
        if (broken.length > 0 && failures.length < 5)
          failures.push({ tasks, view, reason, broken });
      }
    }
    expect(failures).toEqual([]);
    expect([...seen].sort()).toEqual(['filters', 'iteration', 'mine', 'none', 'notDrawn']);
    expect(checked).toBeGreaterThan(20_000);
  });
});

describe('emptyReason by where the tasks are', () => {
  const card = (patch: Partial<Kind>) => task({ mine: true, passes: false, ...patch });
  const HERE = card({ sprintId: 's1' });
  const OTHER = card({ sprintId: 's2' });
  const NO_SPRINT = card({});
  const BACKLOG_HERE = card({ sprintId: 's1', status: 'BACKLOG' });
  const BACKLOG_OTHER = card({ sprintId: 's2', status: 'BACKLOG' });
  const BACKLOG_NONE = card({ status: 'BACKLOG' });

  // One entry per lens state: [no filter, My tasks, a filter, both]. `null`: not empty.
  type Row = [name: string, tasks: Task[], scoped: (string | null)[], project: (string | null)[]];
  const ROWS: Row[] = [
    ['no tasks at all', [], ['none', 'none', 'none', 'none'], ['none', 'none', 'none', 'none']],
    [
      'summaries only',
      [SUMMARY],
      ['none', 'none', 'none', 'none'],
      ['none', 'none', 'none', 'none'],
    ],
    [
      'the selected iteration',
      [HERE],
      [null, null, 'filters', 'filters'],
      [null, null, 'filters', 'filters'],
    ],
    [
      'another iteration',
      [OTHER],
      ['iteration', 'mine', 'iteration', 'mine'],
      [null, null, 'filters', 'filters'],
    ],
    [
      'no iteration',
      [NO_SPRINT],
      ['iteration', 'mine', 'iteration', 'mine'],
      [null, null, 'filters', 'filters'],
    ],
    ...[
      ['the backlog, in the selected iteration', BACKLOG_HERE] as const,
      ['the backlog, in another iteration', BACKLOG_OTHER] as const,
      ['the backlog, in no iteration', BACKLOG_NONE] as const,
    ].map(
      ([name, t]): Row => [
        name,
        [t],
        ['notDrawn/project', 'notDrawn/project', 'notDrawn/project', 'notDrawn/project'],
        ['notDrawn/project', 'notDrawn/project', 'notDrawn/project', 'notDrawn/project'],
      ],
    ),
    [
      'the backlog of the selected iteration, and another iteration',
      [BACKLOG_HERE, OTHER],
      ['notDrawn/iteration', 'mine', 'notDrawn/iteration', 'mine'],
      [null, null, 'filters', 'filters'],
    ],
    [
      'the backlog of another iteration, and no iteration',
      [BACKLOG_OTHER, NO_SPRINT],
      ['iteration', 'mine', 'iteration', 'mine'],
      [null, null, 'filters', 'filters'],
    ],
    [
      'the selected iteration and the backlog',
      [HERE, BACKLOG_NONE],
      [null, null, 'filters', 'filters'],
      [null, null, 'filters', 'filters'],
    ],
  ];
  const LENSES = [
    { mine: false, filters: false },
    { mine: true, filters: false },
    { mine: false, filters: true },
    { mine: true, filters: true },
  ];
  const nameOf = (tasks: Task[], view: View) => {
    if (shown(tasks, view) > 0) return null;
    const reason = reasonOf(tasks, view);
    return reason.kind === 'notDrawn' ? `notDrawn/${reason.scope}` : reason.kind;
  };

  it.each(ROWS)('%s', (_name, tasks, scoped, project) => {
    expect(LENSES.map((lens) => nameOf(tasks, { ...lens, iteration: 's1' }))).toEqual(scoped);
    expect(LENSES.map((lens) => nameOf(tasks, { ...lens, iteration: null }))).toEqual(project);
  });

  it('does not count a row the surface cannot draw as a card', () => {
    const reason = emptyReason({
      tasks: [HERE],
      isCard: () => false,
      isDrawn,
      selectedIterationId: null,
      filtersOn: true,
      mineOn: true,
      myResourceId: 'me',
    });
    expect(reason).toEqual({ kind: 'none' });
  });
});

describe('mineEmptyCopy', () => {
  const NOWHERE = {
    here: 0,
    otherIteration: 0,
    noIteration: 0,
    parkedHere: 0,
    parkedElsewhere: 0,
    parkedInBacklogOnly: true,
  };
  it.each([
    [{}, 'No tasks assigned to you in this project yet.'],
    [
      { noIteration: 2 },
      'Nothing assigned to you is in Sprint 1. You have 2 tasks not in any sprint.',
    ],
    [
      { otherIteration: 3, noIteration: 1, parkedElsewhere: 2 },
      'Nothing assigned to you is in Sprint 1. You have 3 tasks in other sprints, 1 not in any sprint and 2 in the backlog.',
    ],
    [{ parkedHere: 1 }, 'Your task in Sprint 1 is in the backlog.'],
    [
      { parkedHere: 2, otherIteration: 1 },
      'Your 2 tasks in Sprint 1 are in the backlog. You also have 1 task in other sprints.',
    ],
    [
      { parkedHere: 2, parkedElsewhere: 1 },
      'Your 2 tasks in Sprint 1 are in the backlog. You also have 1 more task in the backlog.',
    ],
    [
      { parkedElsewhere: 1, parkedInBacklogOnly: false },
      'Nothing assigned to you is in Sprint 1. You have 1 task in the backlog, on hold or in a hidden column.',
    ],
  ])('%o', (patch, copy) => {
    expect(mineEmptyCopy({ ...NOWHERE, ...patch }, SCOPE)).toBe(copy);
  });

  it('falls back to the project label, never a hard-coded one', () => {
    expect(
      mineEmptyCopy({ ...NOWHERE, noIteration: 1 }, { label: 'cycle', labelPlural: 'cycles' }),
    ).toBe('Nothing assigned to you is in this cycle. You have 1 task not in any cycle.');
  });

  it('names the project when no iteration is selected', () => {
    expect(mineEmptyCopy({ ...NOWHERE, parkedHere: 2 }, null)).toBe(
      'Your 2 tasks in this project are in the backlog.',
    );
  });
});
