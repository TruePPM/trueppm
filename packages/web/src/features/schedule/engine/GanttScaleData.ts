/**
 * Coordinate system for the TruePPM canvas Gantt renderer.
 *
 * This module owns the canonical date↔pixel mapping and zoom configuration.
 * It replaces @svar-ui/gantt-store's internal `_scales` object (private,
 * underscore-prefixed, no stable public API).
 *
 * All coordinate arithmetic uses UTC milliseconds — no local-timezone
 * wall-clock math. This makes the system DST-safe: a "day" is always
 * 86,400,000 ms in UTC even during spring-forward/fall-back transitions.
 */

// ---------------------------------------------------------------------------
// Zoom
// ---------------------------------------------------------------------------

export type ZoomLevel = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface ZoomConfig {
  /** Logical pixels per calendar day at this zoom level. */
  readonly pxPerDay: number;
  /** Major header row: the unit label shown above the minor row. */
  readonly majorUnit: 'month' | 'quarter' | 'year';
  /** Format a Date to a major header label (e.g. "Apr 2026"). */
  readonly majorFormat: (date: Date) => string;
  /** Minor header row: the finer-grain tick unit. */
  readonly minorUnit: 'day' | 'week' | 'month' | 'quarter' | 'year';
  /** Format a Date to a minor header label (e.g. "14" or "W15"). */
  readonly minorFormat: (date: Date) => string;
  /**
   * Logical px per minor cell at which pinch-zoom demotes to the next
   * coarser ZoomLevel.
   */
  readonly minCellWidth: number;
  /**
   * Logical px per minor cell at which pinch-zoom promotes to the next
   * finer ZoomLevel.
   */
  readonly maxCellWidth: number;
}

/** Intl formatters — created once, reused across renders. */
/* eslint-disable no-restricted-properties -- timescale axis cells show a month, day number or year alone, never a day-ordered date */
const FMT_MONTH_YEAR = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const FMT_MONTH = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  timeZone: 'UTC',
});
const FMT_DAY = new Intl.DateTimeFormat('en-US', {
  day: 'numeric',
  timeZone: 'UTC',
});
const FMT_YEAR = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  timeZone: 'UTC',
});
const FMT_QUARTER_YEAR = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  timeZone: 'UTC',
});

/* eslint-enable no-restricted-properties */

function quarterLabel(date: Date): string {
  const q = Math.floor(date.getUTCMonth() / 3) + 1;
  return `Q${q} ${FMT_QUARTER_YEAR.format(date)}`;
}

// ---------------------------------------------------------------------------
// Fiscal quarters (#755)
// ---------------------------------------------------------------------------

/**
 * How the timeline labels quarters and years.
 *
 * - `calendar` — Q1 = Jan–Mar, year = calendar year (the historical behaviour).
 * - `fiscal` — quarters and years follow the workspace `fiscal_year_start`
 *   month, so a workspace whose fiscal year starts in April shows Q1 = Apr–Jun.
 */
export type QuarterMode = 'fiscal' | 'calendar';

/** Quarter-tier config threaded into the header renderer. `startMonth` is 1–12. */
export interface FiscalConfig {
  readonly startMonth: number;
  readonly mode: QuarterMode;
}

/**
 * The project's non-working time, as the renderer shades it (#1498). `mask` is the
 * AND-composed weekly pattern with the server's convention (`bit = 1 << pythonWeekday`,
 * Mon = 1 … Sun = 64); `exceptions` are inclusive ISO date ranges (holidays and
 * shutdowns) that block a day regardless of the mask.
 */
export interface WorkingTimeConfig {
  readonly mask: number;
  readonly exceptions: readonly { readonly start: string; readonly end: string }[];
}

/** Mon–Fri, no exceptions — what the renderer shades until a calendar is loaded. */
export const MON_FRI_WORKING_TIME: WorkingTimeConfig = { mask: 31, exceptions: [] };

/** Default = plain calendar quarters; the engine swaps it via `setFiscalConfig`. */
export const CALENDAR_QUARTERS: FiscalConfig = { startMonth: 1, mode: 'calendar' };

