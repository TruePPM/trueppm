import { createContext, useContext } from 'react';

/**
 * Epic id → name lookup for the board card's epic chip.
 *
 * Context rather than a prop for the same reason as `LaneCrumbContext`: the card
 * sits under four memoized layers, and the map changes only when tasks do.
 *
 * Empty by default, and the board provides an empty map under epic grouping,
 * where the lane header already names the epic.
 */
const EpicNameContext = createContext<ReadonlyMap<string, string>>(new Map());

export const EpicNameProvider = EpicNameContext.Provider;

/** The name of a card's parent epic, or null when there is no chip to draw. */
export function useEpicName(epicId: string | null | undefined): string | null {
  const names = useContext(EpicNameContext);
  return epicId ? (names.get(epicId) ?? null) : null;
}
