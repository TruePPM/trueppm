import type { ApiSprint } from '@/types';
import { daysBetween, sprintDayOf } from '@/features/sprints/sprintMath';
import type { BurnVariant, BurnMetric, BurnPoint, CombinedPoint } from './hooks/useBurnChart';
import { fmtUtcShort } from '@/lib/formatUtcDate';

// ---------------------------------------------------------------------------
// Chart color tokens — resolved at render time from CSS custom properties so
// they work in both light and dark mode. Tailwind classes cannot reach inside
// Recharts SVG, so we use inline `style` props (rule 10).
//
// The Design-System v2 tokens are bare RGB channel triples
// (`--neutral-border: 230 225 214`) meant for Tailwind's `rgb(var(--x)/<alpha>)`
// composition, so an SVG `fill`/`stroke` must wrap them in `rgb(var(--…))` — a
// bare `var(--neutral-border)` resolves to the invalid `230 225 214`. And the
// token names carry NO `--color-` prefix (that prefix is a Tailwind v4 `@theme`
// convention we don't use). Referencing `var(--color-neutral-border)` was both
// wrong-named and unwrapped, so every token silently fell back to SVG-default
// black — illegible on the dark navy chart surface (issue 1791). The correct
// `rgb(var(--…))` form matches the schedule PDF export (schedulePrintTheme.ts).
// ---------------------------------------------------------------------------
export const CHART_COLORS = {
  actual: 'rgb(var(--brand-primary))',
  // Ideal reference line — a neutral, mode-aware mark. `--neutral-text-disabled`
  // (#A09D99) was only 2.70:1 as a graphical object, a WCAG 1.4.11 fail (issue
  // 2207); `--chart-neutral` is the ≥3:1 neutral-mark token (3.61:1 light / ~7:1
  // dark) that exists precisely for burndown / Monte-Carlo neutral marks.
  ideal: 'rgb(var(--chart-neutral))',
  // Total-scope line — a neutral informational reference; `--info` is a distinct,
  // mode-aware blue that reads apart from the sage actual line and the violet
  // completed area (unlike the old dead `--color-teal-400`, which only rendered
  // via its hex fallback and sat too close to the on-track green).
  scope: 'var(--info)',
  // Completed series — a distinct violet hue (WCAG 1.4.1 use-of-color, issue 2207).
  // `--semantic-on-track` is BYTE-IDENTICAL to `--brand-primary` (the `actual`
  // series) in BOTH themes — sage-700 in light, sage-400 in dark — so the two
  // curves and their legend swatches were the same green, distinguishable by
  // label alone. `--violet` (#6D4AC4) is an existing DS token that reads clearly
  // apart from the sage actual line, the blue scope line, and the neutral ideal
  // line, so all series (and their legend swatches) differ by hue, not just text.
  completed: 'var(--violet)',
  scopeAdd: 'rgb(var(--semantic-at-risk))',
  scopeRem: 'rgb(var(--semantic-critical))',
  today: 'rgb(var(--semantic-critical))',
  // Mode-aware so the gridlines adapt to the .dark token swap. A hardcoded
  // rgba(0,0,0,…) wash renders as invisible black-on-navy in dark mode (WCAG
  // 1.4.11); the neutral-border token is the same grid stroke FlowAnalyticsPanel
  // uses (issue 1638).
  grid: 'rgb(var(--neutral-border))',
  axisTick: 'rgb(var(--neutral-text-secondary))',
} as const;

/**
 * Fill/stroke for a scope-change ReferenceDot. Scope ADDED renders a filled disc
 * (amber) haloed by the surface color; scope REMOVED renders HOLLOW — a
 * transparent fill with a colored (critical) ring — so the two are distinguished
 * by SHAPE, not hue alone (WCAG 1.4.1, issue 2207). The hollow ring mirrors the
 * legend's ◎ glyph for "Scope removed", while the filled disc mirrors ◉ for
 * "Scope added".
 */