/**
 * Resolve the fiscal quarter (1–4) and fiscal-year *label number* for a date,
 * given the fiscal-year start month (1–12).
 *
 * Fiscal years are labelled by the calendar year in which they **end** (the
 * common US/UK convention): a fiscal year that starts in April 2026 runs to
 * March 2027 and is "FY27". A January start is just the calendar year (it
 * begins and ends in the same one).
 */
export function fiscalQuarter(
  date: Date,
  startMonth: number,
): { quarter: number; fiscalYear: number } {
  const month0 = date.getUTCMonth();
  const startMonth0 = startMonth - 1;
  const monthsSinceStart = (month0 - startMonth0 + 12) % 12;
  const quarter = Math.floor(monthsSinceStart / 3) + 1;
  const fyStartYear = month0 >= startMonth0 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  const fiscalYear = startMonth0 === 0 ? fyStartYear : fyStartYear + 1;
  return { quarter, fiscalYear };
}

/** Two-digit fiscal-year suffix, e.g. 2027 → "27", 2007 → "07". */
function fyy(fiscalYear: number): string {
  return String(((fiscalYear % 100) + 100) % 100).padStart(2, '0');
}

/** Minor-row quarter label in fiscal mode, e.g. "Q1 FY27". */
export function fiscalQuarterLabel(date: Date, startMonth: number): string {
  const { quarter, fiscalYear } = fiscalQuarter(date, startMonth);
  return `Q${quarter} FY${fyy(fiscalYear)}`;
}

/** Major/minor-row year label in fiscal mode, e.g. "FY27". */
export function fiscalYearLabel(date: Date, startMonth: number): string {
  const { fiscalYear } = fiscalQuarter(date, startMonth);
  return `FY${fyy(fiscalYear)}`;
}

/** Stable grouping key for a fiscal quarter cell (boundary detection). */
export function fiscalQuarterKey(date: Date, startMonth: number): string {
  const { quarter, fiscalYear } = fiscalQuarter(date, startMonth);
  return `FY${fiscalYear}-Q${quarter}`;
}

/** Stable grouping key for a fiscal year cell (boundary detection). */
export function fiscalYearKey(date: Date, startMonth: number): string {
  return `FY${fiscalQuarter(date, startMonth).fiscalYear}`;
}

function weekLabel(date: Date): string {
  // ISO week number: days since nearest Thursday's week
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `W${weekNo}`;
}

export const ZOOM_CONFIGS: Record<ZoomLevel, ZoomConfig> = {
  day: {
    pxPerDay: 40,
    majorUnit: 'month',
    majorFormat: (d) => FMT_MONTH_YEAR.format(d),
    minorUnit: 'day',
    minorFormat: (d) => FMT_DAY.format(d),
    minCellWidth: 20,
    maxCellWidth: 120,
  },
  week: {
    pxPerDay: 12,
    majorUnit: 'month',
    majorFormat: (d) => FMT_MONTH_YEAR.format(d),
    minorUnit: 'week',
    minorFormat: (d) => weekLabel(d),
    minCellWidth: 40,
    maxCellWidth: 200,
  },
  month: {
    pxPerDay: 3,
    majorUnit: 'year',
    majorFormat: (d) => FMT_YEAR.format(d),
    minorUnit: 'month',
    minorFormat: (d) => FMT_MONTH.format(d),
    minCellWidth: 40,
    maxCellWidth: 200,
  },
  quarter: {
    pxPerDay: 0.8,
    majorUnit: 'year',
    majorFormat: (d) => FMT_YEAR.format(d),
    minorUnit: 'quarter',
    minorFormat: (d) => quarterLabel(d),
    minCellWidth: 60,
    maxCellWidth: 300,
  },
  year: {
    pxPerDay: 0.2,
    majorUnit: 'year',
    majorFormat: (d) => FMT_YEAR.format(d),
    minorUnit: 'year',
    minorFormat: (d) => FMT_YEAR.format(d),
    minCellWidth: 60,
    maxCellWidth: 400,
  },
};

