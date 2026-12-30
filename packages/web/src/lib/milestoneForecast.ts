import type { MilestoneForecast } from '@/types';
import { fmtUtcShort } from '@/lib/formatUtcDate';

const TIER_LABEL = { high: 'High', medium: 'Medium', low: 'Low' } as const;

/** What a surface prints for a milestone's band. Either a band or the reason for none. */
export type MilestoneForecastText =
  | {
      computed: true;
      /** The server's tier: `Medium`. */
      tier: string;
      /** Both dates and how they were made: `est. Jul 1 – Jul 8 (velocity estimate)`. */
      dates: string;
      /** `as of Sprint 13, 3 days ago`. */
      asOf: string;
      /** Why the band is out of date, or null while it is current. */
      stale: string | null;
      definition: string;
    }
  | { computed: false; reason: string };

function notComputedReason(reason: string | null, iteration: string): string {
  switch (reason) {
    case 'no_sprint_bound':
      return `no ${iteration} is bound to it`;
    case 'no_forecast_yet':
      return `no forecast has been made since its ${iteration} was bound`;
    case 'no_computed_finish':
      return 'it had no computed finish date';
    case 'no_range':
      return 'too little history, no points left, or recent sprint results too low or too uneven to give a range';
    default:
      return 'no reason given';
  }
}

function age(days: number | null): string {
  if (days === null) return '';
  if (days <= 0) return 'today';
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/**
 * The words for a milestone's forecast, shared by every surface that shows one.
 *
 * The two dates are named P50 and P80 only when a simulation made them. A band taken from
 * recent sprints is an estimate, and percentile names would claim a distribution that
 * nobody sampled (web rules 166 and 223). Nothing here derives a date or a tier.
 *
 * Returns null for a payload with no `forecast`, which an older API sends.
 *
 * @param iteration The project's own lowercase word for a sprint.
 * @param formatDate Date style; an export passes one that carries the year.
 */
export function milestoneForecastText(
  forecast: MilestoneForecast | null | undefined,
  iteration = 'sprint',
  formatDate: (iso: string) => string = fmtUtcShort,
): MilestoneForecastText | null {
  if (!forecast) return null;
  const { p50, p80, confidence } = forecast;
  if (forecast.status !== 'computed' || !p50 || !p80 || !confidence) {
    return { computed: false, reason: notComputedReason(forecast.reason, iteration) };
  }
  const when = [forecast.as_of_sprint_name, age(forecast.age_days)].filter(Boolean).join(', ');
  return {
    computed: true,
    tier: TIER_LABEL[confidence],
    dates:
      forecast.basis === 'monte_carlo'
        ? `P50 ${formatDate(p50)} · P80 ${formatDate(p80)}`
        : `est. ${formatDate(p50)} – ${formatDate(p80)} (velocity estimate)`,
    asOf: when ? `as of ${when}` : '',
    stale: !forecast.is_stale
      ? null
      : forecast.stale_reason === 'finish_moved'
        ? 'Out of date: the plan has moved since'
        : `Out of date: more than one ${iteration} old`,
    definition: forecast.definition,
  };
}
