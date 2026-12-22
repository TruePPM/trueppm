/**
 * Board sprint header bar (#1138, ADR-0123).
 *
 * Rendered above the board grid ONLY when a sprint is selected. Shows the
 * sprint's name, date range, a "Day N of M" timebox counter, the sprint goal,
 * and a compact burndown wired to the selected sprint.
 *
 * The meta line ("{name} · {range} · Day N of M") is exposed to assistive tech
 * as a single accessible string (the `·` separators are `aria-hidden`); the
 * dates/counter use `neutral-text-secondary` (readable de-emphasis), NEVER
 * `neutral-text-disabled` (rule 169). The goal carries its full text in both
 * `title` and `aria-label` so the truncated one-line render stays accessible
 * (rule 161).
 */
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ChevronDownIcon, ChevronUpIcon, TargetIcon } from '@/components/Icons';
import { compactBurnCaption } from '@/features/reports/burnChartData';
import { useBurnChartData } from '@/features/reports/useBurnChartData';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { fmtUtcShort } from '@/lib/formatUtcDate';

import type { ApiSprint } from '@/types';
import { sprintTimebox } from './sprintTimebox';

// Lazy so Recharts stays out of the Board chunk until a burndown renders (#1536);
// BurnChart is the only other Recharts importer on this route. The fallback
// below must match CompactBurnChart's footprint (220x64 plot + 4px gap + 16px
// caption) so the header does not reflow when the chunk resolves.
const BurnChart = lazy(() =>
  import('@/features/reports/BurnChart').then((m) => ({ default: m.BurnChart })),
);

interface BoardSprintHeaderProps {
  sprint: ApiSprint;
  projectId: string;
  /** Opens the daily-standup walk-the-board mode (issue 1278). Omitted → button hidden. */
  onOpenStandup?: () => void;
}

/** Format the sprint window as "Mar 4 – Mar 17" (mirrors BoardSprintSwitcher). */
function dateRange(sprint: ApiSprint): string {
  return `${fmtUtcShort(sprint.start_date)} – ${fmtUtcShort(sprint.finish_date)}`;
}

/** Format an ISO date as "Mar 17" for the "Completed {finish}" copy. */
function shortDate(iso: string): string {
  return fmtUtcShort(iso);
}