// ---------------------------------------------------------------------------
// Continuous zoom (#351)
// ---------------------------------------------------------------------------

const _ALL_TIER_PX = Object.values(ZOOM_CONFIGS).map((c) => c.pxPerDay);

/**
 * Minimum px/day the continuous zoom clamps to — the coarsest named tier
 * (year ≈ 0.2). Read from ZOOM_CONFIGS so it tracks any config change (#351).
 */
export const MIN_PX_PER_DAY = Math.min(..._ALL_TIER_PX);

/**
 * Maximum px/day the continuous zoom clamps to — the finest named tier
 * (day = 40). Read from ZOOM_CONFIGS so it tracks any config change (#351).
 */
export const MAX_PX_PER_DAY = Math.max(..._ALL_TIER_PX);

/** Geometric step factor for +/- buttons and keyboard zoom (rule 126). */
export const ZOOM_STEP_FACTOR = 1.5;

/** Fine factor per wheel notch for cursor-anchored zoom (rule 126). */
export const ZOOM_WHEEL_FACTOR = 1.1;

/** Clamp a px/day value to the [MIN, MAX] continuous-zoom band (rule 126). */
export function clampPxPerDay(pxPerDay: number): number {
  return Math.min(MAX_PX_PER_DAY, Math.max(MIN_PX_PER_DAY, pxPerDay));
}

/**
 * Derive the discrete `ZoomLevel` tier label for a continuous px/day value.
 *
 * `pxPerDay` is the source of truth for the continuous zoom (#351); the discrete
 * `ZoomLevel` survives as a *derived* label that existing consumers read
 * (header formatting via the scale builder, QuarterModeControl gating). A px/day
 * value lands in the named tier whose band contains it. Band boundaries are the
 * geometric midpoints `sqrt(a·b)` between adjacent named-tier `pxPerDay` values,
 * so the mapping is symmetric in log space (matching the geometric step the
 * controls use) and each named config maps back to its own tier exactly.
 */
export function deriveTier(pxPerDay: number): ZoomLevel {
  // Named tiers ordered finest → coarsest by pxPerDay.
  const order: ZoomLevel[] = ['day', 'week', 'month', 'quarter', 'year'];
  // Walk coarse → fine; a value below the geometric midpoint between a tier and
  // the next-finer one belongs to the coarser tier.
  for (let i = order.length - 1; i > 0; i--) {
    const coarse = ZOOM_CONFIGS[order[i]].pxPerDay;
    const finer = ZOOM_CONFIGS[order[i - 1]].pxPerDay;
    const midpoint = Math.sqrt(coarse * finer);
    if (pxPerDay < midpoint) return order[i];
  }
  return 'day';
}

/**
 * Emphasized/de-emphasized header tier pair for a continuous `pxPerDay` value.
 *
 * The two-row date header reads the continuous scale, not the discrete
 * `ZoomLevel`, so emphasis swaps smoothly as the user pinch / Ctrl-wheel zooms
 * between named tiers (#351, rule 127). Each band is `[minPxPerDay, …)` —
 * inclusive lower bound, open upper bound — scanned high → low.
 */
/**
 * A unit the two-tier timescale header can draw a cell for.
 *
 * Declared here rather than in `GanttRenderer` so `timescaleLabels` can key its
 * ladders on it without importing the renderer, which imports this module.
 */
export type HeaderUnit = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface HeaderTier {
  /** Inclusive lower bound in logical px/day. */
  readonly minPxPerDay: number;
  /** Emphasized (top-row) unit. */
  readonly primary: 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';
  /** De-emphasized (bottom-row) unit. `null` = no secondary row (year cap). */
  readonly secondary: 'day' | 'week' | 'month' | 'quarter' | 'year' | null;
}

