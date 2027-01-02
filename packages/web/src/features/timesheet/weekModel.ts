/**
 * Pure model for the weekly timesheet grid (#1435, ADR-0224).
 *
 * Turns the flat `GET /me/time-entries/?start=&end=` payload into the row/column/cell
 * shape the grid renders — one row per task, seven day-columns (Mon..Sun), each cell the
 * *sum* of that `(task, date)`'s entries. Kept free of React / API imports so the grid's
 * layout math is unit-tested in isolation. Which cells are typed into lives here: a cell
 * with two or more entries, or one read from elsewhere, is listed instead (ADR-1810).
 */
import { OVER_DAILY_MINUTES } from '@/lib/parseHours';
import { fmtUtcRange } from '@/lib/formatUtcDate';
import type {
  DoubleCounted,
  ExternalTimeRow,
  ExternalTimeSummary,
  TimeEntryCategory,
  TimeEntryProvenance,
  TimesheetStatus,
} from '@/api/types';

export { OVER_DAILY_MINUTES };

/** One entry row from the weekly cross-project read (denormalized task/project labels). */
export interface WeeklyEntry extends TimeEntryProvenance {
  id: string;
  /** Null for non-project time recorded with no task (ADR-1495 §4 amendment); so are the labels. */
  task: string | null;
  task_short_id: string | null;
  /** Citable `PLAT-T-10` form (#3888); null on a non-project entry. */
  task_qualified_id?: string | null;
  task_name: string | null;
  project: string | null;
  project_code: string | null;
  project_name: string | null;
  minutes: number;
  entry_date: string;
  note: string;
  source: string;
  /** Absent on payloads that predate ADR-1495; read as `task`. */
  category?: TimeEntryCategory;
  server_version: number;
  created_at: string;
  /** Set on a read-only row from Jira (`source` is `jira`). Absent before 0.5. */
  external?: ExternalTimeRow | null;
}

export interface WeeklyTotals {
  by_day: Record<string, number>;
  by_cell: Record<string, number>;
  today_minutes: number;
  week_minutes: number;
}

/** The week's submission marker, folded into the weekly response (ADR-0224). */
export interface Submission {
  week_start: string;
  submitted: boolean;
  submitted_at: string | null;
  /** The review state (ADR-1495). Absent on a pre-0.5 payload: derive it with {@link submissionStatus}. */
  status?: TimesheetStatus;
  reviewer?: number | null;
  reviewed_at?: string | null;
  /** The reviewer's words when the week is `returned`; empty otherwise. */
  return_reason?: string;
}

/** The week's review state, falling back to the boolean marker for a payload without `status`. */
export function submissionStatus(sub: Submission | undefined): TimesheetStatus {
  if (sub === undefined) return 'draft';
  return sub.status ?? (sub.submitted ? 'submitted' : 'draft');
}

export interface WeeklyResponse {
  results: WeeklyEntry[];
  totals: WeeklyTotals;
  submission: Submission;
  /** Time read from Jira; null when it was never turned on, absent before 0.5. */
  external?: ExternalTimeSummary | null;
  double_counted?: DoubleCounted[] | null;
  /** The length at which the server cuts a stopped timer. Absent on a copy saved before 0.5. */
  timer_max_minutes?: number;
}

/** A single day column of the grid. */
export interface DayColumn {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** Mon..Sun index 0..6. */
  weekday: number;
  isWeekend: boolean;
  isToday: boolean;
  /** True when the column is after "today" — a day that hasn't happened yet, so it is not
   *  loggable (the server rejects a future `entry_date`). Drives the grid's inert cells. */
  isFuture: boolean;
}

/**
 * Today as a **local** ISO `YYYY-MM-DD`, built from local date components (not
 * `toISOString`, which is UTC). A time entry's day is the contributor's calendar day, so
 * "today" must follow the browser's timezone — a `toISOString().slice(0,10)` reads a
 * UTC-tomorrow date for a west-of-UTC user in the evening, which then defaults the log to
 * a future date the server rejects with 400 (#1926). Shared by every time-entry surface so
 * the timesheet grid, the quick-log default, and the rollup can never drift on "today".
 */
