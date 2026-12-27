import type { Unscheduled } from '../unscheduled/useUnscheduled';
import { PLACEABLE, UNLINKED } from '../unscheduled/wording';

export interface UndatedStop {
  id: string;
  /** "Can be placed, 1 of 3": which diagnosis the walk is in, and where. */
  status: string;
}

/**
 * The next stop of F7 (⇧F7 backward): every task the strip counts, Can be placed first
 * and then Not linked, wrapping at the ends (#2733, #2986).
 *
 * It walks the server's lists rather than testing rows, so it stops on exactly the tasks
 * the two counts are counting. F7 and not F8, which is "next unresolved @owner" (#2727).
 */
export function nextUndated(
  data: Pick<Unscheduled, 'placeable' | 'unlinked_ids'> | undefined,
  currentId: string | null,
  direction: 'forward' | 'backward',
): UndatedStop | null {
  if (!data) return null;
  const stops = [
    ...data.placeable.map((row, i) => ({
      id: row.id,
      status: `${PLACEABLE.word}, ${i + 1} of ${data.placeable.length}`,
    })),
    ...data.unlinked_ids.map((id, i) => ({
      id,
      status: `${UNLINKED.word}, ${i + 1} of ${data.unlinked_ids.length}`,
    })),
  ];
  if (stops.length === 0) return null;
  const at = stops.findIndex((s) => s.id === currentId);
  if (direction === 'forward') return stops[(at + 1) % stops.length];
  return stops[at <= 0 ? stops.length - 1 : at - 1];
}
