/**
 * Resource utilization view utilities.
 *
 * Design decisions (CLAUDE.md rules 91-100):
 *   - Cell display: load % bars, not task bars
 *   - Capacity baseline: resource.calendar.hours_per_day (calendar-driven)
 *   - Default range: rolling ±4 weeks from today, Monday-aligned
 *   - Color thresholds: green <85%, amber 85-100%, red >100%
 */
import type { ResourceKind } from '@/api/types';

// ---------------------------------------------------------------------------
// API response types — allocation timeline (issue #85, ADR-0031)
// ---------------------------------------------------------------------------

export interface AllocationTask {
  /** TaskResource UUID — used for PATCH /task-resources/:id/ */
  assignment_id: string;
  id: string;
  name: string;
  /**
   * ISO date or null when task has no CPM dates yet (unscheduled). Since
   * ADR-0132, this is an in-progress task's *remaining-work* window — it
   * narrows toward `early_finish` as `percent_complete` rises. Prefer
   * {@link taskSpanStart} (which reads `scheduled_start`, ADR-0752) for
   * anything that renders or measures the task's span; this field stays
   * useful for "does this task have CPM dates at all" checks.
   */
  early_start: string | null;
  early_finish: string | null;
  /**
   * ISO date or null — the task's SPAN start (ADR-0752, #2677). Null until
   * the next recalculation after upgrade, or when the task has no CPM dates
   * yet; callers fall back to `early_start` via {@link taskSpanStart} rather
   * than reading this field directly.
   */
  scheduled_start: string | null;
  /** Decimal string, e.g. "0.50" */
  units: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'ON_HOLD' | 'COMPLETE';
}

/**
 * The task's SPAN start (ADR-0752): `scheduled_start`, falling back to
 * `early_start` when the task has not been recalculated since the field was
 * added (or has no CPM dates at all). Every consumer that renders or measures
 * a task's allocation bar reads this instead of `early_start` directly, so
 * reporting progress on an in-progress task never shrinks or drops the bar
 * (#2677 — the same defect fixed for the utilization heat map in #2623).
 */
export function taskSpanStart(task: AllocationTask): string | null {
  return task.scheduled_start ?? task.early_start;
}

/**
 * Which stored fact a published `max_units` came from (ADR-1686): this project's roster
 * override, the resource's own capacity, or full time assumed because neither exists.
 * An open enum on the wire: a later server may send a value not listed here, so never
 * switch on it exhaustively.
 */
export type CapacitySource =
  | 'project_override'
  | 'resource_default'
  | 'assumed_full_time'
  | 'member_availability';

/** A run of days with one capacity; a null bound is open. Consecutive, covering all dates. */
export interface CapacityPeriod {
  start: string | null;
  end: string | null;
  /** Decimal string, e.g. "0.80" */
  max_units: string;
  max_units_source: CapacitySource;
}

export interface AllocationResource {
  resource_kind?: ResourceKind;
  id: string;
  name: string;
  /** Decimal string, e.g. "1.00". The lowest capacity on any day of the window. */
  max_units: string;
  /** Optional: older servers omit it. */
  max_units_source?: CapacitySource;
  /** Capacity day by day (#5113). Read it through {@link capacityOn}. Older servers omit it. */
  capacity_periods?: CapacityPeriod[];
  tasks: AllocationTask[];
}

