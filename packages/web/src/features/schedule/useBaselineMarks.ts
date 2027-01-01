import { useEffect, useMemo } from 'react';
import {
  BASELINE_MOVE_THRESHOLDS,
  useBaselineMoves,
  type BaselineMoveThreshold,
} from '@/hooks/useBaselineMoves';
import type { Task } from '@/types';
import type { BaselineMoves, GanttEngine } from './engine';
import { hasBaselineSlipMarks, type BaselineDates } from './engine/GanttRenderer';

const NO_MOVES: BaselineMoves = { byTask: new Map(), all: false };

export interface BaselineMarksInput {
  /** Shell v2. Off, the chart outlines every baselined task, as the previous layout does. */
  enabled: boolean;
  engine: GanttEngine | null;
  projectId: string | null | undefined;
  /** The drawn baseline, null while it is hidden or has no dates yet. */
  baselineId: string | null;
  /** How the legend names a baseline that is not the active one. */
  baselineLabel: string | undefined;
  dates: ReadonlyMap<string, BaselineDates> | null;
  tasks: readonly Task[];
  threshold: BaselineMoveThreshold;
  /** "All baseline bars": outline on-plan tasks too. */
  showAll: boolean;
}

export interface BaselineMarks {
  /** Baseline marks are on the chart, or would be if anything had moved. */
  drawable: boolean;
  /** The legend's words for the outline; undefined leaves its default. */
  label: string | undefined;
  /** Said in place of the outline's entry when no listed task moved far enough. */
  note: string | undefined;
  /** Whichever of the two the legend prints: the toolbar refits when it changes. */
  entry: string | undefined;
  /** A whisker, a signed label or a hollow diamond is drawn. */
  slipShown: boolean;
  /** What the chart was told moved, for the layers that draw beside the marks. */
  moves: BaselineMoves | null;
}

const OUTDATED = ' (out of date)';

/** What the legend calls the outline: "Moved 3+ days from baseline". */
export function baselineMarksLabel(opts: {
  /** Undefined for the active baseline, which needs no name. */
  name: string | undefined;
  threshold: number;
  showAll: boolean;
  failed: boolean;
  /** Drawn from an earlier answer, because the latest read failed. */
  outdated: boolean;
  drawnCount: number | null;
}): string {
  const { name, threshold, showAll, failed, outdated, drawnCount } = opts;
  if (failed) return `${name ?? 'Baseline'}: could not check what moved`;
  if (outdated) return `${baselineMarksLabel({ ...opts, outdated: false })}${OUTDATED}`;
  if (showAll) return name ?? 'Baseline';
  const from = name ?? 'baseline';
  if (drawnCount !== null)
    return `${drawnCount.toLocaleString('en-US')} largest moves from ${from}`;
  return threshold === 1 ? `Moved from ${from}` : `Moved ${threshold}+ days from ${from}`;
}

/**
 * Baseline marks on shell v2: outline a task only where it moved (ADR-1485).
 *
 * If the server cannot say what moved, every bar is outlined and the legend says why.
 * An empty chart would read as "everything is on plan". If it answered before and cannot
 * now, the last answer stays and the legend calls it out of date.
 */
export function useBaselineMarks(input: BaselineMarksInput): BaselineMarks {
  const { enabled, engine, projectId, baselineId, dates, tasks, threshold, showAll } = input;
  const active = enabled && baselineId !== null && dates !== null;
  const { moves, truncated, isError, refreshFailed } = useBaselineMoves(
    projectId,
    baselineId,
    threshold,
    active,
  );
  const marks = useMemo<BaselineMoves | null>(() => {
    if (!enabled) return null;
    if (isError) return { byTask: new Map(), all: true };
    return moves ? { byTask: moves, all: showAll } : NO_MOVES;
  }, [enabled, isError, moves, showAll]);
  useEffect(() => {
    engine?.setBaselineMoves(marks);
  }, [engine, marks]);

  const { baselineLabel } = input;
  return useMemo(() => {
    const drawable = enabled ? active && (moves !== null || isError) : baselineId !== null;
    const slipShown = drawable && hasBaselineSlipMarks(tasks, dates, marks);
    if (!enabled || !drawable) {
      return {
        drawable,
        label: baselineLabel,
        note: undefined,
        entry: baselineLabel,
        slipShown,
        moves: marks,
      };
    }
    const outlined =
      marks?.all === true || tasks.some((t) => dates?.has(t.id) && marks?.byTask.has(t.id));
    const label = baselineMarksLabel({
      name: baselineLabel,
      threshold,
      showAll,
      failed: isError,
      outdated: refreshFailed,
      drawnCount: truncated ? (moves?.size ?? 0) : null,
    });
    const nothing =
      threshold === 1
        ? 'Nothing listed moved from baseline'
        : `Nothing listed moved ${threshold}+ days from baseline`;
    const note = outlined ? undefined : `${nothing}${refreshFailed ? OUTDATED : ''}`;
    return { drawable, slipShown, label, note, entry: note ?? label, moves: marks };
  }, [
    enabled,
    active,
    moves,
    isError,
    refreshFailed,
    truncated,
    baselineId,
    tasks,
    dates,
    marks,
    baselineLabel,
    threshold,
    showAll,
  ]);
}

/** The More menu's rows for the marks; none while there is nothing drawn to change. */
export function baselineMarkItems(opts: {
  shown: boolean;
  /** The phone list draws no baseline marks. */
  phone: boolean;
  threshold: BaselineMoveThreshold;
  showAll: boolean;
  onThreshold: (t: BaselineMoveThreshold) => void;
  onShowAll: (v: boolean) => void;
}) {
  if (!opts.shown || opts.phone) return [];
  return [
    ...BASELINE_MOVE_THRESHOLDS.map((t) => ({
      kind: 'radio' as const,
      label: t === 1 ? 'Mark moves of 1+ working day' : `Mark moves of ${t}+ working days`,
      checked: opts.threshold === t,
      onSelect: () => opts.onThreshold(t),
    })),
    {
      kind: 'checkbox' as const,
      label: 'All baseline bars',
      checked: opts.showAll,
      onSelect: () => opts.onShowAll(!opts.showAll),
    },
  ];
}
