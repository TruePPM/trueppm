import type { Task } from '@/types';

/** Where the user's own cards are, counted for the "My tasks" empty state. */
export interface MinePlaces {
  /** In a column, in the selected iteration (anywhere, when none is selected). */
  here: number;
  /** In a column, in another iteration. */
  otherIteration: number;
  /** In a column, in no iteration. */
  noIteration: number;
  /** In the selected iteration but in no column: the backlog, on hold, or a hidden column. */
  parkedHere: number;
  /** In no column and outside the selected iteration. */
  parkedElsewhere: number;
  /** Every parked card is a backlog card, so the copy may name the backlog alone. */
  parkedInBacklogOnly: boolean;
}

/**
 * Why a surface shows no cards. Each kind promises something the copy relies on:
 *
 * - `none`: the project has no cards, so "add your first task" is true.
 * - `notDrawn`: cards exist in this scope, but no column (or queue section) draws them,
 *   so clearing a filter would bring nothing back.
 * - `filters`: clearing the filters, "My tasks" included, brings a card back.
 * - `mine`: "My tasks" leaves nothing. `scopeEmpty` says nobody has a card in the
 *   selected iteration, so turning the lens off is not enough by itself.
 * - `iteration`: the selected iteration has no cards; `outside` cards show without it.
 */
export type EmptyReason =
  | { kind: 'none' }
  | { kind: 'notDrawn'; scope: 'project' | 'iteration'; inBacklogOnly: boolean }
  | { kind: 'filters' }
  | { kind: 'mine'; places: MinePlaces; scopeEmpty: boolean }
  | { kind: 'iteration'; outside: number };

export interface EmptyReasonInput {
  /** The project's tasks before any filter or iteration scope. */
  tasks: readonly Task[];
  /** Rows this surface can draw as a card. Summaries never are. */
  isCard?: (task: Task) => boolean;
  /** Whether a card has a place on this surface once nothing hides it. */
  isDrawn: (task: Task) => boolean;
  selectedIterationId: string | null;
  /** A filter other than "My tasks" is on and can empty this surface. */
  filtersOn: boolean;
  mineOn: boolean;
  myResourceId: string | null;
}

const inBacklog = (task: Task) => task.status === 'BACKLOG';

function placesOf(
  mine: Task[],
  isDrawn: (task: Task) => boolean,
  inScope: (task: Task) => boolean,
): MinePlaces {
  const drawn = mine.filter(isDrawn);
  const parked = mine.filter((t) => !isDrawn(t));
  const drawnOutside = drawn.filter((t) => !inScope(t));
  const noIteration = drawnOutside.filter((t) => !t.sprintId).length;
  const parkedHere = parked.filter(inScope).length;
  return {
    here: drawn.length - drawnOutside.length,
    otherIteration: drawnOutside.length - noIteration,
    noIteration,
    parkedHere,
    parkedElsewhere: parked.length - parkedHere,
    parkedInBacklogOnly: parked.every(inBacklog),
  };
}

/**
 * Why a surface that is showing no cards is empty. Call it only for an empty surface.
 *
 * The one place this is decided, for the desktop lanes, each phone column and the queue,
 * so that no surface can name a cause another would deny. A filter or an iteration is
 * blamed only when removing it would show a card, which is why "nothing is drawn at all"
 * is settled before either.
 */
export function emptyReason({
  tasks,
  isCard = () => true,
  isDrawn,
  selectedIterationId,
  filtersOn,
  mineOn,
  myResourceId,
}: EmptyReasonInput): EmptyReason {
  const cards = tasks.filter((t) => !t.isSummary && isCard(t));
  if (cards.length === 0) return { kind: 'none' };

  const drawn = cards.filter(isDrawn);
  if (drawn.length === 0) {
    return { kind: 'notDrawn', scope: 'project', inBacklogOnly: cards.every(inBacklog) };
  }

  const inScope = (t: Task) => !selectedIterationId || t.sprintId === selectedIterationId;
  const drawnHere = drawn.filter(inScope).length;
  if (filtersOn && drawnHere > 0) return { kind: 'filters' };

  if (mineOn) {
    const mine = cards.filter(
      (t) => myResourceId !== null && t.assignees.some((a) => a.resourceId === myResourceId),
    );
    return {
      kind: 'mine',
      places: placesOf(mine, isDrawn, inScope),
      scopeEmpty: drawnHere === 0,
    };
  }

  const cardsHere = cards.filter(inScope);
  if (cardsHere.length > 0) {
    return { kind: 'notDrawn', scope: 'iteration', inBacklogOnly: cardsHere.every(inBacklog) };
  }
  return { kind: 'iteration', outside: drawn.length };
}

/**
 * The selected iteration as the copy names it. `label` and `labelPlural` are the
 * project's lowercase iteration noun (`useIterationLabel()`'s `lower` / `lowerPlural`).
 */
export interface IterationScope {
  name?: string;
  label: string;
  labelPlural: string;
}

/** "Sprint 4", or "this sprint" when the selected iteration has no name to show. */
export function iterationName(scope: IterationScope): string {
  return scope.name || `this ${scope.label}`;
}

/** How many of the user's own cards show once the iteration no longer hides them. */
export function mineOutside(places: MinePlaces): number {
  return places.otherIteration + places.noIteration;
}

/**
 * The "My tasks" sentence: where the user's tasks are. "None assigned to you" is only
 * true when they have nothing anywhere in the project.
 */
export function mineEmptyCopy(
  places: MinePlaces,
  scope: IterationScope | null,
  holdingList = 'the backlog',
): string {
  const { otherIteration, noIteration, parkedHere, parkedElsewhere } = places;
  const parkedPlace = places.parkedInBacklogOnly
    ? `in ${holdingList}`
    : `in ${holdingList}, on hold or in a hidden column`;
  const where = scope ? iterationName(scope) : 'this project';

  const elsewhere = [
    { count: otherIteration, place: `in other ${scope?.labelPlural ?? ''}` },
    { count: noIteration, place: `not in any ${scope?.label ?? ''}` },
    // "more": the first sentence has just counted some in the same place.
    { count: parkedElsewhere, place: parkedPlace, more: parkedHere > 0 },
  ].filter((p) => p.count > 0);
  // The noun is said once: "3 tasks in other sprints, 1 not in any sprint and 2 in the backlog".
  const parts = elsewhere.map(({ count, place, more }, i) =>
    [count, more && 'more', i === 0 && (count === 1 ? 'task' : 'tasks'), place]
      .filter(Boolean)
      .join(' '),
  );
  const list = [parts.slice(0, -1).join(', '), ...parts.slice(-1)].filter(Boolean).join(' and ');

  if (parkedHere > 0) {
    const lead =
      parkedHere === 1
        ? `Your task in ${where} is ${parkedPlace}.`
        : `Your ${parkedHere} tasks in ${where} are ${parkedPlace}.`;
    return list ? `${lead} You also have ${list}.` : lead;
  }
  if (!list) return 'No tasks assigned to you in this project yet.';
  return `Nothing assigned to you is in ${where}. You have ${list}.`;
}