export interface AllocationResponse {
  project_id: string;
  window_start: string;
  window_end: string;
  resources: AllocationResource[];
  /**
   * Resources in scope on the server, before the assignment cap (ADR-1118).
   * Equals `resources.length` unless `truncated` is true.
   */
  resource_count: number;
  /**
   * True when the server's assignment cap dropped whole resources from
   * `resources`. The cut always falls on a resource boundary, so every resource
   * present carries all of its in-window spans and the client-side
   * overallocation verdict (ADR-0031) stays exact for it — what is missing is
   * entire people, which {@link AllocationTruncationNotice} must surface.
   */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// API response types — utilization grid (mirrors utilization.py JSON contract)
// ---------------------------------------------------------------------------

export interface UtilizationDayEntry {
  hours: number;
  /**
   * The denominator of `load_pct`: hours_per_day × the capacity in effect that day.
   * Prefer {@link dayCapacityHours}. Optional: older servers omit it.
   */
  capacity_hours?: number;
  tasks: string[]; // task UUIDs
  /**
   * Server-owned load verdict (#989 / API-first #986): the API now computes the
   * per-day load% (hours / capacity × 100), the on-track/at-risk/critical band, and
   * the overallocated flag (load_pct > 100). The grid renders these instead of
   * re-deriving them from raw hours, so a headless/MCP client reads the same verdict.
   * `load_health` is that band in the API's health vocabulary (`on_track`…); map it to
   * a presentation token with `loadColorFromHealth`. The server also still sends the
   * deprecated hyphenated `load_band` (#4478), which the client does not read.
   */
  load_pct: number;
  load_health?: LoadHealth;
  overallocated: boolean;
  /** The day's hours include a full-time estimate for an open task whose assignee has no resource assignment of theirs (#4936). */
  includes_estimate?: boolean;
}

export interface UtilizationResource {
  resource_kind?: ResourceKind;
  resource_id: string;
  resource_name: string;
  /** Decimal string, e.g. "1.00" */
  max_units: string;
  /** Optional: older servers omit it. */
  max_units_source?: CapacitySource;
  /** Effective working hours per day after calendar resolution (e.g. 6.0 for part-time). */
  hours_per_day: number;
  calendar_id: string | null;
  calendar_differs_from_project: boolean;
  /** Server-owned: true when any day in the window exceeds 100% load (#989). */
  overallocated: boolean;
  /** Any day in `days` includes a bare-assignee estimate. */
  includes_estimate?: boolean;
  /** Sparse map: only days with load > 0 are present. Key = "YYYY-MM-DD" */
  days: Record<string, UtilizationDayEntry>;
}

export interface UtilizationResponse {
  project_id: string;
  window: { start: string; end: string };
  resources: UtilizationResource[];
  unassigned_task_count: number;
  /** Open tasks in the window loading their assignee as a full-time estimate (#4936). */
  estimated_task_count?: number;
  /** Open tasks whose assignee has no resource assignment and no linked resource: no load. */
  unlinked_assignee_task_count?: number;
}

// ---------------------------------------------------------------------------
// Date helpers — all UTC to avoid DST shifts
// ---------------------------------------------------------------------------

/** Parse an ISO date string ("YYYY-MM-DD") to a UTC midnight Date. */
export function parseUTCDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Format a UTC Date to an ISO date string ("YYYY-MM-DD"). */
export function formatISODate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Return a new Date offset by `n` days (positive or negative). */
export function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86_400_000);
}

/** Return the Monday of the ISO week containing `d`. */
export function isoWeekMonday(d: Date): Date {
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon, …, 6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  return addDays(d, offset);
}

/** Return the Sunday of the ISO week containing `d`. */
export function isoWeekSunday(d: Date): Date {
  return addDays(isoWeekMonday(d), 6);
}

/**
 * Generate an array of ISO date strings for every day in [start, end] inclusive.
 * Both inputs are ISO strings.
 */
export function dateRange(startIso: string, endIso: string): string[] {
  const result: string[] = [];
  let cur = parseUTCDate(startIso);
  const end = parseUTCDate(endIso);
  while (cur <= end) {
    result.push(formatISODate(cur));
    cur = addDays(cur, 1);
  }
  return result;
}

/**
 * Group an array of ISO date strings into ISO weeks.
 * Returns an array of week objects, each containing their Monday ISO string
 * and the 7 day ISO strings for that week (Mon–Sun).
 */
export function groupByWeek(days: string[]): Array<{ weekStart: string; days: string[] }> {
  const weeks: Map<string, string[]> = new Map();
  for (const iso of days) {
    const monday = formatISODate(isoWeekMonday(parseUTCDate(iso)));
    if (!weeks.has(monday)) weeks.set(monday, []);
    weeks.get(monday)!.push(iso);
  }
  return Array.from(weeks.entries()).map(([weekStart, ds]) => ({ weekStart, days: ds }));
}

