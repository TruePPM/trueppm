import type {
  CapacityWhatIfInputs,
  CapacityWhatIfResponse,
  PeopleLoadCell,
  PeopleLoadPerson,
} from '@/api/types';
import type { HeatGrid13Row } from '@/components/page2/HeatGrid13';
import { WHAT_IF_PARAMS, type WhatIfQuery } from '@/hooks/useCapacityWhatIf';
import { loadMarks } from './loadMarks';
import { WHAT_IF_PATH } from './peoplePath';

/** Weeks a phone shows at once. */
export const PHONE_WEEKS = 6;

/** The model's inputs in the address; anything else in the query is ignored. */
export function readQuery(params: URLSearchParams): WhatIfQuery {
  const query: WhatIfQuery = {};
  for (const key of WHAT_IF_PARAMS) {
    const value = params.get(key);
    // An empty `projects` means "none"; any other empty value means "not given".
    if (value !== null && (value !== '' || key === 'projects')) query[key] = value;
  }
  return query;
}

/** Whether two sets of inputs ask the same question. */
export function sameQuery(a: WhatIfQuery, b: WhatIfQuery): boolean {
  return WHAT_IF_PARAMS.every((key) => a[key] === b[key]);
}

/**
 * A link that re-creates the inputs, defaults written out: the default role and start
 * date depend on who opens the page and when, so leaving them off would ask the reader a
 * different question. It carries no result. `projects` stays off unless the person
 * narrowed it, so it still means "all" for a reader with other projects.
 */
export function inputsLink(
  origin: string,
  inputs: CapacityWhatIfInputs,
  query: WhatIfQuery,
): string {
  const params = new URLSearchParams();
  if (inputs.role) params.set('role', inputs.role);
  params.set('start', inputs.start);
  params.set('ramp_weeks', String(inputs.ramp_weeks));
  params.set('ramp_from', String(inputs.ramp_from_pct));
  params.set('capacity', String(inputs.capacity_pct));
  // The person's own choices win: `inputs` is the last answer, and one may be loading.
  for (const [key, value] of Object.entries(query)) params.set(key, value);
  return `${origin}${WHAT_IF_PATH}?${params.toString()}`;
}

/** The first week of the phone's window: one week of "before" ahead of the start. */
export function phoneWindowStart(weeks: string[], startWeek: string): number {
  const at = weeks.indexOf(startWeek);
  return clampWindow(weeks, (at === -1 ? 0 : at) - 1);
}

export function clampWindow(weeks: string[], first: number): number {
  return Math.max(0, Math.min(weeks.length - PHONE_WEEKS, first));
}

const cellsToRow = (cells: PeopleLoadCell[]) => ({
  loads: cells.map((c) => c.load_pct),
  over: cells.map((c) => c.overallocated),
  estimated: cells.map((c) => c.includes_estimate === true),
  marks: cells.map(loadMarks),
});

/** One server row for `HeatGrid13`, cut to the weeks `[from, to)`. */
export function gridRow(person: PeopleLoadPerson, from: number, to: number): HeatGrid13Row {
  return { id: person.resource_id, name: person.name, ...cellsToRow(person.cells.slice(from, to)) };
}

export function seatRow(data: CapacityWhatIfResponse, from: number, to: number): HeatGrid13Row {
  return {
    id: 'modeled-seat',
    name: data.inputs.role ?? '',
    ...cellsToRow(data.seat.slice(from, to)),
  };
}

const CAUSES = [
  ['before_start', 'before the start date', ['falls', 'fall']],
  ['seat_full', 'more than the hire can take that week', ['is', 'are']],
  ['other_projects', 'on projects the hire takes no work from', ['is', 'are']],
] as const;

/**
 * What the hire does not fix, and why, in one sentence. Every count is the server's
 * (`remaining`, `over_person_weeks`); this only words them.
 */
export function remainingSentence(data: CapacityWhatIfResponse): string {
  const { before, after } = data.over_person_weeks;
  if (before === 0) {
    return 'Nobody with this role is over 100% in these weeks, so there is no overflow for a hire to take.';
  }
  if (after === 0) return 'The hire clears every person-week over 100%.';
  const parts = CAUSES.flatMap(([key, words, [one, many]]) => {
    const n = data.remaining[key];
    return n > 0 ? [{ n, text: `${n === 1 ? one : many} ${words}` }] : [];
  });
  if (parts.length === 1)
    return `The ${after} that ${after === 1 ? 'remains' : 'remain'} ${parts[0].text}.`;
  const partList = parts.map((p) => `${p.n} ${p.text}`).join('; ');
  return `Of the ${after} that remain, ${partList}.`;
}

/** The other roles' overflow, which no hire in this role changes; null when there is none. */
export function otherRolesSentence(data: CapacityWhatIfResponse): string | null {
  const n = data.remaining.other_roles;
  if (n === 0) return null;
  return `${n} more ${n === 1 ? 'person-week' : 'person-weeks'} over 100% ${
    n === 1 ? 'is' : 'are'
  } in other roles. This hire does not change ${n === 1 ? 'it' : 'them'}.`;
}