export function scopeDotStyle(delta: number): { fill: string; stroke: string } {
  return delta > 0
    ? { fill: CHART_COLORS.scopeAdd, stroke: 'rgb(var(--neutral-surface))' }
    : { fill: 'transparent', stroke: CHART_COLORS.scopeRem };
}

// ---------------------------------------------------------------------------
// Normalised point shape used by all Recharts variants
// ---------------------------------------------------------------------------
export interface NormPoint {
  date: string;
  // `null` once the sprint passes its last real snapshot (and any future day):
  // the actual-remaining line must STOP at the last known data point rather than
  // ride flat at the committed value across the sprint-end corner, otherwise it
  // visibly diverges from the ideal line that declines to zero (issue 1249).
  // Recharts skips null y-values (connectNulls defaults false), ending the line.
  remaining: number | null;
  completed: number | null;
  // `null` after the last snapshot too — the burnup total-scope line shares the
  // completed line's extent and must end with the data, not flat-line (issue 1279).
  scope: number | null;
  // `null` when the sprint has no commitment for the active metric: an ideal line
  // needs a day-0 anchor, and a missing commitment is not a commitment of zero
  // (#4964). Recharts skips null y-values, so the line is simply not drawn.
  ideal: number | null;
}

export interface ScopeChange {
  date: string;
  delta: number;
  newScope: number;
}

/**
 * A screen-reader summary of the burn series (WCAG 1.1.1, house rule 176). The
 * chart SVG is `aria-hidden`, so this sentence is the only accessible read of
 * "committed vs remaining vs trend" (issue 2175). Derived entirely from the
 * already-computed series, so it can never drift from what the chart draws.
 */
/** Last point whose given series value is non-null (reads the series from the end). */
function lastWithValue(
  points: NormPoint[],
  key: 'remaining' | 'completed' | 'scope',
): NormPoint | undefined {
  return [...points].reverse().find((p) => p[key] != null);
}

/** "N remaining versus an ideal of M" clause, or null when there is no remaining data. */
function remainingClause(points: NormPoint[], unit: string): string | null {
  const p = lastWithValue(points, 'remaining');
  if (!p) return null;
  const remaining = `${Math.round(p.remaining as number)} ${unit} remaining`;
  return p.ideal === null ? remaining : `${remaining} versus an ideal of ${Math.round(p.ideal)}`;
}

/** "N of M completed" clause, or null when either the completed or scope series is empty. */
function completedClause(points: NormPoint[], unit: string): string | null {
  const c = lastWithValue(points, 'completed');
  const s = lastWithValue(points, 'scope');
  if (!c || !s) return null;
  return `${Math.round(c.completed as number)} of ${Math.round(s.scope as number)} ${unit} completed`;
}

/** "N ahead of / behind the ideal pace" clause, or null when no trend is available. */
function trendClause(trendAhead: number | null, unit: string): string | null {
  if (trendAhead == null) return null;
  const n = Math.abs(Math.round(trendAhead));
  return `${n} ${unit} ${trendAhead >= 0 ? 'ahead of' : 'behind'} the ideal pace`;
}

/** "X additions and Y removals" clause, or null when scope never changed. */
function scopeChangeClause(scopeChanges: ScopeChange[]): string | null {
  const added = scopeChanges.filter((c) => c.delta > 0).length;
  const removed = scopeChanges.filter((c) => c.delta < 0).length;
  if (!added && !removed) return null;
  const bits: string[] = [];
  if (added) bits.push(`${added} scope ${added === 1 ? 'addition' : 'additions'}`);
  if (removed) bits.push(`${removed} scope ${removed === 1 ? 'removal' : 'removals'}`);
  return bits.join(' and ');
}

/** Human label for the chart variant used to open the summary sentence. */
function variantLabel(variant: BurnVariant): string {
  if (variant === 'burnup') return 'Burn-up';
  if (variant === 'combined') return 'Combined burn';
  return 'Burndown';
}