export function localTodayIso(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** The state of one `(task, date)` cell. */
export interface CellState {
  /** Summed minutes across this cell's entries (0 when none). */
  minutes: number;
  /** The entries backing this cell — 0, 1, or many. */
  entries: WeeklyEntry[];
  /**
   * The single entry's id when exactly one backs the cell (so an edit PATCHes / DELETEs
   * it directly); null for an empty cell (an edit CREATEs) or a multi-entry cell.
   */
  entryId: string | null;
  /**
   * Whether the cell is typed into. Not with two or more entries: one number cannot be
   * split back into them without destroying their notes and provenance (ADR-0224). Not
   * with a read-only one, from Jira. Either is listed instead (`cellOpensList`).
   */
  editable: boolean;
}

/** Whether a cell lists its entries instead of being typed into (ADR-1810 §1). */
export function cellOpensList(cell: CellState): boolean {
  return cell.entries.length > 1 || cell.entries.some((e) => e.read_only === true);
}

/** A grid row: one task, its labels, and its seven day-cells keyed by ISO date. */
export interface TimesheetRow {
  taskId: string;
  taskShortId: string;
  taskName: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  /** Non-project time (`pto`, `admin`, `training`); absent or `task` is project work. */
  category?: TimeEntryCategory;
  /**
   * A Jira issue matched to no task (`taskId` is `jira:<key>`). Nothing is typed into or
   * copied from the row: it is not a task an entry can be saved on.
   */
  external?: boolean;
  cells: Record<string, CellState>;
}

/** The label a non-project row wears in place of its project. */
export const NON_PROJECT_LABEL: Record<Exclude<TimeEntryCategory, 'task'>, string> = {
  pto: 'Paid time off',
  admin: 'Admin',
  training: 'Training',
};

/**
 * The `taskId` of a row of non-project time recorded with no task (ADR-1495 §4 amendment).
 * Its row key is then `"<category>:"`, so each category is one task-less row.
 */
export const TASKLESS_TASK_ID = '';

/** The non-project categories, in the order the add-row offers them. */
export const NON_PROJECT_CATEGORIES = ['pto', 'admin', 'training'] as const;

/** A non-project category: everything but `task`. */
export type NonProjectCategory = (typeof NON_PROJECT_CATEGORIES)[number];

/** Whether a row records its time with no task, so a create POSTs to `/me/time-entries/`. */
export function isTasklessRow(row: Pick<TimesheetRow, 'taskId' | 'category'>): boolean {
  return isNonProjectRow(row) && row.taskId === TASKLESS_TASK_ID;
}

/** The labels of a task-less non-project row, before it has any entries. */
export function nonProjectRowMeta(category: NonProjectCategory): Omit<TimesheetRow, 'cells'> {
  return {
    taskId: TASKLESS_TASK_ID,
    taskShortId: '',
    taskName: NON_PROJECT_LABEL[category],
    projectId: '',
    projectCode: '',
    projectName: '',
    category,
  };
}

/** Whether a row is non-project time (PTO, Admin, Training) — not costed to a project. */
export function isNonProjectRow(row: Pick<TimesheetRow, 'category'>): boolean {
  return row.category !== undefined && row.category !== 'task';
}

/**
 * A row's identity. A task is one row per category, so a task that carries both project
 * work and PTO this week renders two rows that do not share cells.
 */
export function rowKeyOf(row: Pick<TimesheetRow, 'taskId' | 'category'>): string {
  return isNonProjectRow(row) ? `${row.category}:${row.taskId}` : row.taskId;
}

/**
 * A cell's identity within a week: the row's key plus the date, so the project row and the
 * PTO row of one task never share an inline error or an in-flight create.
 */
export function cellKeyOf(row: Pick<TimesheetRow, 'taskId' | 'category'>, date: string): string {
  return `${rowKeyOf(row)}|${date}`;
}

/**
 * Split rows into the project group, the Non-project group, and the Jira issues that match no
 * task, each in its given order.
 */
export function groupRows(rows: TimesheetRow[]): {
  project: TimesheetRow[];
  nonProject: TimesheetRow[];
  jira: TimesheetRow[];
} {
  return {
    project: rows.filter((r) => !isNonProjectRow(r) && !r.external),
    nonProject: rows.filter((r) => isNonProjectRow(r)),
    jira: rows.filter((r) => r.external),
  };
}

/** A day total over this is flagged ◆ for a check (Pass 3), on top of the 8h amber text. */
export const OVER_FLAG_MINUTES = 10 * 60;

/** Whether a day total is over the 10h check flag. */
export function isOverFlag(minutes: number): boolean {
  return minutes > OVER_FLAG_MINUTES;
}

/** Add `n` days to an ISO `YYYY-MM-DD` date, timezone-safe (UTC arithmetic). */
export function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

/**
 * Human week-range label for the stepper — `"Jun 15 – 21, 2026"` within a month,
 * `"Jun 29 – Jul 5, 2026"` across a month boundary (month-first styles), in the user's
 * date format and UTC-pinned.
 */
export function formatWeekRange(mondayIso: string): string {
  const sundayIso = addDaysIso(mondayIso, 6);
  return fmtUtcRange(mondayIso, sundayIso);
}

/** The Monday of the ISO week containing `iso` (timezone-safe). */
export function mondayOf(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // getUTCDay: 0=Sun..6=Sat → convert to Mon=0..Sun=6.
  const monIndex = (dt.getUTCDay() + 6) % 7;
  return addDaysIso(iso, -monIndex);
}

/**
 * The seven day-columns Mon..Sun for the week starting `mondayIso`, flagging weekends and
 * today (`todayIso`, so callers inject a stable "now" — testable, no hidden clock).
 */
export function weekDays(mondayIso: string, todayIso: string): DayColumn[] {
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDaysIso(mondayIso, i);
    return {
      date,
      weekday: i,
      isWeekend: i >= 5,
      isToday: date === todayIso,
      // ISO `YYYY-MM-DD` strings order lexically, so a plain `>` is a correct date compare.
      isFuture: date > todayIso,
    };
  });
}

