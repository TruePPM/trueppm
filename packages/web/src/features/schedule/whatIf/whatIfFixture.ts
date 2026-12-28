import type { MonteCarloWhatIfResponse } from '@/api/types';

/** A +5 day what-if that moves every finish and the critical path. */
export function whatIfResponse(
  extra: Partial<MonteCarloWhatIfResponse> = {},
): MonteCarloWhatIfResponse {
  return {
    task_id: 'frame',
    qualified_id: 'WHAT-T-2',
    applied: { base_duration_days: 5, duration_delta_days: 5, new_duration_days: 10 },
    current: {
      p50: '2027-06-04',
      p80: '2027-06-11',
      p95: '2027-06-18',
      p50_at_day_start: false,
      p80_at_day_start: false,
      p95_at_day_start: false,
      cpm_finish: '2027-06-02',
      cpm_finish_at_day_start: false,
      critical_path: ['pour'],
      critical_path_qualified_ids: ['WHAT-T-1'],
    },
    whatif: {
      p50: '2027-06-11',
      p80: '2027-06-18',
      p95: '2027-06-28',
      p50_at_day_start: false,
      p80_at_day_start: false,
      p95_at_day_start: false,
      cpm_finish: '2027-06-09',
      cpm_finish_at_day_start: false,
      critical_path: ['frame'],
      critical_path_qualified_ids: ['WHAT-T-2'],
    },
    critical_path_changed: true,
    delta_vs_current: { p50: 7, p80: 7, p95: 10, cpm_finish: 7 },
    n_simulations: 1000,
    seed: 993993,
    cpm_status_date: '2027-05-03',
    mc_status_date: '2027-05-03',
    external_inputs: null,
    ...extra,
  };
}