// ---------------------------------------------------------------------------
// Default window helpers
// ---------------------------------------------------------------------------

/** Rolling default: Monday of (today − 4 weeks) → Sunday of (today + 4 weeks). */
export function defaultWindow(): { start: string; end: string } {
  const today = new Date();
  const todayUTC = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  const start = isoWeekMonday(addDays(todayUTC, -28));
  const end = isoWeekSunday(addDays(todayUTC, 28));
  return { start: formatISODate(start), end: formatISODate(end) };
}

/**
 * "Fit to project" window: project start_date → max(task.early_finish) across all
 * resources. Pass the UtilizationResponse to compute the outer bounds.
 */
export function fitToProjectWindow(
  projectStartDate: string,
  data: UtilizationResponse,
): { start: string; end: string } {
  let maxEnd = projectStartDate;
  for (const resource of data.resources) {
    for (const iso of Object.keys(resource.days)) {
      if (iso > maxEnd) maxEnd = iso;
    }
  }
  // Align to full ISO weeks
  const start = formatISODate(isoWeekMonday(parseUTCDate(projectStartDate)));
  const end = formatISODate(isoWeekSunday(parseUTCDate(maxEnd)));
  return { start, end };
}

// ---------------------------------------------------------------------------
// Load % and color
// ---------------------------------------------------------------------------

/** Presentation token keyed to the `semantic-*` color classes below. */
export type LoadColor = 'on-track' | 'at-risk' | 'critical';

/** The server's per-day load band, in the API's one health vocabulary (`ThreeLevelBandEnum`). */
export type LoadHealth = 'on_track' | 'at_risk' | 'critical';

const LOAD_COLOR_BY_HEALTH: Record<LoadHealth, LoadColor> = {
  on_track: 'on-track',
  at_risk: 'at-risk',
  critical: 'critical',
};

/**
 * Map the server's `load_health` wire value to the `LoadColor` token the grid
 * styles with. The wire speaks snake_case like every other health band; the
 * hyphenated spelling is a client presentation detail and stays here (#4478).
 */
export function loadColorFromHealth(health: LoadHealth | undefined, loadPct = 0): LoadColor {
  // The band enum is open, and an older API pod mid-rolling-upgrade sends only
  // the deprecated `load_band`; fall back to the same rule the server applies.
  return (health && LOAD_COLOR_BY_HEALTH[health]) || loadColor(loadPct);
}

/**
 * Capacity in hours/day = hours_per_day × max_units (rule 92).
 * E.g. 8 h/day × 0.5 units = 4 h/day capacity.
 */
export function capacityHours(hoursPerDay: number, maxUnits: number): number {
  return hoursPerDay * maxUnits;
}

/**
 * One day's capacity in hours: the server's own denominator, or hours_per_day × max_units
 * from a server that predates it. The row's `max_units` is the lowest day of the window, so
 * deriving from it is wrong on a day outside a dated availability baseline (#5113).
 */
export function dayCapacityHours(
  entry: UtilizationDayEntry | undefined,
  hoursPerDay: number,
  maxUnits: number,
): number {
  return entry?.capacity_hours ?? capacityHours(hoursPerDay, maxUnits);
}

/** What {@link capacityOn} reads; every allocation row satisfies it. */
export type ResourceCapacity = Pick<AllocationResource, 'max_units' | 'capacity_periods'>;

/** A resource's capacity on one ISO day, as a decimal fraction of full time. */
export function capacityOn(resource: ResourceCapacity, iso: string): number {
  // ISO dates compare correctly as strings.
  const period = resource.capacity_periods?.find(
    (p) => (p.start === null || p.start <= iso) && (p.end === null || iso <= p.end),
  );
  return Number.parseFloat(period?.max_units ?? resource.max_units);
}

