import { createContext } from 'react';
import { PHASE_SWATCHES } from '@/lib/identityColors';

/**
 * The rail's own fixed list, picked by name from the shared set. It is not the
 * whole set on purpose: hashing over `PHASE_SWATCHES` would recolor every rail
 * each time a swatch is appended, and a red (reads as critical) or a gray (reads
 * as inactive) must never be assigned to a phase by chance. Every pair is at
 * least 30 degrees apart in hue so neighboring phases do not look alike.
 */
const RAIL_NAMES: readonly (typeof PHASE_SWATCHES)[number]['name'][] = [
  'Sage',
  'Amber',
  'Violet',
  'Sky blue',
  'Lime',
  'Pink',
];

export const RAIL_PALETTE: readonly string[] = RAIL_NAMES.flatMap((name) =>
  PHASE_SWATCHES.filter((swatch) => swatch.name === name).map((swatch) => swatch.value),
);

/** Return a stable rail color for a given phase ID or name. */
export function phaseColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return RAIL_PALETTE[hash % RAIL_PALETTE.length];
}

/**
 * A color a user picked for a phase in project settings wins over the hash,
 * including the reds and grays the hashed set leaves out: those are excluded
 * so they are never assigned by chance, and a saved one was chosen on purpose.
 */
export function phaseColorResolver(saved: ReadonlyMap<string, string>): (id: string) => string {
  return (id) => saved.get(id) ?? phaseColor(id);
}

/** Board-wide resolver, so cards agree with the lane rail. Hash-only outside a provider. */
export const PhaseColorContext = createContext<(id: string) => string>(phaseColor);