/**
 * Group the week's entries into one row per task, each with its seven summed day-cells.
 *
 * Rows are ordered by first appearance in `entries` (the server returns them ordered by
 * `entry_date, created_at`), giving a stable, predictable row order. A `(task, date)` cell
 * with ≥2 entries is marked non-editable per ADR-0224.
 */
export function buildRows(entries: WeeklyEntry[]): TimesheetRow[] {
  const rows = new Map<string, TimesheetRow>();
  for (const e of entries) {
    // A Jira issue with no task gets its own row, never the task-less one.
    const issue = e.task === null ? (e.external ?? null) : null;
    const taskId = issue ? `jira:${issue.key}` : (e.task ?? TASKLESS_TASK_ID);
    const rowKey = rowKeyOf({ taskId, category: e.category });
    let row = rows.get(rowKey);
    if (row === undefined) {
      row = {
        taskId,
        taskShortId: issue?.title ? issue.key : e.task_qualified_id || e.task_short_id || '',
        // A task-less row is named for its category ("Paid time off").
        taskName: issue
          ? issue.title || issue.key
          : (e.task_name ??
            (e.category !== undefined && e.category !== 'task'
              ? NON_PROJECT_LABEL[e.category]
              : '')),
        projectId: e.project ?? '',
        projectCode: e.project_code ?? '',
        projectName: issue ? 'Jira' : (e.project_name ?? ''),
        ...(e.category !== undefined && e.category !== 'task' ? { category: e.category } : {}),
        ...(issue ? { external: true } : {}),
        cells: {},
      };
      rows.set(rowKey, row);
    }
    const cell = row.cells[e.entry_date] ?? {
      minutes: 0,
      entries: [],
      entryId: null,
      editable: true,
    };
    cell.entries.push(e);
    cell.minutes += e.minutes;
    cell.entryId = cell.entries.length === 1 ? e.id : null;
    cell.editable = !cellOpensList(cell);
    row.cells[e.entry_date] = cell;
  }
  return Array.from(rows.values());
}

/** A task's row labels without its cells — what an assignment contributes to the grid. */
export type RowTaskMeta = Omit<TimesheetRow, 'cells'>;

/**
 * The full row set for the week: one row per task the contributor **logged against** this
 * week (from `entries`, in entry order) followed by one zero row per task they are
 * **assigned** (`assigned`, in My Work order) that has no entry yet.
 *
 * Why assignments are rows, not just add-row candidates (#4766): the grid is where a
 * contributor logs their first hours of the week. Deriving rows from entries alone meant a
 * user with assigned work and no entries yet saw an empty grid — "nothing here" — on the
 * exact visit the surface exists for. A task with no entries is a row of zeros, not an
 * absence; an empty grid then means "no assignments and nothing logged", which the page
 * states explicitly. `assigned` comes from the same `GET /me/work/` source My Work renders,
 * so the two surfaces cannot disagree about what the contributor is working on.
 */