/**
 * Auto-tier thresholds (#351, rule 127). The first tier whose `minPxPerDay` is
 * ≤ the current scale wins:
 *
 *   ≥80     Hour / Day
 *   24–80   Day / Week
 *   8–24    Week / Month
 *   0.7–8   Quarter / Month
 *   <0.7    Year / (none)
 *
 * 🟡 DEFERRED: the 'hour' minor tick unit is not implemented in the scale
 * builder / header renderer. Above 80 px/day the header therefore renders the
 * Day/Week pair (`headerUnitsForPxPerDay` caps the top tier at Day) until an
 * hour unit is added. The Day↔Year continuum is fully implemented.
 */
export const HEADER_TIERS: readonly HeaderTier[] = [
  { minPxPerDay: 80, primary: 'hour', secondary: 'day' },
  { minPxPerDay: 24, primary: 'day', secondary: 'week' },
  { minPxPerDay: 8, primary: 'week', secondary: 'month' },
  // One band, not two (#4050 A5). It used to be `month/quarter` above 2.5 and
  // `quarter/year` below it, and BOTH printed the year twice in two different
  // shapes: "Apr 2026" over "Q2 2026", then "Q2 FY26" over "FY26" — the second
  // of which is the collision the hosted demo lands on. Carrying the year in
  // the quarter cell itself (`FY26 · Q2`, see `quarterFullLabel`) frees the
  // lower tier for months, so the pair reads coarse-over-fine with each fact
  // stated once.
  { minPxPerDay: 0.7, primary: 'quarter', secondary: 'month' },
  { minPxPerDay: 0, primary: 'year', secondary: null },
];

/** Resolve the raw auto-tier for a continuous px/day value (rule 127). */
export function headerTierForPxPerDay(pxPerDay: number): HeaderTier {
  for (const tier of HEADER_TIERS) {
    if (pxPerDay >= tier.minPxPerDay) return tier;
  }
  // HEADER_TIERS' last band has minPxPerDay 0, so this is unreachable for any
  // finite positive scale; TS needs a guaranteed return.
  return HEADER_TIERS[HEADER_TIERS.length - 1];
}

/**
 * Concrete (major, minor) header units the renderer can draw for a px/day value.
 *
 * Differs from {@link headerTierForPxPerDay} only by capping the unimplemented
 * 'hour' top tier at 'day' (see HEADER_TIERS deferred note). Returns units the
 * `drawTimelineHeader` walker actually supports.
 */
export function headerUnitsForPxPerDay(pxPerDay: number): {
  major: 'day' | 'week' | 'month' | 'quarter' | 'year';
  minor: 'day' | 'week' | 'month' | 'quarter' | 'year';
} {
  const tier = headerTierForPxPerDay(pxPerDay);
  // 'hour' deferred → cap major at 'day' and keep its secondary as the minor.
  const major = tier.primary === 'hour' ? 'day' : tier.primary;
  // When the primary is 'year' there is no secondary; reuse 'year' so both rows
  // show the year (matching the discrete year config's behaviour).
  const minor = tier.secondary ?? major;
  return { major, minor };
}

// ---------------------------------------------------------------------------
// GanttScaleData
// ---------------------------------------------------------------------------

/**
 * Public coordinate system for the Gantt canvas renderer.
 *
 * All consumers (PreviewOverlay, MonteCarloTimeline, useDragCpm,
 * useKeyboardReschedule, ScheduleAriaOverlay) depend exclusively on this
 * interface. Replacing @svar-ui/gantt-store's internal `_scales` object.
 *
 * Guaranteed stable: shape never changes between zoom levels. Only the
 * numeric values change when the user zooms or the project range changes.
 */
export interface GanttScaleData {
  /**
   * The UTC date at canvas x=0 (the leftmost rendered date).
   * Always a UTC midnight value (time component = 00:00:00.000Z).
   * Padded one zoom unit before the earliest task start.
   */
  readonly start: Date;

  /**
   * The UTC date at canvas x=totalWidth.
   * Padded one zoom unit after the latest task finish.
   */
  readonly end: Date;

  /**
   * Total canvas width in logical pixels (before devicePixelRatio scaling).
   * Equals dateToLeft(end.toISOString(), this).
   */
  readonly totalWidth: number;