export function describeBurnSeries(
  points: NormPoint[],
  variant: BurnVariant,
  metric: BurnMetric,
  scopeChanges: ScopeChange[],
  trendAhead: number | null,
): string {
  const unit = metric === 'points' ? 'story points' : 'tasks';
  const asOf = points.at(-1)?.date;
  const showBurndown = variant === 'burndown' || variant === 'combined';
  const showBurnup = variant === 'burnup' || variant === 'combined';

  const parts = [
    showBurndown ? remainingClause(points, unit) : null,
    showBurnup ? completedClause(points, unit) : null,
    trendClause(trendAhead, unit),
    scopeChangeClause(scopeChanges),
  ].filter((part): part is string => part !== null);

  const body = parts.length ? parts.join('; ') : 'no data yet';
  const asOfSuffix = asOf ? ` as of ${asOf}` : '';
  return `${variantLabel(variant)} chart${asOfSuffix}: ${body}.`;
}

export function deriveProjectSeries(
  series: BurnPoint[] | CombinedPoint[],
  variant: BurnVariant,
): { points: NormPoint[]; scopeChanges: ScopeChange[] } {
  if (variant === 'combined') {
    const pts = (series as CombinedPoint[]).map((p) => ({
      date: p.date,
      remaining: p.remaining,
      completed: p.completed,
      scope: p.total,
      ideal: p.ideal,
    }));
    const changes = pts.reduce<ScopeChange[]>((acc, p, i) => {
      if (i > 0 && p.scope !== pts[i - 1].scope) {
        acc.push({ date: p.date, delta: p.scope - pts[i - 1].scope, newScope: p.scope });
      }
      return acc;
    }, []);
    return { points: pts, scopeChanges: changes };
  }

  const raw = series as BurnPoint[];
  const pts = raw.map((p) => ({
    date: p.date,
    remaining: variant === 'burndown' ? p.actual : p.scope - p.actual,
    completed: variant === 'burnup' ? p.actual : p.scope - p.actual,
    scope: p.scope,
    ideal: p.ideal,
  }));
  const changes = pts.reduce<ScopeChange[]>((acc, p, i) => {
    if (i > 0 && p.scope !== pts[i - 1].scope) {
      acc.push({ date: p.date, delta: p.scope - pts[i - 1].scope, newScope: p.scope });
    }
    return acc;
  }, []);
  return { points: pts, scopeChanges: changes };
}

/**
 * Number of day-grid STEPS in a sprint window, i.e. the divisor that maps the
 * ideal burndown from `committed` at step 0 down to exactly `0` at the final
 * grid row. For an inclusive day count of N rows there are N-1 steps. Floored
 * at 1 so a single-day sprint never divides by zero.
 *
 * This is the single source of truth for the ideal-line slope: both the plotted
 * `ideal` series and the trend ("X ahead/behind of ideal") number derive from
 * it, so the drawn dashed line and the spoken trend can never disagree by an
 * off-by-one (issue 1249).
 */
export function idealSlopeDenominator(startIso: string, finishIso: string): number {
  const inclusiveDays = daysBetween(startIso, finishIso) + 1;
  return Math.max(inclusiveDays - 1, 1);
}

/**
 * Ideal remaining at a given 0-based day index on the burndown grid: a straight
 * line from `committed` (index 0) to `0` (final index). Shared by the plotted
 * series and the trend calc so both lines live on ONE coordinate system.
 */
export function idealRemainingAt(committed: number, dayIndex: number, denom: number): number {
  return committed * (1 - dayIndex / denom);
}

