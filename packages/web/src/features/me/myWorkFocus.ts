// ---------------------------------------------------------------------------
// My Work v2 — greeting + focus-card derivation
//
// The v2 My Work spec leads the home surface with a time-aware greeting and
// three risk-ranked focus cards (the same "worst signal leads" idea the project
// Overview uses via overviewMetrics). My Work is *cross-program*, so a card is
// enriched with a rich project-level signal ONLY where a real server-side
// computation backs it (#1236, ADR-0221): the /me/work/ `signals` block supplies
// cross-program schedule health (SPI-proxy), a Monte-Carlo P80 ship-date
// forecast, and a real per-day sprint burndown series. A fourth "load vs target"
// card (#1912) is added only when the server supplies a real `utilization`
// signal — the caller's OWN allocation vs OWN capacity on the lead sprint,
// single-user and never cross-program leveling. Every card also degrades
// gracefully when its signal is missing (rule 120: never fabricate a number).
// All functions are pure so they unit-test in isolation from the React tree.
// ---------------------------------------------------------------------------

import type { OverviewMetricVariant } from '@/features/project/overviewMetrics';
import type { MyWorkTask, MyWorkActiveSprint, MyWorkSignals } from '@/hooks/useMyWork';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { BOOKINGS_NOT_COUNTED } from '@/features/resource/BookingsNotCounted';
import { fmtLocalParts } from '@/lib/formatUtcDate';

/** A single focus card on the My Work home. */
export interface MyWorkFocusCard {
  /** Stable key for React + tiebreak ordering. */
  key: 'needs_attention' | 'sprint' | 'critical_path' | 'load' | 'utilization';
  /** Mono kicker label (uppercase in the view). */
  label: string;
  /** Big display value. */
  value: string;
  /** Optional mono delta/context beside the value. */
  delta?: string;
  /** Drives the value color + the focus heading (worst-first severity). */
  variant: OverviewMetricVariant;
  /**
   * Optional sparkline heights (0–1) for the sprint card. Rendered as a small
   * bar spark; absent on every other card. Honest only when derived from real
   * progress — a real cross-program burndown series (#1236) when the server
   * supplies one, else a direction-only completion ramp; never random filler.
   */
  spark?: number[];
  /**
   * Optional second labeled line beneath the value — a real server-computed
   * figure the card enriches with (#1236): the cross-program schedule-health
   * band on the "needs attention" card, or the sprint burn pace on the sprint
   * card. Its own tone so it never inherits (or masks) the primary value color.
   * The text carries the meaning; color is redundant (rule 6 / a11y).
   */
  detail?: { text: string; tone: OverviewMetricVariant };
}

/**
 * Schedule-health band → focus-card tone + human label. The label is the one
 * health vocabulary (lib/healthBand, #3502); only the card's tone mapping is
 * local to this card shape.
 */
const HEALTH_BAND: Record<
  NonNullable<MyWorkSignals['schedule_health']>['band'],
  { tone: OverviewMetricVariant; label: string }
> = {
  on_track: { tone: 'on-track', label: HEALTH_BAND_LABEL.on_track },
  at_risk: { tone: 'at-risk', label: HEALTH_BAND_LABEL.at_risk },
  critical: { tone: 'critical', label: HEALTH_BAND_LABEL.critical },
};

export type TimeOfDay = 'morning' | 'afternoon' | 'evening';

/**
 * Map a local hour (0–23) to the greeting band. Morning < 12, afternoon < 18,
 * evening otherwise — the boundaries a person reads as natural.
 */
export function timeOfDay(hour: number): TimeOfDay {
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  return 'evening';
}

const GREETING: Record<TimeOfDay, string> = {
  morning: 'Good morning',
  afternoon: 'Good afternoon',
  evening: 'Good evening',
};

/**
 * Compose the greeting headline, e.g. "Good morning, Anika." When the name is
 * unknown (pre-load or a server without a display name) it degrades to the
 * generic "Good morning." with no trailing comma.
 */
export function greeting(name: string | undefined, now: Date): string {
  const lead = GREETING[timeOfDay(now.getHours())];
  const trimmed = name?.trim();
  return trimmed ? `${lead}, ${trimmed}.` : `${lead}.`;
}

/**
 * The sub line under the greeting: "{N} tasks need you today · {M} on the
 * critical path". Both clauses self-suppress at zero — an all-clear day reads
 * "You're all caught up." rather than "0 tasks need you today". Plain language;
 * no CPM vocabulary beyond the spec's "critical path".
 */
