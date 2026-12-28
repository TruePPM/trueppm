import { describe, expect, it } from 'vitest';
import {
  canAskWhatIf,
  externalInputsCaveat,
  hasUnmovedDateChange,
  parseChange,
  shiftWords,
  whatIfRows,
  whatIfSentence,
} from './whatIfModel';
import { whatIfResponse } from './whatIfFixture';

const child = () => ({
  parentId: 't',
  status: 'NOT_STARTED' as const,
});

const open = {
  id: 't',
  isSummary: false,
  isMilestone: false,
  isComplete: false,
  status: 'NOT_STARTED' as const,
};

describe('canAskWhatIf', () => {
  it('mirrors the server: open leaf work only', () => {
    expect(canAskWhatIf(open, [])).toBe(true);
    expect(canAskWhatIf({ ...open, status: 'IN_PROGRESS' }, [])).toBe(true);
    expect(canAskWhatIf({ ...open, isSummary: true }, [child()])).toBe(false);
    expect(canAskWhatIf({ ...open, isMilestone: true }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, isComplete: true }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, status: 'BACKLOG' }, [])).toBe(false);
  });

  it('treats a parent with no committed child as a leaf, as the server does', () => {
    const parent = { ...open, isSummary: true };
    for (const over of [
      { status: 'BACKLOG' as const },
      { taskType: 'epic' as const },
      { hasRecurrence: true },
      { recurrenceTemplateId: 'tpl' },
    ]) {
      const outside = { ...child(), ...over };
      expect(canAskWhatIf(parent, [outside])).toBe(true);
      expect(canAskWhatIf(parent, [outside, child()])).toBe(false);
    }
    // Another row's child does not make this one a summary.
    expect(canAskWhatIf(parent, [{ ...child(), parentId: 'other' }])).toBe(true);
  });

  it('refuses work finished by its actual date, and rows the engine never schedules', () => {
    expect(canAskWhatIf({ ...open, actualFinish: '2027-03-05' }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, taskType: 'epic' }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, hasRecurrence: true }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, recurrenceTemplateId: 'tpl' }, [])).toBe(false);
    expect(canAskWhatIf({ ...open, taskType: 'story', recurrenceTemplateId: null }, [])).toBe(true);
  });
});

describe('parseChange', () => {
  it('sends exactly one of the two parameters', () => {
    expect(parseChange('longer', ' 5 ')).toEqual({ change: { duration_delta: 5 } });
    expect(parseChange('shorter', '5')).toEqual({ change: { duration_delta: -5 } });
    expect(parseChange('exactly', '12')).toEqual({ change: { new_duration: 12 } });
    expect(parseChange('exactly', '0')).toEqual({ change: { new_duration: 0 } });
  });

  it.each(['', '-3', '2.5', 'abc', '1234567'])('refuses %j', (raw) => {
    expect(parseChange('longer', raw)).toHaveProperty('error');
    expect(parseChange('exactly', raw)).toHaveProperty('error');
  });

  it('refuses a shift of zero, which asks nothing', () => {
    expect(parseChange('longer', '0')).toHaveProperty('error');
  });
});

describe('whatIfSentence', () => {
  it('states the change, the P80 move with its unit, and the critical path in words', () => {
    expect(whatIfSentence('Frame walls', whatIfResponse())).toBe(
      'If Frame walls takes 10 working days instead of 5, the finish you can be 80% sure of ' +
        '(P80) moves 7 calendar days later, to Jun 18, 2027. The critical path changes: a ' +
        'different set of tasks now drives the finish.',
    );
  });

  it('reads an earlier, a one-day and an unmoved finish', () => {
    const r = whatIfResponse({ critical_path_changed: false });
    const at = (p80: number | null) =>
      whatIfSentence('A', { ...r, delta_vs_current: { ...r.delta_vs_current, p80 } });
    expect(at(-1)).toContain('moves 1 calendar day earlier, to Jun 18, 2027.');
    expect(at(0)).toContain("(P80) doesn't move. The critical path doesn't change.");
    expect(at(null)).toContain('(P80) is Jun 18, 2027.');
  });

  it('a pull-in of all remaining work is "no work left", not a 0-day task', () => {
    const r = whatIfResponse({
      applied: { base_duration_days: 5, duration_delta_days: -5, new_duration_days: 0 },
    });
    expect(whatIfSentence('A', r)).toMatch(/^If A had no work left, /);
  });
});

describe('rows', () => {
  it('carries all four finishes with the server delta in words', () => {
    expect(whatIfRows(whatIfResponse()).map((r) => [r.key, r.now, r.whatIf, r.shift])).toEqual([
      ['p50', 'Jun 4, 2027', 'Jun 11, 2027', '7 cal d later'],
      ['p80', 'Jun 11, 2027', 'Jun 18, 2027', '7 cal d later'],
      ['p95', 'Jun 18, 2027', 'Jun 28, 2027', '10 cal d later'],
      ['cpm_finish', 'Jun 2, 2027', 'Jun 9, 2027', '7 cal d later'],
    ]);
  });

  it('keeps a missing finish missing', () => {
    const r = whatIfResponse();
    r.current.cpm_finish = null;
    r.delta_vs_current.cpm_finish = null;
    expect(whatIfRows(r)[3]).toMatchObject({ now: null, shift: 'Not available' });
  });

  it('shiftWords never rests on a sign', () => {
    expect(shiftWords(-3)).toBe('3 cal d earlier');
    expect(shiftWords(0)).toBe('No change');
  });

  it('flags two different dates the server measures as no change', () => {
    const r = whatIfResponse();
    expect(hasUnmovedDateChange(r)).toBe(false);
    r.delta_vs_current.p50 = 0;
    expect(hasUnmovedDateChange(r)).toBe(true);
  });
});

describe('externalInputsCaveat', () => {
  it('is silent without outside links and names undated ones', () => {
    expect(externalInputsCaveat(null)).toBeNull();
    const held = { links: 2, links_without_dates: 0, uncertainty_modeled: false };
    expect(externalInputsCaveat(held)).toMatch(/held fixed/);
    expect(externalInputsCaveat(held)).not.toMatch(/no date yet/);
    expect(externalInputsCaveat({ ...held, links_without_dates: 1 })).toMatch(
      /1 of those links has no date yet/,
    );
  });
});
