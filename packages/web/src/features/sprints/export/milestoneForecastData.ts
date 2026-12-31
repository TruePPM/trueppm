import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { milestoneForecastText } from '@/lib/milestoneForecast';
import type { SprintTargetMilestone } from '@/types';

export interface MilestoneForecastPage {
  title: string;
  milestoneDate: string;
  /** The projected dates with their basis beside them, or why there are none. */
  projection: string;
  delta: string | null;
  notes: string[];
}

/**
 * The one-page forecast for a sprint's bound milestone. Dates, tier and delta are
 * the server's (`milestone_confidence.py`); only the wording is chosen here. P50 and
 * P80 are named only for a simulated band (web rules 166 and 223).
 */
export function buildMilestoneForecastData(
  milestone: SprintTargetMilestone,
  iteration = 'sprint',
  scopeDrifted = false,
): MilestoneForecastPage {
  const forecast = milestone.forecast;
  const text = milestoneForecastText(forecast, iteration, fmtUtcMedium);
  const notes: string[] = [];
  let projection = 'No forecast is available.';
  let delta: string | null = null;

  if (text && !text.computed) projection = `No forecast: ${text.reason}.`;
  if (text?.computed) {
    projection = text.dates;
    const days = forecast?.p80_delta_days;
    // The server measures from the milestone's scheduled finish, which can read
    // differently from the date printed here (a Friday finish shown as Monday
    // start-of-day). The sentence prints only when the count equals the calendar
    // days between the two printed dates; a matching sign alone is not enough.
    const printed =
      milestone.finish && forecast?.p80
        ? (Date.parse(forecast.p80.slice(0, 10)) - Date.parse(milestone.finish.slice(0, 10))) /
          86_400_000
        : null;
    if (days != null && (printed === null || days === printed)) {
      const end = forecast?.basis === 'monte_carlo' ? 'P80' : 'The late end of the estimate';
      delta =
        days === 0
          ? `${end} is 0 days from the milestone date.`
          : `${end} is ${Math.abs(days)} calendar ${Math.abs(days) === 1 ? 'day' : 'days'} ${days > 0 ? 'after' : 'before'} the milestone date.`;
    }
    notes.push(`Confidence: ${text.tier}. ${text.definition}`);
    if (text.asOf) notes.push(`Forecast ${text.asOf}.`);
    if (text.stale) notes.push(`${text.stale}.`);
  }
  if (scopeDrifted) notes.push('Scope changed since this milestone was bound.');

  return {
    title: milestone.name,
    milestoneDate: milestone.finish ? fmtUtcMedium(milestone.finish) : 'Not scheduled',
    projection,
    delta,
    notes,
  };
}