export function greetingSubline(dueTodayCount: number, criticalCount: number): string {
  const parts: string[] = [];
  if (dueTodayCount > 0) {
    // Subject-verb agreement: "1 task needs you" / "5 tasks need you".
    parts.push(
      dueTodayCount === 1 ? '1 task needs you today' : `${dueTodayCount} tasks need you today`,
    );
  }
  if (criticalCount > 0) {
    parts.push(`${criticalCount} on the critical path`);
  }
  if (parts.length === 0) return "You're all caught up.";
  return parts.join(' · ');
}

/** Format the date chip, e.g. "Tuesday, June 17". */
export function dateChip(now: Date): string {
  return fmtLocalParts(now, { weekday: 'long', month: 'long', day: 'numeric' });
}

const OPEN_STATUSES: ReadonlySet<MyWorkTask['status']> = new Set([
  'NOT_STARTED',
  'IN_PROGRESS',
  'REVIEW',
  'ON_HOLD',
]);

/** Heights for the sprint spark, derived from completed/total share (0–1). */
function sprintSpark(completedShare: number): number[] {
  // A five-step rising ramp that ends at the real completion share. It encodes
  // direction (progress toward done), not a fabricated per-day series we don't
  // have cross-program. The final bar carries the true value so the spark never
  // overstates progress. Used only as the honest fallback when the server does
  // NOT supply a real burndown series (#1236).
  const end = Math.min(1, Math.max(0.08, completedShare));
  return [0.25 * end, 0.5 * end, 0.7 * end, 0.85 * end, end];
}

/**
 * Heights for a REAL burndown spark from the server's per-day remaining series
 * (#1236). Each bar is that day's remaining points as a share of the committed
 * baseline (or the series peak when scope grew past commitment), so the spark
 * literally is the sprint's burndown — the last bar is today's true remaining.
 * Returns undefined for an empty series so the caller falls back honestly.
 */
export function burndownSpark(
  series: { remaining_points: number }[],
  committedPoints: number,
): number[] | undefined {
  if (series.length === 0) return undefined;
  const peak = Math.max(committedPoints, ...series.map((p) => p.remaining_points), 1);
  return series.map((p) => Math.max(0.06, p.remaining_points / peak));
}

/**
 * Human burn-pace line for the sprint card detail (#1236) from the server's
 * `burn_status` + signed `trend_points`. Returns undefined when there is no
 * baseline to measure against (`no_data`), so no pace line is shown.
 */
export function burnPaceDetail(
  status: 'ahead' | 'on_track' | 'behind' | 'no_data',
  trendPoints: number | null,
): { text: string; tone: OverviewMetricVariant } | undefined {
  if (status === 'no_data' || trendPoints === null) return undefined;
  const pts = Math.abs(trendPoints);
  if (status === 'behind')
    return { text: `${pts} pt${pts === 1 ? '' : 's'} behind`, tone: 'at-risk' };
  if (status === 'ahead')
    return { text: `${pts} pt${pts === 1 ? '' : 's'} ahead`, tone: 'on-track' };
  return { text: 'On track', tone: 'neutral' };
}

/** Utilization band → focus-card tone. Over-capacity is a warning, so it uses
 * the critical semantic token (never a raw color); at-risk maps to the amber
 * at-risk tone; on-track to the calm on-track tone. */
const UTILIZATION_TONE: Record<
  NonNullable<MyWorkSignals['utilization']>['label'],
  OverviewMetricVariant
> = {
  over_capacity: 'critical',
  at_risk: 'at-risk',
  on_track: 'on-track',
};

/**
 * The "Load vs target" focus card (#1912) from the server's `utilization` signal
 * — the caller's own allocated load vs their own capacity for the lead sprint,
 * as a percentage. Returns undefined when the server omits the signal (no linked
 * resource / not allocated), so the card is added only when a real computation
 * backs it. Hours booked against no capacity have no percentage, so the card says
 * "No capacity" rather than "0%". The percentage + the "over/under capacity" delta text
 * both carry the meaning, so the tone color is never the only signal (a11y).
 */
