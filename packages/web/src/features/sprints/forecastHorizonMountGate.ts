/**
 * Mount gate behind `ForecastHorizonHelp` (#2495, #2653).
 *
 * `ForecastHorizonHelp`'s mount list used to be entirely hand-maintained, with
 * nothing tying "renders a clamped-sampler forecast" to "carries the floor
 * caveat" — #2643 and #2653 each independently found a site that had drifted off
 * the list. This module is the pure predicate behind that gate, factored out of
 * `ForecastHorizonHelp.test.tsx` so it can be exercised against a synthetic
 * violation (proving it actually fires) as well as against the real source tree.
 *
 * The signal is deliberately narrow: a source file that calls `useSprintForecast(`
 * — the hook backed by `GET /projects/{id}/sprint-forecast/`, whose velocity and
 * throughput readings both come from a clamped-horizon bootstrap sampler
 * (`_sample_backlog_sprint_counts` and the weekly throughput sampler; see #2469)
 * — must also mount `<ForecastHorizonHelp` somewhere in the same file.
 *
 * This is narrower than "renders any velocity/throughput-flavored number" on
 * purpose. `useProjectForecast`'s `sprints_to_complete_low/high` (consumed by
 * `VelocityForecastLine` and `MilestoneBridgeForecast`) is a *different*,
 * unclamped computation — `_sprints_to_complete` is a plain avg±1σ division with
 * no resampling and no horizon — and does not carry the bias this component
 * exists to caveat. Flagging those sites would force a mount whose copy
 * ("each run re-samples past sprints...", "stops at a fixed sprint horizon")
 * misdescribes the mechanism; see the #2653 scope-boundary tests in
 * `VelocityForecastLine.test.tsx` and `MilestoneBridgeForecast.test.tsx`.
 *
 * A `.ts` module cannot mount anything, so a hook that wraps the read passes the
 * obligation on: every file calling that hook must mount the caveat, through as
 * many `.ts` wrappers as there are.
 */
export function findMissingForecastHorizonMounts(files: Record<string, string>): string[] {
  // ForecastHorizonHelp's own module and this one name the identifiers without
  // rendering a forecast; test files are covered by the components they test.
  const sources = Object.entries(files).filter(
    ([path]) =>
      !path.includes('ForecastHorizonHelp') &&
      !path.includes('forecastHorizonMountGate') &&
      !path.includes('.test.'),
  );
  const offenders = new Set<string>();
  const reads = ['useSprintForecast'];
  for (const read of reads) {
    // A call, not the hook's own declaration.
    const call = new RegExp(`(?<!function )\\b${read}\\(`);
    for (const [path, source] of sources) {
      if (!call.test(source)) continue;
      if (path.endsWith('.ts')) {
        const wrappers = [...source.matchAll(/export (?:function|const) (use\w+)/g)].map(
          (match) => match[1],
        );
        // A `.ts` caller with no hook to follow would hide the forecast from this scan.
        if (wrappers.length === 0) offenders.add(path);
        for (const wrapper of wrappers) if (!reads.includes(wrapper)) reads.push(wrapper);
      } else if (!/<ForecastHorizonHelp\b/.test(source)) {
        offenders.add(path);
      }
    }
  }
  return [...offenders];
}
