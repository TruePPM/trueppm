import type { SprintOutcome } from '@/hooks/useSprints';
import { SIGNAL_PRIVACY_CHIP } from '@/components/SignalPrivacyNote';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

const GOAL = { MET: 'Met', PARTIAL: 'Partial', MISSED: 'Missed' } as const;
const DISPOSITION = {
  carried: 'Carried over',
  dropped: 'Dropped',
  completed: 'Completed',
} as const;

export interface SprintSummaryData {
  title: string;
  window: string;
  goal: string;
  cards: { label: string; value: string }[];
  /** A sentence in place of the list, when there is no list. */
  didntShipNote: string | null;
  didntShip: { id: string; title: string; points: string; disposition: string }[];
  /** The server omitted the velocity block for this reader (ADR-0104). */
  velocitySuppressed: boolean;
}

/**
 * The closed-sprint summary as printed. Every figure is the one the viewer's own
 * outcome payload carries: a velocity block the server omitted prints as withheld,
 * never as a dash or a zero.
 */
export function buildSprintSummaryData(outcome: SprintOutcome): SprintSummaryData {
  const c = outcome.commitment;
  const sum = outcome.didnt_ship_summary;
  const withheld = outcome.velocity == null;
  const pts = (v: number | null) => (v == null ? '—' : `${v} pts`);
  const gated = (v: number | null) => (v == null && withheld ? SIGNAL_PRIVACY_CHIP : pts(v));
  // Same source as the page's "Rolled over" card (#1097).
  const rolled =
    outcome.outcome_recorded && sum.carried_points != null
      ? pts(sum.carried_points)
      : outcome.outcome_recorded && withheld
        ? SIGNAL_PRIVACY_CHIP
        : '—';
  const delta = outcome.velocity?.velocity_delta_points;
  const ratio =
    c.completion_ratio_points == null ? '' : ` (${Math.round(c.completion_ratio_points * 100)}%)`;

  return {
    title: outcome.name,
    window: `${fmtUtcMedium(outcome.start_date)} – ${fmtUtcMedium(outcome.finish_date)}`,
    goal: outcome.goal,
    cards: [
      { label: 'Goal', value: outcome.goal_outcome ? GOAL[outcome.goal_outcome] : 'Not recorded' },
      { label: 'Committed', value: pts(c.committed_points) },
      { label: 'Completed', value: `${pts(c.completed_points)}${ratio}` },
      { label: 'Rolled over', value: rolled },
      {
        label: 'Velocity Δ',
        value: withheld
          ? SIGNAL_PRIVACY_CHIP
          : delta == null
            ? '—'
            : `${delta > 0 ? '+' : ''}${delta} pts`,
      },
    ],
    didntShipNote: !outcome.outcome_recorded
      ? 'Per-task membership was not recorded when this closed.'
      : outcome.didnt_ship.length === 0
        ? 'Everything committed shipped.'
        : null,
    didntShip: outcome.outcome_recorded
      ? outcome.didnt_ship.map((it) => ({
          id: it.task_qualified_id || it.task_short_id,
          title: it.task_title,
          points: it.story_points == null ? (withheld ? '' : '—') : gated(it.story_points),
          disposition: it.disposition ? DISPOSITION[it.disposition] : '',
        }))
      : [],
    velocitySuppressed: withheld,
  };
}