export function utilizationCard(
  utilization: NonNullable<MyWorkSignals['utilization']> | undefined,
): MyWorkFocusCard | undefined {
  if (!utilization) return undefined;
  const noCapacity = utilization.available_hours <= 0;
  const pct = Math.round(utilization.ratio * 100);
  const committed = Math.round(utilization.committed_hours);
  // Each band gets its OWN delta text so the state is never distinguished by the
  // tone color alone (WCAG 1.4.1) — "of capacity" (on-track) and "near capacity"
  // (at-risk) must not read identically to a colorblind user (web-rule: a
  // semantic-toned state must also differ in text). Over-capacity says so plainly.
  const DELTA: Record<typeof utilization.label, string> = {
    over_capacity: 'over capacity',
    at_risk: 'near capacity',
    on_track: 'of capacity',
  };
  return {
    key: 'utilization',
    label: 'Load vs target',
    value: noCapacity ? 'No capacity' : `${pct}%`,
    delta: DELTA[utilization.label],
    variant: UTILIZATION_TONE[utilization.label],
    // Raw hours + the window make the ratio auditable at a glance; neutral tone
    // so it never competes with the primary value color above it.
    detail: {
      text: `${
        noCapacity
          ? `${committed}h committed`
          : `${committed}h of ${Math.round(utilization.available_hours)}h`
      } · ${utilization.sprint_name} · assignments only. ${BOOKINGS_NOT_COUNTED}`,
      tone: 'neutral',
    },
  };
}

/**
 * Build the three or four (or two) focus cards from the My Work payload.
 *
 * - **Card 1 "Needs attention"** — your blocked + critical-path task count.
 *   critical variant if anything is blocked, at-risk if anything is on the
 *   critical path, on-track when clear. Always present.
 * - **Card 2 method-driven** — a sprint summary card (days remaining + task
 *   count + a progress spark) when the user has an active sprint; otherwise a
 *   critical-path mini ("on the critical path" count, the waterfall variant).
 *   Cross-program with no single methodology, so the active sprint *implies*
 *   the method (rule: degrade to the critical-path variant when sprintless).
 * - **Card 3 "Your load"** — your count of open (non-complete) assigned tasks,
 *   with due-today as the delta. Dropped (returns 2 cards) only if the user has
 *   no open work at all, where a "0 open" load card is noise.
 *
 * When the server supplies real cross-program `signals` (#1236, ADR-0221) the
 * cards are enriched *only* where a real computation backs the number (rule 120):
 * the "needs attention" card gains a schedule-health (SPI-proxy) detail line, and
 * the sprint card's spark becomes the real burndown series with a real pace line.
 * When the server supplies a real `utilization` signal (#1912) a fourth "load vs
 * target" card is appended showing the caller's own allocation vs their own
 * capacity for the lead sprint (single-user; never cross-program leveling); it is
 * omitted when no such computation backs it, so the "your load" open-task count
 * card is the honest fallback.
 *
 * @param tasks        All loaded My Work tasks (across pages).
 * @param activeSprints The active-sprint cards from the first page.
 * @param dueTodayCount Server due-today count.
 * @param signals      Optional cross-program aggregates (first page only, #1236).
 * @returns 2 to 4 cards, already in render order (worst signal leads).
 */
export function buildMyWorkFocusCards(
  tasks: MyWorkTask[],
  activeSprints: MyWorkActiveSprint[],
  dueTodayCount: number,
  signals?: MyWorkSignals,
): MyWorkFocusCard[] {
  const blockedCount = tasks.filter((t) => t.is_blocked).length;
  const criticalCount = tasks.filter((t) => t.is_critical).length;
  const openCount = tasks.filter((t) => OPEN_STATUSES.has(t.status)).length;

  const cards: MyWorkFocusCard[] = [
    needsAttentionCard(blockedCount, criticalCount, signals?.schedule_health),
    // Card 2 is method-driven: an active sprint owns the slot, else the
    // critical-path count stands in.
    activeSprints.length > 0
      ? sprintCard(tasks, activeSprints, signals)
      : criticalPathCard(criticalCount),
  ];

  // ── Card 3: Your load ───────────────────────────────────────────────────
  // Honest cross-program load = your open assigned-task count. No utilization %
  // is available across programs, so we count work rather than capacity. Drop
  // the card entirely (2-up) when there is no open work to weigh.
  if (openCount > 0) {
    cards.push({
      key: 'load',
      label: 'Your load',
      value: String(openCount),
      delta: dueTodayCount > 0 ? `${dueTodayCount} due today` : 'open tasks',
      variant: 'neutral',
    });
  }

  // ── Card 4: Load vs target (#1912) ──────────────────────────────────────
  // Your own allocation vs your own capacity for the lead sprint — appended only
  // when the server backs it with a real utilization computation (rule 120).
  const utilization = utilizationCard(signals?.utilization);
  if (utilization) cards.push(utilization);

  return cards;
}