/**
 * Value of a burn series (remaining / completed / scope) on one grid day, shared
 * by all three lines so their extent stays identical. Day 0 anchors at `anchor`
 * (the committed value, or 0 for the completed line) so the actual and ideal
 * lines coincide at the start; a day WITH a snapshot uses the carried snapshot
 * value; a gap day BEFORE the last snapshot holds the previous value forward; a
 * day AFTER the last snapshot — or any day when there are no snapshots at all
 * (`isAfterData`) — is null so the line ENDS with the data rather than
 * flat-lining to the sprint-end/zero corner (issue 1249).
 */
function projectedDayValue(
  hasSnap: boolean,
  isFirstDay: boolean,
  isAfterData: boolean,
  anchor: number | null,
  carried: number,
): number | null {
  if (hasSnap) return carried;
  if (isFirstDay) return anchor;
  if (isAfterData) return null;
  return carried;
}

// ---------------------------------------------------------------------------
// Per-metric snapshot accessors. Each isolates the `points`/`tasks` branch so
// the sprint loop below stays flat (one call, no nested ternary per field).
// ---------------------------------------------------------------------------
type SprintBurnSnapshot = import('@/hooks/useSprints').SprintBurnSnapshot;

function snapRemaining(snap: SprintBurnSnapshot, metric: BurnMetric): number {
  return metric === 'points' ? snap.remaining_points : snap.remaining_task_count;
}

function snapCompleted(snap: SprintBurnSnapshot, metric: BurnMetric): number {
  return metric === 'points' ? snap.completed_points : snap.completed_task_count;
}

/**
 * Cumulative signed scope delta for a snapshot (0 when absent). `undefined` snap
 * folds to 0 so the caller need not branch on presence before adding it to the
 * committed baseline.
 */
function snapScopeDelta(snap: SprintBurnSnapshot | undefined, metric: BurnMetric): number {
  if (!snap) return 0;
  return metric === 'points'
    ? (snap.scope_change_points ?? 0)
    : (snap.scope_change_task_count ?? 0);
}