  /** Current zoom level — controls header label density and scale unit. */
  readonly zoomLevel: ZoomLevel;

  /**
   * Logical pixels per millisecond.
   * Derived: pxPerMs = ZOOM_CONFIGS[zoomLevel].pxPerDay / 86_400_000.
   * Exposed here to avoid recomputing on every coordinate call.
   */
  readonly pxPerMs: number;
}

// ---------------------------------------------------------------------------
// Coordinate utilities
// ---------------------------------------------------------------------------

/**
 * Parse a date string as UTC midnight, DST-safe.
 *
 * - "YYYY-MM-DD"        → appends 'T00:00:00Z' — spec-defined UTC midnight
 * - Full ISO string     → new Date() correctly handles the Z suffix
 *
 * Never use `new Date("YYYY-MM-DD HH:MM")` — that uses local timezone.
 */
export function parseUTCDate(isoDate: string): Date {
  if (isoDate.length === 10) {
    return new Date(isoDate + 'T00:00:00Z');
  }
  return new Date(isoDate);
}

/**
 * Convert an ISO date string to a canvas x-coordinate.
 *
 * Returns logical pixels from the canvas origin (x=0). This is a
 * canvas-origin coordinate — subtract `scrollLeft` if you need a
 * viewport-relative position.
 *
 * DST-safe: operates entirely in UTC milliseconds.
 *
 * @param isoDate  "YYYY-MM-DD" or full ISO string
 * @param scales   Current GanttScaleData
 */
export function dateToLeft(isoDate: string, scales: GanttScaleData): number {
  const ms = isoToUtcMs(isoDate) - scales.start.getTime();
  return ms * scales.pxPerMs;
}

/**
 * ISO date → UTC epoch ms, memoized by the date string (#1539).
 *
 * The result is a pure function of the string — independent of any scale — so
 * it needs no invalidation on zoom or data change, and every paint pass that
 * maps a task's start/finish to x stops allocating a fresh `Date` per bar per
 * pass. Bounded: a project spans a few thousand distinct dates; the map is
 * dropped wholesale past the cap rather than tracking recency.
 */
const _isoMsCache = new Map<string, number>();
const ISO_MS_CACHE_MAX = 20_000;
function isoToUtcMs(isoDate: string): number {
  let ms = _isoMsCache.get(isoDate);
  if (ms === undefined) {
    if (_isoMsCache.size >= ISO_MS_CACHE_MAX) _isoMsCache.clear();
    ms = parseUTCDate(isoDate).getTime();
    _isoMsCache.set(isoDate, ms);
  }
  return ms;
}

/** Test seam: number of memoized ISO→ms entries. */
export function _isoMsCacheSize(): number {
  return _isoMsCache.size;
}

/** Milliseconds in one calendar day. */
const MS_PER_DAY = 86_400_000;

/**
 * Signed whole calendar days from `fromIso` to `toIso` (positive = `toIso` is
 * later). Memoized through the same ISO→ms cache as {@link dateToLeft}, so a
 * per-frame caller parses no date.
 */
export function isoDayDelta(fromIso: string, toIso: string): number {
  return Math.round((isoToUtcMs(toIso) - isoToUtcMs(fromIso)) / MS_PER_DAY);
}

/**
 * Convert an INCLUSIVE finish date to the canvas x-coordinate of a bar's RIGHT
 * edge.
 *
 * The scheduler's `early_finish` is inclusive — it is the last working day the
 * task is being worked, not the morning after. A 2-day task starting Jun 7 has
 * `finish = Jun 8` because it occupies all of BOTH Jun 7 and Jun 8 (scheduler
 * `engine/calendar_math.py::_finish_from_start`: "a duration of 1 means the task occupies only
 * the start day"). A bar must therefore paint through the END of the finish day
 * — one full day past `dateToLeft(finish)` — or it renders one day short and a
 * 2-day task collapses to a single column (#950).
 *
 * This is the exclusive right edge the resize/duration math already assumes
 * (`useScheduleCommit`: `duration = round((right − start) / day)`), so it is the
 * canonical right-edge utility for every non-milestone bar. Milestones
 * (start == finish, drawn as a diamond) are placed by {@link milestoneX}.
 *
 * DST-safe: pure UTC-ms arithmetic on the same basis as {@link dateToLeft}.
 */
