import type { MonteCarloResult } from '@/types';

/**
 * The caveat under a lead figure that no longer describes the plan. The verdict is
 * the server's (`forecastStaleness`, #3140) and `unknown` earns no claim, as on the
 * schedule forecast bar. Word plus glyph, never color alone (rule 120).
 */
export function stalenessCaveat(
  mc: Pick<MonteCarloResult, 'forecastStaleness' | 'velocitySaturatedRuns'>,
): string[] {
  const out: string[] = [];
  if (mc.forecastStaleness === 'aged') out.push('Stale — rerun for updated forecast');
  else if (mc.forecastStaleness === 'projectChanged') out.push('Edited since this run');
  if (mc.velocitySaturatedRuns && mc.velocitySaturatedRuns > 0)
    out.push('Lower bound — some runs hit the velocity limit');
  return out;
}
