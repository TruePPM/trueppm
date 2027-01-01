import { useProjectForecast, useSprintForecast } from '@/hooks/useSprints';

/** The team's own P80, for a project whose finish the server forecasts from velocity. */
export interface TeamHeadline {
  p80: string;
  /** Some runs reached the end of the simulated sprints, so the date is a lower bound. */
  orLater: boolean;
  /** The server's `horizon_saturated` as sent, for the horizon help: null is unknown. */
  saturated: boolean | null;
}

/**
 * Which forecast the project header states, as the server chose it (ADR-1485 D4).
 *
 * `team` is set only when the server names team velocity AND a velocity P80 exists.
 * Everything else (the schedule kind, a failed or withheld read) leaves the header on the
 * schedule's own date, which it can label truthfully without knowing the kind.
 *
 * `settled` is false until the kind is known, so a header never states one forecast and
 * then replaces it with the other.
 */
export function useHeadlineForecast(projectId: string): {
  settled: boolean;
  team: TeamHeadline | null;
} {
  const kind = useProjectForecast(projectId);
  const isTeam = kind.data?.headline_forecast_kind === 'team_velocity';
  const velocity = useSprintForecast(projectId, { enabled: isTeam });
  const p80 = isTeam ? velocity.data?.p80_date : null;
  return {
    settled: !kind.isLoading && !(isTeam && velocity.isLoading),
    team: p80
      ? {
          p80,
          orLater: velocity.data?.horizon_saturated === true,
          saturated: velocity.data?.horizon_saturated ?? null,
        }
      : null,
  };
}
