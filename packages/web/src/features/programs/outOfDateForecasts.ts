/**
 * Which forecasts behind the program P80 need rerunning, by project id.
 *
 * Two server lists, one instruction to the reader: a forecast that no longer describes
 * its project's plan (#2408), and one computed before a forecast waited for the other
 * projects it depends on, which can be too early (#5432). A project can be on both.
 */
export function outOfDateForecastIds(
  forecast:
    | {
        projects_with_stale_forecast_ids?: string[];
        projects_ignoring_external_links_ids?: string[];
      }
    | null
    | undefined,
): string[] {
  return [
    ...new Set([
      ...(forecast?.projects_with_stale_forecast_ids ?? []),
      ...(forecast?.projects_ignoring_external_links_ids ?? []),
    ]),
  ];
}