export function dateToRight(finishIso: string, scales: GanttScaleData): number {
  return dateToLeft(finishIso, scales) + MS_PER_DAY * scales.pxPerMs;
}

/**
 * Canvas x of a milestone diamond's CENTER (#4079) — the instant it sits on.
 *
 * A milestone's `start` is only the day it is shown on. One that follows work
 * sits at the END of that day (`atDayEnd`), exactly where its predecessor's bar
 * ends ({@link dateToRight}); one held by a floor sits at the start of it
 * ({@link dateToLeft}). Drawing every diamond at the start of its day put a
 * work-driven milestone on top of its predecessor's last day and made the FS
 * arrow run backward. Every consumer that positions a diamond — the paint,
 * the arrow anchors, the routing obstacles, the hit index, the focus ring, the
 * print export — goes through this one function so they cannot disagree.
 */
export function milestoneX(
  startIso: string,
  atDayEnd: boolean | undefined,
  scales: GanttScaleData,
): number {
  return atDayEnd ? dateToRight(startIso, scales) : dateToLeft(startIso, scales);
}

/**
 * The start date a move-drag proposes when it drops a bar's anchor at canvas
 * `left` (a snapped day boundary) — the one reading the drop preview and the
 * commit share (#4079).
 *
 * For every bar it is the day that begins at `left`, and a dropped milestone
 * becomes floor-held, drawn at the start of that day — so the diamond lands
 * exactly where it was let go. The one exception is an end-of-day milestone
 * dropped where it already is: its anchor ({@link milestoneX}) is the end of
 * its day D, which is the start of D+1, so the plain reading would propose an
 * SNET of D+1 for a gesture that did not move (a Friday milestone released in
 * place became Saturday, then Monday). That drop returns `task.start`, which
 * every caller treats as no net move. A drop one day to the left also reads
 * as D: an SNET of D is a floor below an instant already at the end of D, so
 * it would not move the milestone either.
 */
export function dragDropStartIso(
  left: number,
  task: { start: string; isMilestone?: boolean; milestoneAtDayEnd?: boolean },
  scales: GanttScaleData,
): string {
  const dropIso = leftToDate(left, scales).toISOString().slice(0, 10);
  if (!task.isMilestone || !task.milestoneAtDayEnd || !task.start) return dropIso;
  const dayAfterMs = new Date(task.start + 'T00:00:00Z').getTime() + MS_PER_DAY;
  return dropIso === new Date(dayAfterMs).toISOString().slice(0, 10) ? task.start : dropIso;
}

/**
 * Convert a canvas x-coordinate to a UTC Date.
 *
 * Inverse of dateToLeft. `canvasX` is from the canvas origin — do NOT
 * subtract scrollLeft before passing in (SVAR/pointer drag events provide
 * canvas-origin coordinates; use them directly).
 *
 * @param canvasX  Logical px from canvas origin
 * @param scales   Current GanttScaleData
 */
export function leftToDate(canvasX: number, scales: GanttScaleData): Date {
  const ms = canvasX / scales.pxPerMs;
  return new Date(scales.start.getTime() + ms);
}

/**
 * Build a GanttScaleData from a zoom level and project date range.
 *
 * Called by GanttEngineImpl when zoom changes or task data changes the
 * project extent. Also used directly in tests.
 *
 * @param zoomLevel       Current zoom level
 * @param startIso        Project start (earliest task start), "YYYY-MM-DD"
 * @param endIso          Project end (latest task finish), "YYYY-MM-DD"
 * @param minTotalWidthPx Minimum canvas width in logical px. When provided the
 *                        engine passes `viewportWidth * 3` so that coarse zoom
 *                        levels (month/quarter/year) always have enough room to
 *                        scroll right past the last bar (issue #96). At fine
 *                        zoom levels (day) the project extent dominates and this
 *                        floor has no effect.
 */