/** ISO (UTC) date `dayOffset` days after a sprint's `start_date`. */
function sprintDayIso(startDate: string, dayOffset: number): string {
  const d = new Date(startDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return d.toISOString().slice(0, 10);
}

/** Add `days` to today and return the ISO (UTC) date string. */
function isoDaysFromToday(days: number): string {
  const fd = new Date();
  fd.setUTCDate(fd.getUTCDate() + days);
  return fd.toISOString().slice(0, 10);
}

/**
 * "X ahead/behind" trend plus a linear finish-date forecast for a sprint
 * burndown. Uses the SAME slope denominator as the plotted ideal line so the
 * number matches the visual gap (issue 1249). `dayIndex` is 1-based
 * (`sprintDayOf`); the grid is 0-based, so the elapsed grid row is `dayIndex - 1`.
 */
function computeSprintTrend(
  sprint: ApiSprint,
  committedVal: number,
  denom: number,
  totalDays: number,
  points: NormPoint[],
): { trendAhead: number; forecastDate: string | null } {
  const { day: dayIndex } = sprintDayOf(sprint.start_date, sprint.finish_date, new Date());
  const elapsedRow = Math.min(dayIndex - 1, totalDays - 1);
  const idealNow = idealRemainingAt(committedVal, elapsedRow, denom);
  const latestSnap = points[Math.max(0, elapsedRow)];
  const actualNow = latestSnap?.remaining ?? committedVal;
  const trendAhead = idealNow - actualNow;
  const burnRate = dayIndex > 0 ? (committedVal - actualNow) / dayIndex : 0;
  const forecastDays = burnRate > 0 ? Math.ceil(actualNow / burnRate) : null;
  return {
    trendAhead,
    forecastDate: forecastDays !== null ? isoDaysFromToday(forecastDays) : null,
  };
}

/**
 * The sprint's commitment for the active metric, or `null` when none is set. The
 * single place the null is preserved, so every derived series agrees on whether
 * a day-0 anchor exists.
 */
export function sprintCommitment(sprint: ApiSprint, metric: BurnMetric): number | null {
  return (metric === 'points' ? sprint.committed_points : sprint.committed_task_count) ?? null;
}

export function deriveSprintSeries(
  sprint: ApiSprint,
  snapshots: import('@/hooks/useSprints').SprintBurnSnapshot[],
  metric: BurnMetric,
): {
  points: NormPoint[];
  scopeChanges: ScopeChange[];
  trendAhead: number | null;
  forecastDate: string | null;
} {
  const commitment = sprintCommitment(sprint, metric);
  // A null commitment is "not set", not zero. Anchoring day 0 / ideal / scope on 0
  // would draw a flat zero ideal line and a scope line pinned at the baseline, so
  // those series are omitted instead (#4964; same stance as VelocityPanel's null
  // committed_points). Snapshot-derived remaining/completed still draw.
  const hasCommitment = commitment !== null;
  const committedVal = commitment ?? 0;
  const totalDays = daysBetween(sprint.start_date, sprint.finish_date) + 1;
  const denom = idealSlopeDenominator(sprint.start_date, sprint.finish_date);
  const byDate = new Map(snapshots.map((s) => [s.snapshot_date, s]));

  // The actual-remaining line is only meaningful up to the last day that has a
  // snapshot. Past that the team simply hasn't burned those days yet, so the
  // line must END rather than ride flat at the committed value across the
  // sprint-end/zero corner (which is what made it diverge from the ideal line —
  // issue 1249). Day 0 is always anchored at `committed` (= ideal at day 0) so
  // the two lines coincide at the start; gaps BEFORE the last snapshot carry the
  // previous known remaining forward; days AFTER it are null (no line).
  const lastSnapIso = snapshots.reduce<string | null>(
    (max, s) => (max === null || s.snapshot_date > max ? s.snapshot_date : max),
    null,
  );

  const points: NormPoint[] = [];
  const changes: ScopeChange[] = [];
  let prevScope = committedVal;
  let carriedRemaining = committedVal;
  let carriedCompleted = 0;
  // The cumulative total-scope value, carried across gap days like the remaining
  // and completed lines so the burnup scope line is a step function that holds its
  // level between snapshots rather than dropping back to the committed baseline.
  let carriedScope = committedVal;

  for (let i = 0; i < totalDays; i++) {
    const iso = sprintDayIso(sprint.start_date, i);
    const snap = byDate.get(iso);

    if (snap) {
      carriedRemaining = snapRemaining(snap, metric);
      carriedCompleted = snapCompleted(snap, metric);
    }

    // Anchor day 0 at the committed value even with no snapshot (sprint start =
    // full backlog). Beyond the last real snapshot, leave a gap so the actual
    // line stops instead of flat-lining to the sprint-end corner. `projectedDayValue`
    // encodes this shared extent rule for all three lines (see its docstring).
    const pastLastSnap = lastSnapIso !== null && iso > lastSnapIso;
    const isFirstDay = i === 0;
    const isAfterData = pastLastSnap || lastSnapIso === null;
    const remaining = projectedDayValue(
      !!snap,
      isFirstDay,
      isAfterData,
      hasCommitment ? committedVal : null,
      carriedRemaining,
    );
    const completed = projectedDayValue(!!snap, isFirstDay, isAfterData, 0, carriedCompleted);

    // scope_change_points is the CUMULATIVE signed delta from the committed baseline
    // as of this snapshot (0 when absent), so the total scope on a snapshot day is
    // committed + delta.
    const scopeDelta = snapScopeDelta(snap, metric);
    const curScope = committedVal + scopeDelta;
    if (snap) carriedScope = curScope;
    const ideal = hasCommitment ? idealRemainingAt(committedVal, i, denom) : null;

    if (hasCommitment && snap && scopeDelta !== 0 && curScope !== prevScope) {
      changes.push({ date: iso, delta: scopeDelta, newScope: curScope });
      prevScope = curScope;
    }

    // Total-scope line: the burnup's load-bearing series. It must STEP UP when scope
    // is injected mid-sprint (issue 1279) — the previous flat `committedVal` hid exactly the
    // scope creep the burnup exists to expose. Shares the completed line's extent
    // (anchored at committed on day 0, carried across gaps, null after the last
    // snapshot so it ends with the data, issue-1249 shape).
    const scope = hasCommitment
      ? projectedDayValue(!!snap, isFirstDay, isAfterData, committedVal, carriedScope)
      : null;

    points.push({ date: iso, remaining, completed, scope, ideal });
  }

  const { trendAhead, forecastDate } = hasCommitment
    ? computeSprintTrend(sprint, committedVal, denom, totalDays, points)
    : { trendAhead: null, forecastDate: null };

  return { points, scopeChanges: changes, trendAhead, forecastDate };
}

// ---------------------------------------------------------------------------
// Axis helpers
// ---------------------------------------------------------------------------
export function formatAxisDate(dateStr: string): string {
  return fmtUtcShort(dateStr);
}

/**
 * Compact mode (#1138) — a stripped single-line burndown for the board sprint
 * header. No controls, no export, no section chrome: just the line + a caption.
 * Always sprint-scoped; renders a thin shell while loading. The caption is the
 * accessible read; the SVG is decorative (issue 2175).
 */
/**
 * The caption is split into prose + a single contiguous numeric chunk so the
 * `.tppm-mono` count never swaps font mid-token (rule 8c). The mono chunk is
 * the count + unit together (mirroring the BurnTooltip pattern).
 */
function burnCaption(opts: {
  state: string | undefined;
  sprintHasNoRealData: boolean;
  lastRemaining: number;
  committedVal: number;
  hasCommitment: boolean;
  unit: string;
}): { lead: string | null; num: string; trail: string } {
  const { state, sprintHasNoRealData, lastRemaining, committedVal, hasCommitment, unit } = opts;
  if (state === 'COMPLETED') return { lead: null, num: '', trail: 'Closed' };
  if (!hasCommitment) {
    // No commitment set: "0 committed" would read as a plan of nothing.
    return sprintHasNoRealData
      ? { lead: 'Not started — ', num: '', trail: 'no commitment set' }
      : { lead: '', num: `${Math.round(lastRemaining)} ${unit}`, trail: ' left' };
  }
  if (sprintHasNoRealData) {
    // PLANNED / future sprint with no snapshots yet — a flat baseline.
    return { lead: 'Not started — ', num: `${committedVal} ${unit}`, trail: ' committed' };
  }
  return {
    lead: '',
    num: `${Math.round(lastRemaining)} of ${committedVal} ${unit}`,
    trail: ' left',
  };
}

/**
 * The one-line remaining-work reading under a compact burndown, also shown by the
 * Board's collapsed sprint strip so the two never disagree.
 */
export function compactBurnCaption({
  sprint,
  metric,
  points,
  sprintHasNoRealData,
}: {
  sprint: ApiSprint | undefined;
  metric: BurnMetric;
  points: NormPoint[] | null | undefined;
  sprintHasNoRealData: boolean;
}) {
  const commitment = sprint ? sprintCommitment(sprint, metric) : null;
  const committedVal = commitment ?? 0;
  // The latest day that actually has a remaining value drives the caption.
  // Grid rows past the last snapshot are now null (issue 1249), so we can't
  // read the final row blindly — walk back to the last non-null remaining,
  // falling back to the committed value (PLANNED / not started).
  const lastRemaining =
    points?.reduce<number>((last, p) => p.remaining ?? last, committedVal) ?? committedVal;
  return burnCaption({
    state: sprint?.state,
    sprintHasNoRealData,
    lastRemaining,
    committedVal,
    hasCommitment: commitment !== null,
    unit: metric === 'points' ? 'pts' : 'tasks',
  });
}