export function buildWeekRows(entries: WeeklyEntry[], assigned: RowTaskMeta[]): TimesheetRow[] {
  const rows = buildRows(entries);
  const present = new Set(rows.map((r) => r.taskId));
  for (const meta of assigned) {
    if (present.has(meta.taskId)) continue;
    present.add(meta.taskId);
    rows.push({ ...meta, cells: {} });
  }
  return rows;
}

/** Read a cell's state for `(row, date)`, defaulting to an empty editable cell. */
export function cellAt(row: TimesheetRow, date: string): CellState {
  return row.cells[date] ?? { minutes: 0, entries: [], entryId: null, editable: true };
}

/** Total minutes logged on a row across the week. */
export function rowTotalMinutes(row: TimesheetRow): number {
  return Object.values(row.cells).reduce((sum, c) => sum + c.minutes, 0);
}

/** Per-day column totals across all rows, keyed by ISO date. */
export function dailyTotals(rows: TimesheetRow[], days: DayColumn[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const day of days) {
    totals[day.date] = rows.reduce((sum, row) => sum + cellAt(row, day.date).minutes, 0);
  }
  return totals;
}

/** Whole-week total minutes across all rows. */
export function weekTotalMinutes(rows: TimesheetRow[]): number {
  return rows.reduce((sum, row) => sum + rowTotalMinutes(row), 0);
}

/** Whether a day-total is at or over the 8h flag threshold (ADR-0224 amber cue). */
export function isOverDaily(minutes: number): boolean {
  return minutes > OVER_DAILY_MINUTES;
}

/**
 * Recompute the weekly `totals` from a `results` array — the same fold the server does
 * (`by_day`, `by_cell` keyed `"<taskId>|<iso>"`, `today`, `week`). Used to keep an
 * optimistic cache write consistent before the authoritative refetch reconciles it;
 * `todayIso` is injected so the client's "today" is explicit and testable.
 */
export function computeTotals(results: WeeklyEntry[], todayIso: string): WeeklyTotals {
  const by_day: Record<string, number> = {};
  const by_cell: Record<string, number> = {};
  let today_minutes = 0;
  let week_minutes = 0;
  for (const e of results) {
    by_day[e.entry_date] = (by_day[e.entry_date] ?? 0) + e.minutes;
    // The server's cell keys: a Jira issue with no task has its own, not the task-less one.
    const row = e.task ?? (e.external ? `jira:${e.external.key}` : TASKLESS_TASK_ID);
    const key = `${row}|${e.entry_date}`;
    by_cell[key] = (by_cell[key] ?? 0) + e.minutes;
    week_minutes += e.minutes;
    if (e.entry_date === todayIso) today_minutes += e.minutes;
  }
  return { by_day, by_cell, today_minutes, week_minutes };
}

/**
 * Row structure to seed from a previous week (#1950): one {@link RowTaskMeta} per task in
 * `prevEntries` whose {@link rowKeyOf} is not already a row (`presentRowKeys`), in first-appearance order.
 *
 * Deliberately returns labels only — never minutes. Copying last week's hours would
 * manufacture plausible-looking actuals nobody logged; a seeded row is a row of zeros the
 * contributor then fills, so the numbers stay their own.
 */
export function rowsToCopy(prevEntries: WeeklyEntry[], presentRowKeys: Set<string>): RowTaskMeta[] {
  return buildRows(prevEntries)
    .filter((r) => !r.external && !presentRowKeys.has(rowKeyOf(r)))
    .map(({ cells: _cells, ...meta }) => meta);
}

/**
 * Fill-across for one row (#1950): the first weekday cell holding hours is the source, and
 * every other weekday (Mon–Fri) that is empty, editable and not in the future receives the
 * same minutes. Returns the writes to perform — empty when there is no source or nothing to
 * fill. Never overwrites a non-empty cell, never touches weekends or future days (the
 * server rejects future-dated entries).
 */
export function fillAcrossWrites(
  row: TimesheetRow,
  days: DayColumn[],
): Array<{ date: string; minutes: number }> {
  if (row.external) return [];
  const weekdays = days.filter((d) => !d.isWeekend);
  const source = weekdays.find((d) => {
    const c = cellAt(row, d.date);
    return c.minutes > 0 && c.editable;
  });
  if (source === undefined) return [];
  const minutes = cellAt(row, source.date).minutes;
  return weekdays
    .filter((d) => {
      const c = cellAt(row, d.date);
      return c.minutes === 0 && c.editable && !d.isFuture;
    })
    .map((d) => ({ date: d.date, minutes }));
}