/** The lowest capacity across a task's span, or the window's lowest when it has no dates. */
export function capacityForTask(resource: ResourceCapacity, task: AllocationTask): number {
  const start = taskSpanStart(task);
  const end = task.early_finish;
  if (!start || !end || !resource.capacity_periods?.length) {
    return Number.parseFloat(resource.max_units);
  }
  return Math.min(
    ...resource.capacity_periods
      .filter((p) => (p.start === null || p.start <= end) && (p.end === null || start <= p.end))
      .map((p) => Number.parseFloat(p.max_units)),
  );
}

/**
 * Compute load percentage: `hours / capacity * 100`.
 * Returns 0 when capacity is 0 (guard against division by zero).
 */
export function loadPercent(hours: number, capacity: number): number {
  if (capacity <= 0) return 0;
  return (hours / capacity) * 100;
}

/**
 * Color threshold (rule 91):
 *   < 85%   → 'on-track'  (green)
 *   85–100% → 'at-risk'   (amber)
 *   > 100%  → 'critical'  (red)
 */
export function loadColor(pct: number): LoadColor {
  if (pct > 100) return 'critical';
  if (pct >= 85) return 'at-risk';
  return 'on-track';
}

/**
 * Tailwind class for the filled bar, keyed by LoadColor.
 * Uses semantic tokens so dark-mode overrides apply automatically.
 */
export const LOAD_BAR_CLASS: Record<LoadColor, string> = {
  'on-track': 'bg-semantic-on-track',
  'at-risk': 'bg-semantic-at-risk',
  critical: 'bg-semantic-critical',
};

export const LOAD_TEXT_CLASS: Record<LoadColor, string> = {
  'on-track': 'text-semantic-on-track',
  'at-risk': 'text-semantic-at-risk',
  critical: 'text-semantic-critical',
};

