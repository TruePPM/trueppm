import type { MilestoneForecast } from '@/types';

/** A current, medium-confidence velocity band. */
export function makeMilestoneForecast(over: Partial<MilestoneForecast> = {}): MilestoneForecast {
  return {
    status: 'computed',
    reason: null,
    p50: '2026-07-01',
    p80: '2026-07-08',
    confidence: 'medium',
    basis: 'velocity_band',
    as_of: '2026-06-12T17:00:00Z',
    as_of_sprint_name: 'Sprint 13',
    age_days: 3,
    is_stale: false,
    stale_reason: null,
    definition: 'How steady the forecast is. It is not the probability of meeting the date.',
    ...over,
  };
}

/** The explicit "there is no band, and here is why" state. */
export function notComputedForecast(reason: string): MilestoneForecast {
  return makeMilestoneForecast({
    status: 'not_computed',
    reason,
    p50: null,
    p80: null,
    confidence: null,
    basis: null,
    as_of: null,
    as_of_sprint_name: null,
    age_days: null,
  });
}
