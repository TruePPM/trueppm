import type { CapacityWhatIfResponse, PeopleLoadCell, PeopleLoadPerson } from '@/api/types';

/** Mondays from 2 March 2026. */
export const WEEKS = Array.from({ length: 13 }, (_, i) =>
  new Date(Date.UTC(2026, 2, 2 + i * 7)).toISOString().slice(0, 10),
);

const cells = (loads: (number | null)[]): PeopleLoadCell[] =>
  WEEKS.map((week_start, i) => ({
    week_start,
    load_pct: loads[i],
    overallocated: (loads[i] ?? 0) > 100,
    includes_estimate: false,
    reason: loads[i] === null ? 'no_capacity' : null,
  }));

const person = (resource_id: string, name: string, loads: number[]): PeopleLoadPerson => ({
  resource_id,
  name,
  initials: name[0],
  job_role: 'Backend engineer',
  overallocated: loads.some((l) => l > 100),
  includes_estimate: false,
  peak_load_pct: Math.max(...loads),
  project_count: 1,
  cells: cells(loads),
});

const ANA = 'a0000000-0000-4000-8000-000000000001';
const BEN = 'a0000000-0000-4000-8000-000000000002';
export const ATLAS = 'b0000000-0000-4000-8000-000000000001';
export const BOREALIS = 'b0000000-0000-4000-8000-000000000002';

/** The server's answer for the hand-worked case in `test_capacity_whatif.py`. */
export const WHAT_IF: CapacityWhatIfResponse = {
  as_of: '2026-03-04T09:00:00Z',
  window: { start: WEEKS[0], end: '2026-05-31' },
  weeks: WEEKS,
  scope: {
    project_count: 2,
    withheld_project_count: 0,
    capacity_withheld_project_count: 0,
    program_id: null,
  },
  inputs: {
    role: 'Backend engineer',
    start: WEEKS[4],
    start_week: WEEKS[4],
    ramp_weeks: 4,
    ramp_from_pct: 25,
    capacity_pct: 100,
    project_ids: [ATLAS, BOREALIS],
  },
  ignored_project_count: 0,
  roles: [
    { role: 'Backend engineer', people_count: 2, over_person_weeks: 14 },
    { role: 'Designer', people_count: 1, over_person_weeks: 3 },
  ],
  projects: [
    { id: ATLAS, name: 'Atlas' },
    { id: BOREALIS, name: 'Borealis' },
  ],
  before: [
    person(ANA, 'Ana', [140, 140, 140, 140, 140, 140, 140, 140, 140, 140, 0, 0, 0]),
    person(BEN, 'Ben', [0, 0, 120, 120, 120, 120, 0, 0, 0, 0, 0, 0, 0]),
  ],
  after: [
    person(ANA, 'Ana', [140, 140, 140, 140, 115, 100, 100, 100, 100, 100, 0, 0, 0]),
    person(BEN, 'Ben', [0, 0, 120, 120, 120, 116, 0, 0, 0, 0, 0, 0, 0]),
  ],
  seat: cells([null, null, null, null, 100, 100, 64, 49, 40, 40, 0, 0, 0]),
  over_person_weeks: { before: 14, after: 9 },
  peak_after_start_pct: { before: 140, after: 120 },
  remaining: { before_start: 6, seat_full: 3, other_projects: 0, other_roles: 3 },
  reason: null,
  definitions: {
    load_pct: 'Load = days counted ÷ capacity, time off removed.',
    over_person_weeks: 'Person-weeks over 100%: one person booked past capacity in one week.',
    peak_after_start_pct: 'The highest weekly load from the first whole week on.',
  },
};

/** The same people when the hire starts after every overflow week. */
export const WHAT_IF_LATE: CapacityWhatIfResponse = {
  ...WHAT_IF,
  inputs: { ...WHAT_IF.inputs, start: '2026-07-20', start_week: '2026-07-20' },
  after: WHAT_IF.before,
  seat: cells(WEEKS.map(() => null)),
  over_person_weeks: { before: 14, after: 14 },
  peak_after_start_pct: { before: null, after: null },
  remaining: { before_start: 14, seat_full: 0, other_projects: 0, other_roles: 0 },
};

/** No project in scope. */
export const WHAT_IF_EMPTY: CapacityWhatIfResponse = {
  ...WHAT_IF,
  scope: { ...WHAT_IF.scope, project_count: 0 },
  inputs: { ...WHAT_IF.inputs, role: null, project_ids: [] },
  roles: [],
  projects: [],
  before: [],
  after: [],
  seat: [],
  over_person_weeks: { before: 0, after: 0 },
  peak_after_start_pct: { before: null, after: null },
  remaining: { before_start: 0, seat_full: 0, other_projects: 0, other_roles: 0 },
  reason: 'no_projects',
};
