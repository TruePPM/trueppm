import { describe, it, expect } from 'vitest';
import {
  cellKeyOf,
  cellOpensList,
  rowsToCopy,
  fillAcrossWrites,
  addDaysIso,
  buildRows,
  buildWeekRows,
  cellAt,
  computeTotals,
  dailyTotals,
  formatWeekRange,
  groupRows,
  isNonProjectRow,
  isTasklessRow,
  nonProjectRowMeta,
  TASKLESS_TASK_ID,
  isOverDaily,
  isOverFlag,
  rowKeyOf,
  submissionStatus,
  localTodayIso,
  mondayOf,
  rowTotalMinutes,
  weekDays,
  weekTotalMinutes,
  type WeeklyEntry,
} from './weekModel';

function entry(over: Partial<WeeklyEntry>): WeeklyEntry {
  return {
    id: 'e1',
    task: 'task-a',
    task_short_id: 'RIV-1',
    task_name: 'Foundation',
    project: 'proj-1',
    project_code: 'RIV',
    project_name: 'Riverside',
    minutes: 60,
    entry_date: '2026-06-15',
    note: '',
    source: 'manual',
    server_version: 1,
    created_at: '2026-06-15T10:00:00Z',
    ...over,
  };
}

describe('date helpers', () => {
  it('adds days across a month boundary (timezone-safe)', () => {
    expect(addDaysIso('2026-06-29', 6)).toBe('2026-07-05');
    expect(addDaysIso('2026-06-15', -1)).toBe('2026-06-14');
  });

  it('finds the Monday of any weekday', () => {
    expect(mondayOf('2026-06-15')).toBe('2026-06-15'); // Monday
    expect(mondayOf('2026-06-17')).toBe('2026-06-15'); // Wednesday
    expect(mondayOf('2026-06-21')).toBe('2026-06-15'); // Sunday
  });
});

describe('weekDays', () => {
  it('builds Mon..Sun with weekend + today flags', () => {
    const days = weekDays('2026-06-15', '2026-06-17');
    expect(days).toHaveLength(7);
    expect(days[0].date).toBe('2026-06-15');
    expect(days[6].date).toBe('2026-06-21');
    expect(days[0].isWeekend).toBe(false);
    expect(days[5].isWeekend).toBe(true); // Sat
    expect(days[6].isWeekend).toBe(true); // Sun
    expect(days[2].isToday).toBe(true); // Wed 17th
    expect(days[0].isToday).toBe(false);
  });

  it('flags days after today as future, today and past as not (#1926)', () => {
    const days = weekDays('2026-06-15', '2026-06-17'); // today = Wed 17th
    expect(days.map((d) => d.isFuture)).toEqual([
      false, // Mon 15 (past)
      false, // Tue 16 (past)
      false, // Wed 17 (today)
      true, // Thu 18
      true, // Fri 19
      true, // Sat 20
      true, // Sun 21
    ]);
  });
});

