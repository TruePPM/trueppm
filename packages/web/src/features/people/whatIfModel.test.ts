import { describe, expect, it } from 'vitest';
import type { CapacityWhatIfResponse } from '@/api/types';
import { WEEKS, WHAT_IF, WHAT_IF_LATE } from './whatIfFixture';
import {
  clampWindow,
  gridRow,
  inputsLink,
  otherRolesSentence,
  phoneWindowStart,
  readQuery,
  remainingSentence,
} from './whatIfModel';

const withRemaining = (
  after: number,
  remaining: Partial<CapacityWhatIfResponse['remaining']>,
): CapacityWhatIfResponse => ({
  ...WHAT_IF,
  over_person_weeks: { before: 14, after },
  remaining: { before_start: 0, seat_full: 0, other_projects: 0, other_roles: 0, ...remaining },
});

describe('remainingSentence', () => {
  it('names the single cause when there is one', () => {
    expect(remainingSentence(withRemaining(5, { before_start: 5 }))).toBe(
      'The 5 that remain fall before the start date.',
    );
    expect(remainingSentence(withRemaining(1, { seat_full: 1 }))).toBe(
      'The 1 that remains is more than the hire can take that week.',
    );
    expect(remainingSentence(WHAT_IF_LATE)).toBe('The 14 that remain fall before the start date.');
  });

  it('splits the count when there are several', () => {
    expect(
      remainingSentence(withRemaining(6, { before_start: 1, seat_full: 3, other_projects: 2 })),
    ).toBe(
      'Of the 6 that remain, 1 falls before the start date; 3 are more than the hire can take that week; 2 are on projects the hire takes no work from.',
    );
  });

  it('tells "all cleared" from "nothing to clear"', () => {
    expect(remainingSentence(withRemaining(0, {}))).toBe(
      'The hire clears every person-week over 100%.',
    );
    expect(remainingSentence({ ...WHAT_IF, over_person_weeks: { before: 0, after: 0 } })).toMatch(
      /^Nobody with this role is over 100%/,
    );
  });

  it('counts other roles apart, and says nothing when there are none', () => {
    expect(otherRolesSentence(WHAT_IF)).toBe(
      '3 more person-weeks over 100% are in other roles. This hire does not change them.',
    );
    expect(otherRolesSentence(withRemaining(0, { other_roles: 1 }))).toBe(
      '1 more person-week over 100% is in other roles. This hire does not change it.',
    );
    expect(otherRolesSentence(withRemaining(0, {}))).toBeNull();
  });
});

describe('the address', () => {
  it('reads only the model inputs, and keeps an empty project list', () => {
    const params = new URLSearchParams('role=QA&start=&projects=&view=directory');
    expect(readQuery(params)).toEqual({ role: 'QA', projects: '' });
  });

  it('writes the defaults out and never a result', () => {
    const url = new URL(inputsLink('https://x.test', WHAT_IF.inputs, {}));
    expect(url.pathname).toBe('/people/what-if');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      role: 'Backend engineer',
      start: '2026-03-30',
      ramp_weeks: '4',
      ramp_from: '25',
      capacity: '100',
    });
  });

  it('lets a choice still loading win over the last answer', () => {
    const url = new URL(
      inputsLink('https://x.test', WHAT_IF.inputs, { capacity: '50', projects: '' }),
    );
    expect(url.searchParams.get('capacity')).toBe('50');
    expect(url.searchParams.get('projects')).toBe('');
  });
});

describe('the phone window', () => {
  it('opens one week before the start and stays inside the 13 weeks', () => {
    expect(phoneWindowStart(WEEKS, WEEKS[4])).toBe(3);
    expect(phoneWindowStart(WEEKS, WEEKS[0])).toBe(0);
    expect(phoneWindowStart(WEEKS, WEEKS[12])).toBe(7);
    expect(phoneWindowStart(WEEKS, '2027-01-04')).toBe(0);
    expect(clampWindow(WEEKS, 9)).toBe(7);
  });

  it('cuts a row to the weeks shown', () => {
    expect(gridRow(WHAT_IF.before[1], 1, 4)).toEqual({
      id: WHAT_IF.before[1].resource_id,
      name: 'Ben',
      loads: [0, 120, 120],
      over: [false, true, true],
      estimated: [false, false, false],
      marks: Array(3).fill({ booking: null, busiestDayOver: false }),
    });
  });
});