export function BoardSprintHeader({ sprint, projectId, onOpenStandup }: BoardSprintHeaderProps) {
  const itl = useIterationLabel(projectId);
  const range = dateRange(sprint);
  const tb = sprintTimebox(sprint.start_date, sprint.finish_date);

  // Day-N-of-M ribbon copy is phase-aware: a not-yet-started sprint counts down,
  // a finished one reads "Completed {finish}", and an in-flight one shows the day.
  const counter =
    tb.phase === 'before'
      ? `Starts in ${daysUntilStart(sprint.start_date)} days`
      : tb.phase === 'after'
        ? `Completed ${shortDate(sprint.finish_date)}`
        : `Day ${tb.dayN} of ${tb.totalDays}`;

  const goal = sprint.goal.trim();

  // Collapsed by default so the columns start near the top of the board; the
  // choice persists per browser, like the Board's other view preferences.
  const [expanded, setExpanded] = useState(readExpanded);
  // The two states render different trees, so the toggle remounts; hand focus to
  // its replacement or a keyboard user is dropped to the top of the page.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const toggled = useRef(false);
  useEffect(() => {
    if (toggled.current) toggleRef.current?.focus();
  }, [expanded]);
  const toggle = () => {
    toggled.current = true;
    const next = !expanded;
    setExpanded(next);
    try {
      window.localStorage.setItem(EXPANDED_KEY, String(next));
    } catch {
      // Storage unavailable (private mode): the choice lasts for this visit.
    }
  };

  const burn = useBurnChartData({
    projectId,
    sprintId: sprint.id,
    variant: 'burndown',
    metric: 'points',
  });
  // No reading while the burndown is loading or failed: a caption built from a
  // missing series would state a remaining figure nobody measured.
  const caption =
    burn.isLoading || burn.isError || !burn.sprint
      ? null
      : compactBurnCaption({
          sprint: burn.sprint,
          metric: burn.effectiveMetric,
          points: burn.points,
          sprintHasNoRealData: burn.sprintHasNoRealData,
        });
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;

  const standup = onOpenStandup && (
    <button
      type="button"
      onClick={onOpenStandup}
      className="flex min-h-[44px] shrink-0 items-center rounded-control border border-neutral-border px-4 text-sm font-medium text-neutral-text-primary transition-colors hover:bg-neutral-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 md:min-h-8"
    >
      <span aria-hidden="true">▶ </span>Standup
    </button>
  );

  const disclosureClass =
    'flex min-h-[44px] items-center gap-2 rounded-control text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 md:min-h-8';

  if (!expanded) {
    return (
      <div className="flex items-center gap-3 border-b border-neutral-border bg-neutral-surface px-4 py-1">
        <button
          type="button"
          ref={toggleRef}
          onClick={toggle}
          aria-expanded={false}
          className={`${disclosureClass} min-w-0 flex-1`}
        >
          <Chevron className="h-4 w-4 shrink-0 text-neutral-text-secondary" aria-hidden="true" />
          <span className="truncate font-semibold text-neutral-text-primary">{sprint.name}</span>
          <span className="shrink-0 text-neutral-text-secondary">· {counter}</span>
          {goal !== '' && (
            <span
              data-testid="sprint-goal"
              title={goal}
              className="hidden min-w-0 truncate text-neutral-text-secondary md:block"
            >
              · {goal}
            </span>
          )}
          {caption && (
            <span className="shrink-0 text-neutral-text-secondary">
              · {caption.lead}
              {caption.num && (
                <span className="tppm-mono text-neutral-text-primary">{caption.num}</span>
              )}
              {caption.trail}
            </span>
          )}
        </button>
        {standup}
      </div>
    );
  }

  return (
    <div className="border-b border-neutral-border bg-neutral-surface px-4 py-3">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <button
            type="button"
            ref={toggleRef}
            onClick={toggle}
            aria-expanded={true}
            className={disclosureClass}
          >
            <Chevron className="h-4 w-4 shrink-0 text-neutral-text-secondary" aria-hidden="true" />
            <span className="font-medium text-neutral-text-secondary">Hide {itl.lower} details</span>
          </button>
          <p
            className="flex flex-wrap items-center gap-x-2 text-sm"
            // The whole meta line reads as ONE string to a screen reader. aria-label
            // on a non-widget element does NOT suppress descendant text traversal in
            // NVDA/JAWS, so every visible child is aria-hidden to avoid a double read
            // (rule 171); the dot separators are decorative either way.
            aria-label={`${sprint.name}, ${range}, ${counter}`}
          >
            <span aria-hidden="true" className="font-semibold text-neutral-text-primary">
              {sprint.name}
            </span>
            <span aria-hidden="true" className="text-neutral-text-secondary">
              ·
            </span>
            <span aria-hidden="true" className="text-neutral-text-secondary">
              {range}
            </span>
            <span aria-hidden="true" className="text-neutral-text-secondary">
              ·
            </span>
            <span aria-hidden="true" className="text-neutral-text-secondary">
              {counter}
            </span>
          </p>

          {goal !== '' && (
            <p
              data-testid="sprint-goal"
              className="mt-1 flex items-center gap-1.5 text-sm text-neutral-text-secondary"
            >
              <TargetIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span role="img" className="truncate" title={goal} aria-label={goal}>
                {goal}
              </span>
            </p>
          )}
        </div>

        {/* Standup entry + compact burndown (right) */}
        <div className="flex shrink-0 items-center gap-3">
          {standup}
          <Suspense
            fallback={
              <div
                className="h-[84px] w-[220px] motion-safe:animate-pulse rounded-control bg-neutral-surface-sunken"
                aria-hidden="true"
              />
            }
          >
            <BurnChart compact sprintId={sprint.id} projectId={projectId} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

const EXPANDED_KEY = 'trueppm.board.sprintHeader.expanded';

function readExpanded(): boolean {
  try {
    return window.localStorage.getItem(EXPANDED_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Whole days from local today to the sprint start (used only in 'before' phase). */
function daysUntilStart(startIso: string): number {
  const start = new Date(startIso + 'T00:00:00');
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((start.getTime() - today.getTime()) / 86_400_000));
}