describe('localTodayIso', () => {
  it('returns today from local date components, not UTC (#1926)', () => {
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate(),
    ).padStart(2, '0')}`;
    expect(localTodayIso()).toBe(expected);
    expect(localTodayIso()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('buildRows', () => {
  it('groups entries into one row per task with summed cells', () => {
    const rows = buildRows([
      entry({ id: 'a', minutes: 60, entry_date: '2026-06-15' }),
      entry({ id: 'b', minutes: 30, entry_date: '2026-06-15' }),
      entry({
        id: 'c',
        minutes: 120,
        task: 'task-b',
        task_short_id: 'RIV-2',
        entry_date: '2026-06-16',
      }),
    ]);
    expect(rows).toHaveLength(2);
    const rowA = rows[0];
    expect(cellAt(rowA, '2026-06-15').minutes).toBe(90);
    expect(rowTotalMinutes(rowA)).toBe(90);
  });

  it('marks a single-entry cell editable and carries its entry id', () => {
    const rows = buildRows([entry({ id: 'solo', minutes: 45 })]);
    const cell = cellAt(rows[0], '2026-06-15');
    expect(cell.editable).toBe(true);
    expect(cell.entryId).toBe('solo');
    expect(cell.entries).toHaveLength(1);
  });

  it('gives a Jira issue with no task its own row, never copied or filled across', () => {
    const jira = (id: string, key: string) =>
      entry({
        id,
        task: null,
        task_short_id: null,
        task_name: null,
        project: null,
        project_code: null,
        project_name: null,
        source: 'jira',
        read_only: true,
        external: { key, title: '', title_withheld: false, url: '' },
      });
    const entries = [jira('j1', 'MT-118'), jira('j2', 'MT-119')];
    const rows = buildRows(entries);
    expect(rows.map((r) => [r.taskId, r.taskName, r.external])).toEqual([
      ['jira:MT-118', 'MT-118', true],
      ['jira:MT-119', 'MT-119', true],
    ]);
    expect(Object.values(rows[0].cells)[0].editable).toBe(false);
    expect(rowsToCopy(entries, new Set())).toEqual([]);
    expect(fillAcrossWrites(rows[0], weekDays('2026-06-15', '2026-06-19'))).toEqual([]);
  });

  it('lists a cell that holds a read-only entry instead of typing into it', () => {
    const [row] = buildRows([entry({ id: 'j1', source: 'jira', read_only: true })]);
    const cell = Object.values(row.cells)[0];
    expect(cell.editable).toBe(false);
    expect(cellOpensList(cell)).toBe(true);
  });

  it('marks a multi-entry cell read-only with no single entry id (ADR-0224)', () => {
    const rows = buildRows([entry({ id: 'x', minutes: 60 }), entry({ id: 'y', minutes: 30 })]);
    const cell = cellAt(rows[0], '2026-06-15');
    expect(cell.minutes).toBe(90);
    expect(cell.editable).toBe(false);
    expect(cell.entryId).toBeNull();
    expect(cell.entries).toHaveLength(2);
  });

  it('defaults an untouched cell to empty + editable', () => {
    const rows = buildRows([entry({})]);
    const empty = cellAt(rows[0], '2026-06-20');
    expect(empty.minutes).toBe(0);
    expect(empty.editable).toBe(true);
    expect(empty.entryId).toBeNull();
  });
});

describe('buildWeekRows (#4766)', () => {
  const assigned = (taskId: string, taskName: string) => ({
    taskId,
    taskShortId: taskId.toUpperCase(),
    taskName,
    projectId: 'proj-1',
    projectCode: '',
    projectName: 'Riverside',
  });

  it('gives an assigned task with no entries a zero row, not an absence', () => {
    const rows = buildWeekRows(
      [],
      [assigned('task-a', 'Foundation'), assigned('task-b', 'Framing')],
    );
    expect(rows.map((r) => r.taskId)).toEqual(['task-a', 'task-b']);
    for (const row of rows) {
      expect(rowTotalMinutes(row)).toBe(0);
      expect(cellAt(row, '2026-06-15')).toEqual({
        minutes: 0,
        entries: [],
        entryId: null,
        editable: true,
      });
    }
  });

  it('keeps logged rows first and does not duplicate an assigned task that has entries', () => {
    const rows = buildWeekRows(
      [entry({ task: 'task-b', task_name: 'Framing', minutes: 90 })],
      [assigned('task-a', 'Foundation'), assigned('task-b', 'Framing')],
    );
    expect(rows.map((r) => r.taskId)).toEqual(['task-b', 'task-a']);
    expect(rowTotalMinutes(rows[0])).toBe(90);
    expect(rowTotalMinutes(rows[1])).toBe(0);
  });

  it('still shows a logged task that is no longer assigned', () => {
    const rows = buildWeekRows([entry({ task: 'task-z', task_name: 'Old work' })], []);
    expect(rows.map((r) => r.taskId)).toEqual(['task-z']);
  });

  it('is empty only when nothing is assigned and nothing is logged', () => {
    expect(buildWeekRows([], [])).toEqual([]);
  });
});

describe('totals', () => {
  const rows = buildRows([
    entry({ id: 'a', minutes: 300, entry_date: '2026-06-15' }), // 5h Mon
    entry({
      id: 'b',
      minutes: 240,
      entry_date: '2026-06-15',
      task: 'task-b',
      task_short_id: 'RIV-2',
    }), // +4h Mon
    entry({ id: 'c', minutes: 120, entry_date: '2026-06-16' }), // 2h Tue
  ]);
  const days = weekDays('2026-06-15', '2026-06-15');

  it('sums per-day columns across rows', () => {
    const totals = dailyTotals(rows, days);
    expect(totals['2026-06-15']).toBe(540); // 9h
    expect(totals['2026-06-16']).toBe(120);
    expect(totals['2026-06-21']).toBe(0);
  });

  it('sums the whole week', () => {
    expect(weekTotalMinutes(rows)).toBe(660);
  });

  it('flags a day over 8h', () => {
    expect(isOverDaily(540)).toBe(true); // 9h
    expect(isOverDaily(480)).toBe(false); // exactly 8h is not over
    expect(isOverDaily(120)).toBe(false);
  });
});

describe('computeTotals', () => {
  it('folds results into by_day / by_cell / today / week like the server', () => {
    const results = [
      entry({ id: 'a', minutes: 60, entry_date: '2026-06-15' }),
      entry({ id: 'b', minutes: 30, entry_date: '2026-06-15' }),
      entry({ id: 'c', minutes: 120, entry_date: '2026-06-16' }),
    ];
    const totals = computeTotals(results, '2026-06-16');
    expect(totals.by_day['2026-06-15']).toBe(90);
    expect(totals.by_cell['task-a|2026-06-15']).toBe(90);
    expect(totals.today_minutes).toBe(120);
    expect(totals.week_minutes).toBe(210);
  });
});

describe('formatWeekRange', () => {
  it('formats a within-month range', () => {
    expect(formatWeekRange('2026-06-15')).toBe('Jun 15 – 21, 2026');
  });
  it('formats a cross-month range', () => {
    expect(formatWeekRange('2026-06-29')).toBe('Jun 29 – Jul 5, 2026');
  });
});

describe('rowsToCopy / fillAcrossWrites (#1950)', () => {
  const MON = '2026-06-15';
  const mk = (task: string, date: string, minutes: number) =>
    ({
      id: `${task}-${date}`,
      task,
      task_short_id: task.toUpperCase(),
      task_name: `Task ${task}`,
      project: 'p',
      project_code: 'P',
      project_name: 'Proj',
      minutes,
      entry_date: date,
      note: '',
      source: 'manual',
      server_version: 1,
      created_at: '',
    }) as never;

  it('returns labels only for tasks not already present, never minutes', () => {
    const out = rowsToCopy(
      [mk('a', MON, 300), mk('a', '2026-06-16', 60), mk('b', MON, 30)],
      new Set(['b']),
    );
    expect(out.map((r) => r.taskId)).toEqual(['a']);
    expect(out[0]).not.toHaveProperty('cells');
  });

  it('returns nothing for an empty previous week', () => {
    expect(rowsToCopy([], new Set())).toEqual([]);
  });

  it('fills empty editable past weekdays from the first weekday with hours', () => {
    const row = buildRows([mk('a', '2026-06-16', 120)])[0];
    // today = Thu 18th: Mon/Tue/Wed/Thu fillable, Fri future, weekend excluded.
    const writes = fillAcrossWrites(row, weekDays(MON, '2026-06-18'));
    expect(writes).toEqual([
      { date: '2026-06-15', minutes: 120 },
      { date: '2026-06-17', minutes: 120 },
      { date: '2026-06-18', minutes: 120 },
    ]);
  });

  it('does nothing with no source hours or when a source is only on a weekend', () => {
    expect(
      fillAcrossWrites(buildRows([mk('a', '2026-06-20', 60)])[0], weekDays(MON, '2026-06-21')),
    ).toEqual([]);
  });
});

describe('non-project grouping and the over-10h flag', () => {
  const MON = '2026-06-15';
  it('splits PTO, Admin and Training from project rows, keeping order', () => {
    const rows = buildRows([
      entry({ id: 'a', task: 'ta', category: 'task' }),
      entry({ id: 'b', task: 'tb', category: 'pto' }),
      entry({ id: 'c', task: 'tc' }),
      entry({ id: 'd', task: 'td', category: 'training' }),
    ]);
    const { project, nonProject } = groupRows(rows);
    expect(project.map((r) => r.taskId)).toEqual(['ta', 'tc']);
    expect(nonProject.map((r) => r.category)).toEqual(['pto', 'training']);
    expect(nonProject.every(isNonProjectRow)).toBe(true);
  });

  it('keeps one task as two rows when it carries project work and PTO', () => {
    const rows = buildRows([
      entry({ id: 'a', task: 'ta', entry_date: MON, minutes: 60 }),
      entry({ id: 'b', task: 'ta', entry_date: MON, minutes: 120, category: 'pto' }),
    ]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(rowKeyOf)).size).toBe(2);
    expect(rows.map((r) => r.cells[MON].editable)).toEqual([true, true]);
  });

  it('flags only a day total strictly over 10 hours', () => {
    expect(isOverFlag(600)).toBe(false);
    expect(isOverFlag(601)).toBe(true);
    expect(isOverDaily(481)).toBe(true);
  });

  it('derives the review state from the boolean marker when status is absent', () => {
    expect(submissionStatus(undefined)).toBe('draft');
    expect(submissionStatus({ week_start: MON, submitted: true, submitted_at: 'x' })).toBe(
      'submitted',
    );
    expect(
      submissionStatus({
        week_start: MON,
        submitted: false,
        submitted_at: null,
        status: 'returned',
      }),
    ).toBe('returned');
  });
});

describe('cellKeyOf', () => {
  it('keeps the project cell and the PTO cell of one task and day apart', () => {
    expect(cellKeyOf({ taskId: 't1', category: 'task' }, '2026-06-15')).not.toBe(
      cellKeyOf({ taskId: 't1', category: 'pto' }, '2026-06-15'),
    );
    expect(cellKeyOf({ taskId: 't1' }, '2026-06-15')).toBe('t1|2026-06-15');
  });
});

describe('task-less non-project time (#5243)', () => {
  const taskless = (over: Partial<WeeklyEntry>): WeeklyEntry =>
    entry({
      task: null,
      task_short_id: null,
      task_name: null,
      project: null,
      project_code: null,
      project_name: null,
      category: 'pto',
      ...over,
    });

  it('builds one task-less row per category, named for the category', () => {
    const rows = buildRows([
      taskless({ id: 'p1', entry_date: '2026-06-15', minutes: 480 }),
      taskless({ id: 'p2', entry_date: '2026-06-16', minutes: 240 }),
      taskless({ id: 'a1', entry_date: '2026-06-15', minutes: 60, category: 'admin' }),
    ]);
    expect(rows.map(rowKeyOf)).toEqual(['pto:', 'admin:']);
    expect(rows[0]).toMatchObject({
      taskId: TASKLESS_TASK_ID,
      taskName: 'Paid time off',
      projectName: '',
    });
    expect(isTasklessRow(rows[0])).toBe(true);
    expect(groupRows(rows).nonProject).toHaveLength(2);
    expect(rowTotalMinutes(rows[0])).toBe(720);
  });

  it('keeps a task-less row apart from a legacy PTO row on a task', () => {
    const rows = buildRows([taskless({ id: 'p1' }), entry({ id: 'p2', category: 'pto' })]);
    expect(rows.map(rowKeyOf)).toEqual(['pto:', 'pto:task-a']);
    expect(isTasklessRow(rows[1])).toBe(false);
  });

  it('keys a task-less entry on the empty task id in by_cell, as the server does', () => {
    const totals = computeTotals(
      [taskless({ entry_date: '2026-06-15', minutes: 90 })],
      '2026-06-15',
    );
    expect(totals.by_cell).toEqual({ '|2026-06-15': 90 });
  });

  it('nonProjectRowMeta is a task-less row of the category', () => {
    expect(nonProjectRowMeta('training')).toMatchObject({
      taskId: '',
      category: 'training',
      taskName: 'Training',
    });
    expect(isTasklessRow(nonProjectRowMeta('training'))).toBe(true);
  });
});

describe('buildRows citation (#3888)', () => {
  it('labels the row with the qualified id when the server sends one', () => {
    expect(buildRows([entry({ task_qualified_id: 'RIV-T-1' })])[0].taskShortId).toBe('RIV-T-1');
  });

  it('falls back to the raw short id, then to empty', () => {
    expect(buildRows([entry({ task_qualified_id: null })])[0].taskShortId).toBe('RIV-1');
    expect(buildRows([entry({ task_qualified_id: '' })])[0].taskShortId).toBe('RIV-1');
    expect(
      buildRows([entry({ task_qualified_id: null, task_short_id: null })])[0].taskShortId,
    ).toBe('');
  });
});
