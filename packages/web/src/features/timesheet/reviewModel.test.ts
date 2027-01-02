import { describe, expect, it } from 'vitest';
import type {
  TimesheetReportChange,
  TimesheetReportEntry,
  TimesheetReportExternalTime,
  TimesheetReportRow,
} from '@/api/types';
import {
  changeSubject,
  changeWriter,
  describeChange,
  externalLabel,
  flaggedDays,
  nonProjectMinutes,
  reportDayTotals,
  reportLineLabel,
  timeAgainstPlan,
  weeksCovered,
} from './reviewModel';

const MON = '2026-06-15';
const e = (
  date: string,
  minutes: number,
  category: TimesheetReportEntry['category'] = 'task',
): TimesheetReportEntry => ({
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
    expect(flaggedDays(reportDayTotals([e(MON, 600), e('2026-06-16', 601)], MON))).toEqual([
      '2026-06-16',
    ]);
  });
});

const row = (over: Partial<TimesheetReportRow>): TimesheetReportRow => ({
  user: { id: 1, username: 'ada', name: 'Ada' },
  week_start: MON,
  status: 'submitted',
  submitted_at: `${MON}T10:00:00Z`,
  week_minutes: 2310,
  logged_minutes: 2310,
  external_minutes: 0,
  may_double_count: false,
  planned_minutes: 2400,
  planned_includes_estimate: false,
  changed_after_submit: false,
  projects: [],
  ...over,
});

describe('time against plan', () => {
  it('reads logged of planned, and says when the plan includes an estimate', () => {
    expect(timeAgainstPlan(row({}))).toBe('38:30 logged of 40:00 planned');
    expect(timeAgainstPlan(row({ planned_includes_estimate: true }))).toBe(
      '38:30 logged of 40:00 planned (includes an estimate)',
    );
  });

  it('names the part logged here and the part in Jira, never calling the total logged', () => {
    expect(timeAgainstPlan(row({ logged_minutes: 1770, external_minutes: 540 }))).toBe(
      '38:30 of 40:00 planned · 29:30 logged here · 9:00 in Jira',
    );
  });

  it('keeps no plan apart from a plan of zero, and gives a draft nothing', () => {
    expect(timeAgainstPlan(row({ planned_minutes: null }))).toBe(
      '38:30 logged · planned hours not available',
    );
    expect(timeAgainstPlan(row({ planned_minutes: 0 }))).toBe('38:30 logged of 0:00 planned');
    expect(
      timeAgainstPlan(row({ planned_minutes: null, logged_minutes: 2250, external_minutes: 60 })),
    ).toBe('38:30 in all · 37:30 logged here · 1:00 in Jira · planned hours not available');
    expect(timeAgainstPlan(row({ week_minutes: null, logged_minutes: null }))).toBeNull();
  });
});

describe('labels for the split and the Jira rows', () => {
  const line = {
    project: null,
    name: null,
    planned_minutes: 0,
    logged_minutes: 0,
    external_minutes: 0,
    may_double_count: false,
  };

  it('names each kind of line and leaves an unknown one neutral', () => {
    expect(reportLineLabel({ ...line, kind: 'project', name: 'Riverside' })).toBe('Riverside');
    expect(reportLineLabel({ ...line, kind: 'other_projects' })).toBe('Other projects');
    expect(reportLineLabel({ ...line, kind: 'non_project' })).toBe('Non-project');
    expect(reportLineLabel({ ...line, kind: 'external_unmatched' })).toBe('Jira, no matching task');
    expect(reportLineLabel({ ...line, kind: 'something_new' })).toBe('Other time');
  });

  it('tells a closed project from an unmatched issue', () => {
    const item: TimesheetReportExternalTime = {
      source: 'jira',
      entry_date: MON,
      minutes: 60,
      restricted: false,
      task: null,
      task_name: null,
      project: null,
      project_name: null,
      may_double_count: false,
    };
    expect(externalLabel(item)).toBe('No matching task');
    expect(externalLabel({ ...item, restricted: true })).toBe('Projects you can’t open');
    expect(externalLabel({ ...item, project_name: 'Riverside' })).toBe('Riverside');
  });
});

describe('a change made after the first submission', () => {
  const day = (iso: string) => iso.slice(5);
  const side = (minutes: number, entry_date = MON, note: string | null = '') => ({
    minutes,
    entry_date,
    note,
    category: 'task' as const,
  });
  const change = (over: Partial<TimesheetReportChange>): TimesheetReportChange => ({
    id: 'c',
    entry: 'e',
    kind: 'edited',
    at: `${MON}T10:00:00Z`,
    restricted: false,
    task: 't',
    task_name: 'Anchors',
    project: 'p',
    project_name: 'Northgate',
    moved: null,
    old: side(60),
    new: side(60),
    written_by: 'person',
    after_first_submit: true,
    note_withheld: false,
    ...over,
  });

  it('says each thing that changed, old then new', () => {
    const edited = change({
      old: side(60, MON, 'draft'),
      new: side(90, '2026-06-16', 'final'),
    });
    expect(describeChange(edited, day)).toBe(
      'Time 1:00 → 1:30 · Date 06-15 → 06-16 · Note “draft” → “final”',
    );
    // Nothing visible differs when only a withheld note changed.
    expect(
      describeChange(change({ old: side(60, MON, null), new: side(60, MON, null) }), day),
    ).toBe('Edited');
  });

  it('words a deletion, a move each way and a kind it does not know', () => {
    expect(describeChange(change({ kind: 'deleted', new: null }), day)).toBe(
      'Deleted: 1:00 on 06-15',
    );
    expect(describeChange(change({ moved: 'out', new: null }), day)).toBe(
      'Moved out of this week: was 1:00 on 06-15',
    );
    expect(describeChange(change({ moved: 'in', old: null }), day)).toBe(
      'Moved into this week: 1:00 on 06-15',
    );
    expect(describeChange(change({ kind: 'split' as TimesheetReportChange['kind'] }), day)).toBe(
      'Changed',
    );
  });

  it('names the subject without naming a closed project, and the writer only when not the person', () => {
    expect(changeSubject(change({}))).toBe('Anchors · Northgate');
    expect(changeSubject(change({ restricted: true, task_name: null, project_name: null }))).toBe(
      'A project you can’t open',
    );
    const pto = { ...side(480), category: 'pto' as const };
    expect(changeSubject(change({ task_name: null, project_name: null, old: pto, new: pto }))).toBe(
      'Paid time off',
    );
    expect(changeWriter('person')).toBe('');
    expect(changeWriter('token')).toBe('by an API or agent token');
    expect(changeWriter('system')).toBe('by TruePPM');
  });
});

describe('export range', () => {
  it('counts whole weeks from the week of the first day to the week of the last', () => {
    expect(weeksCovered(MON, '2026-06-21')).toBe(1);
    expect(weeksCovered('2026-06-21', '2026-06-22')).toBe(2);
    expect(weeksCovered('2026-03-23', MON)).toBe(13);
  });
});