export function buildScaleData(
  zoomLevel: ZoomLevel,
  startIso: string,
  endIso: string,
  minTotalWidthPx = 0,
): GanttScaleData {
  // The discrete builder is now a thin wrapper over the continuous one: it pins
  // the exact named-tier `pxPerDay` and overrides the derived `zoomLevel` field
  // back to the requested level (so a caller asking for 'week' gets a scale
  // labelled 'week' even if 12 px/day happens to derive identically). #351.
  const scales = buildScaleDataFromPxPerDay(
    ZOOM_CONFIGS[zoomLevel].pxPerDay,
    startIso,
    endIso,
    minTotalWidthPx,
  );
  return { ...scales, zoomLevel };
}

/**
 * Build a GanttScaleData from a continuous `pxPerDay` and a project date range
 * (#351). The source of truth for the continuous zoom: the engine rebuilds the
 * scale on every pinch / Ctrl-wheel / stepper change.
 *
 * The `zoomLevel` field is set to `deriveTier(pxPerDay)` so existing consumers
 * (header formatting, QuarterModeControl gating) keep working off a discrete
 * label; padding follows the derived tier so coarse scales pad generously and
 * fine scales pad tightly.
 *
 * @param pxPerDay        Logical px per calendar day (clamped to [MIN,MAX]).
 * @param startIso        Project start (earliest task start), "YYYY-MM-DD".
 * @param endIso          Project end (latest task finish), "YYYY-MM-DD".
 * @param minTotalWidthPx Minimum canvas width in logical px (rule 56, #96).
 */
export function buildScaleDataFromPxPerDay(
  pxPerDay: number,
  startIso: string,
  endIso: string,
  minTotalWidthPx = 0,
): GanttScaleData {
  const clamped = clampPxPerDay(pxPerDay);
  const zoomLevel = deriveTier(clamped);
  const pxPerMs = clamped / 86_400_000;

  // Pad one zoom unit on the leading side and one zoom unit + 28 days on the
  // trailing side. The extra 28 days ("endless scroll" buffer) ensures header
  // columns (weeks/months/quarters) extend well past the last task bar so
  // users can see full schedule context and plan ahead (issue #96).
  const TRAILING_BUFFER_MS = 28 * 86_400_000; // 4 weeks
  const padMs = padMsForZoom(zoomLevel);
  const start = new Date(parseUTCDate(startIso).getTime() - padMs);
  let end = new Date(parseUTCDate(endIso).getTime() + padMs + TRAILING_BUFFER_MS);

  // Snap start to UTC midnight
  start.setUTCHours(0, 0, 0, 0);
  end.setUTCHours(0, 0, 0, 0);

  let totalWidth = (end.getTime() - start.getTime()) * pxPerMs;

  // Enforce the minimum canvas width. At coarse zoom levels the time-based
  // calculation can yield a canvas narrower than the viewport, making the
  // timeline appear to terminate immediately after the last bar. Extending
  // end until totalWidth ≥ minTotalWidthPx guarantees the scroll container is
  // always wide enough that there is visible whitespace to the right (rule 56,
  // issue #96).
  if (minTotalWidthPx > 0 && totalWidth < minTotalWidthPx) {
    const extraMs = (minTotalWidthPx - totalWidth) / pxPerMs;
    end = new Date(end.getTime() + extraMs);
    end.setUTCHours(0, 0, 0, 0);
    totalWidth = (end.getTime() - start.getTime()) * pxPerMs;
  }

  return { start, end, totalWidth, zoomLevel, pxPerMs };
}

function padMsForZoom(zoom: ZoomLevel): number {
  const DAY = 86_400_000;
  switch (zoom) {
    case 'day':
      return 3 * DAY;
    case 'week':
      return 7 * DAY;
    case 'month':
      return 30 * DAY;
    case 'quarter':
      return 90 * DAY;
    case 'year':
      return 365 * DAY;
  }
}
