import { describe, expect, it } from 'vitest';
import type { TimesheetReportEntry } from '@/api/types';
import { flaggedDays, nonProjectMinutes, reportDayTotals } from './reviewModel';

const MON = '2026-06-15';
const e = (date: string, minutes: number, category: TimesheetReportEntry['category'] = 'task'): TimesheetReportEntry => ({
  id: `${date}-${minutes}-${category}`,
  entry_date: date,
  minutes,
  category,
  restricted: false,
  task: 't',
  task_name: 'T',
  project: 'p',
  project_name: 'P',
  note: '',
});

describe('review model', () => {
  it('totals each of the seven days, including zero days', () => {
    const t = reportDayTotals([e(MON, 300), e(MON, 200), e('2026-06-16', 60)], MON);
    expect(Object.keys(t)).toHaveLength(7);
    expect(t[MON]).toBe(500);
    expect(t['2026-06-16']).toBe(60);
    expect(t['2026-06-21']).toBe(0);
  });

  it('counts only PTO, Admin and Training as non-project', () => {
    expect(nonProjectMinutes([e(MON, 60), e(MON, 120, 'pto'), e(MON, 30, 'admin')])).toBe(150);
  });

  it('flags a day strictly over 10 hours and no other', () => {
    expect(flaggedDays(reportDayTotals([e(MON, 600), e('2026-06-16', 601)], MON))).toEqual(['2026-06-16']);
  });
});