/**
 * Card 1 — blocked work leads, then critical-path work, then the calm state.
 *
 * The value counts both, so the variant and delta name *which* of the two is
 * driving it; a blocked task always outranks a merely-critical one.
 */
function needsAttentionCard(
  blockedCount: number,
  criticalCount: number,
  health: MyWorkSignals['schedule_health'],
): MyWorkFocusCard {
  let variant: OverviewMetricVariant = 'on-track';
  let delta = 'nothing flagged';
  if (blockedCount) {
    variant = 'critical';
    delta = `${blockedCount} blocked`;
  } else if (criticalCount) {
    variant = 'at-risk';
    delta = 'on the critical path';
  }

  const card: MyWorkFocusCard = {
    key: 'needs_attention',
    label: 'Needs attention',
    value: String(blockedCount + criticalCount),
    delta,
    variant,
  };
  // Real cross-program schedule-health figure (#1236) as a labeled detail line —
  // separate tone so it never masks the blocked/critical value color above it.
  if (health) {
    const band = HEALTH_BAND[health.band];
    card.detail = {
      text: `Schedule ${band.label.toLowerCase()} · ${health.project_count} project${
        health.project_count === 1 ? '' : 's'
      }`,
      tone: band.tone,
    };
  }
  return card;
}

/** Card 2a — the soonest-ending active sprint, the one whose clock matters most. */
function sprintCard(
  tasks: MyWorkTask[],
  activeSprints: MyWorkActiveSprint[],
  signals: MyWorkSignals | undefined,
): MyWorkFocusCard {
  const sprint = [...activeSprints].sort((a, b) => a.days_remaining - b.days_remaining)[0];
  // Approximate completion as the share of this user's open work that is NOT
  // in this sprint — an honest local signal (we have no server burndown
  // cross-program). When we can't infer any progress the spark sits low.
  const sprintTasks = tasks.filter((t) => t.sprint_id === sprint.id);
  const sprintOpen = sprintTasks.filter((t) => OPEN_STATUSES.has(t.status)).length;
  const completedShare = sprintTasks.length
    ? (sprintTasks.length - sprintOpen) / sprintTasks.length
    : 0;
  // Prefer the server's real burndown series (#1236) when it is for THIS lead
  // sprint; else fall back to the honest direction-only completion ramp.
  const burndown =
    signals?.sprint_burndown?.sprint_id === sprint.id ? signals.sprint_burndown : undefined;
  const realSpark = burndown
    ? burndownSpark(burndown.series, burndown.committed_points)
    : undefined;

  return {
    key: 'sprint',
    label: sprint.name,
    value: `${sprint.days_remaining}d`,
    delta: sprintDaysDelta(sprint.days_remaining),
    variant: sprint.days_remaining <= 1 ? 'at-risk' : 'neutral',
    spark: realSpark ?? sprintSpark(completedShare),
    // Real burn pace as the detail line — omitted when there's no baseline.
    detail: burndown ? burnPaceDetail(burndown.burn_status, burndown.trend_points) : undefined,
  };
}

function sprintDaysDelta(daysRemaining: number): string {
  if (daysRemaining === 1) return '1 day left';
  if (daysRemaining <= 0) return 'ends today';
  return 'days left';
}

/** Card 2b — the fallback when no sprint is active. */
function criticalPathCard(criticalCount: number): MyWorkFocusCard {
  return {
    key: 'critical_path',
    label: 'On the critical path',
    value: String(criticalCount),
    delta: criticalCount ? 'a delay here slips the date' : 'none of yours',
    variant: criticalCount ? 'at-risk' : 'neutral',
  };
}

/**
 * The focus-row heading: "Needs attention" when any focus card is at-risk or
 * critical, otherwise the calm "Your day". Mirrors overviewMetrics.focusHeading.
 */
export function myWorkFocusHeading(cards: MyWorkFocusCard[]): string {
  const hasProblem = cards.some((c) => c.variant === 'at-risk' || c.variant === 'critical');
  return hasProblem ? 'Needs attention' : 'Your day';
}