// ---------------------------------------------------------------------------
// Column header formatting
// ---------------------------------------------------------------------------

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Format a week-start Monday as "Mon 2 Mar" (rule 97). */
// date_format exception: a column-axis label sized to the heatmap cell.
export function formatWeekHeader(mondayIso: string): string {
  const d = parseUTCDate(mondayIso);
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_ABBR[d.getUTCMonth()]}`;
}

/** Format a day ISO string as "2" (day of month only, for day cells). */
export function formatDayCell(iso: string): string {
  return String(parseUTCDate(iso).getUTCDate());
}

/** Return true if the ISO date string falls on Saturday or Sunday. */
export function isWeekend(iso: string): boolean {
  const dow = parseUTCDate(iso).getUTCDay();
  return dow === 0 || dow === 6;
}

/** Return today's ISO date string ("YYYY-MM-DD"). */
export function todayISO(): string {
  const today = new Date();
  return formatISODate(new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())));
}

/**
 * "Fit to project" window derived from an AllocationResponse.
 * Expands to cover the earliest task SPAN start (scheduled_start, ADR-0752,
 * falling back to early_start) and latest early_finish across all scheduled
 * task spans, aligned to ISO week boundaries.
 */
export function fitToAllocationWindow(
  projectStartDate: string,
  data: AllocationResponse,
): { start: string; end: string } {
  let minStart = projectStartDate;
  let maxEnd = projectStartDate;
  for (const resource of data.resources) {
    for (const task of resource.tasks) {
      const spanStart = taskSpanStart(task);
      if (spanStart && spanStart < minStart) minStart = spanStart;
      if (task.early_finish && task.early_finish > maxEnd) maxEnd = task.early_finish;
    }
  }
  return {
    start: formatISODate(isoWeekMonday(parseUTCDate(minStart))),
    end: formatISODate(isoWeekSunday(parseUTCDate(maxEnd))),
  };
}

/**
 * Client-side overallocation detection (ADR-0031).
 *
 * For a single resource, walks all scheduled spans and builds a day-by-day
 * unit sum map. Any task whose date range overlaps a day where the sum exceeds
 * the capacity in effect that day ({@link capacityOn}) is flagged as overallocated.
 *
 * Returns a Set of assignment_ids that are overallocated on at least one day.
 * Calendar-aware exclusion of non-working days is deferred to a follow-up.
 */
/** Return the ISO week number (1–53) for a UTC Date. */
export function isoWeekNumber(d: Date): number {
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const startOfWeek1 = new Date(jan4.getTime() - ((jan4.getUTCDay() || 7) - 1) * 86400000);
  return Math.floor((d.getTime() - startOfWeek1.getTime()) / (7 * 86400000)) + 1;
}

/**
 * Returns a compact week range string for the overallocated period.
 * e.g. "W17" (single week) or "W17–W20" (multi-week).
 * Returns null when the resource has no overallocation.
 */
export function detectOverallocationWeekRange(
  tasks: AllocationTask[],
  resource: ResourceCapacity,
): string | null {
  const dayUnits: Map<string, number> = new Map();
  for (const task of tasks) {
    const spanStart = taskSpanStart(task);
    if (!spanStart || !task.early_finish) continue;
    const units = Number.parseFloat(task.units);
    let cur = parseUTCDate(spanStart);
    const end = parseUTCDate(task.early_finish);
    while (cur <= end) {
      const iso = formatISODate(cur);
      dayUnits.set(iso, (dayUnits.get(iso) ?? 0) + units);
      cur = addDays(cur, 1);
    }
  }

  const overWeeks = new Set<number>();
  for (const [iso, units] of dayUnits) {
    if (units > capacityOn(resource, iso)) overWeeks.add(isoWeekNumber(parseUTCDate(iso)));
  }

  if (overWeeks.size === 0) return null;
  const sorted = [...overWeeks].sort((a, b) => a - b);
  const first = sorted[0];
  const last = sorted.at(-1);
  return first === last ? `W${first}` : `W${first}–W${last}`;
}

export function detectOverallocatedAssignments(
  tasks: AllocationTask[],
  resource: ResourceCapacity,
): Set<string> {
  // Build day → total units map across all scheduled tasks
  const dayUnits: Map<string, number> = new Map();
  for (const task of tasks) {
    const spanStart = taskSpanStart(task);
    if (!spanStart || !task.early_finish) continue;
    const units = Number.parseFloat(task.units);
    let cur = parseUTCDate(spanStart);
    const end = parseUTCDate(task.early_finish);
    while (cur <= end) {
      const iso = formatISODate(cur);
      dayUnits.set(iso, (dayUnits.get(iso) ?? 0) + units);
      cur = addDays(cur, 1);
    }
  }

  // Flag tasks that touch any overloaded day
  const overloaded = new Set<string>();
  for (const task of tasks) {
    const spanStart = taskSpanStart(task);
    if (!spanStart || !task.early_finish) continue;
    let cur = parseUTCDate(spanStart);
    const end = parseUTCDate(task.early_finish);
    while (cur <= end) {
      const iso = formatISODate(cur);
      if ((dayUnits.get(iso) ?? 0) > capacityOn(resource, iso)) {
        overloaded.add(task.assignment_id);
        break;
      }
      cur = addDays(cur, 1);
    }
  }
  return overloaded;
}

// ---------------------------------------------------------------------------
// Partial-allocation hatch overlay (issue #1914)
// ---------------------------------------------------------------------------

/**
 * Diagonal-stripe overlay for a partial-allocation (<100%) fill on
 * `bg-brand-primary`. Mode-aware via the `--allocation-partial-stripe*`
 * custom properties defined in `globals.css` — a hardcoded `rgba(0,0,0,…)`
 * stripe doesn't adapt to the dark-mode surface (issue #1914, extends the
 * #1638 dark-mode contrast sweep). `size` selects the pitch/token pair:
 * `span` for the full-size AllocationSpan bar, `legend` for the smaller
 * timeline status-bar legend swatch in ResourceView.
 */
export function partialAllocationStripeStyle(size: 'span' | 'legend'): { backgroundImage: string } {
  if (size === 'span') {
    return {
      backgroundImage:
        'repeating-linear-gradient(45deg, transparent, transparent 4px, var(--allocation-partial-stripe) 4px, var(--allocation-partial-stripe) 8px)',
    };
  }
  return {
    backgroundImage:
      'repeating-linear-gradient(45deg, transparent, transparent 2px, var(--allocation-partial-stripe-legend) 2px, var(--allocation-partial-stripe-legend) 4px)',
  };
}
