import { useEffect, useRef, useState } from 'react';
import type { ProductBacklog } from './types';

/** How long a just-created item is waited for before the drawer request is dropped. */
export const PENDING_OPEN_MS = 10_000;

/**
 * Open a just-created backlog item's drawer once the refetched row is loaded (#2917).
 *
 * The create returns an id before the backlog has the row, so deciding at response time
 * is too early: the user may be typing again by the time the drawer can mount and take
 * focus. `open` therefore runs when the row arrives, with the current render's state.
 * An id that never arrives (past the loaded page, failed refetch) is dropped after
 * {@link PENDING_OPEN_MS}, so a much later page load cannot pop a drawer.
 *
 * Returns the setter: pass an id to request an open, `null` to cancel one.
 */
export function useOpenWhenLoaded(
  backlog: ProductBacklog | undefined,
  open: (id: string) => void,
): (id: string | null) => void {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const arrived =
    pendingId !== null &&
    backlog !== undefined &&
    [...backlog.epics.flatMap((g) => g.stories), ...backlog.ungrouped].some(
      (s) => s.id === pendingId,
    );

  useEffect(() => {
    if (pendingId === null) return undefined;
    if (arrived) {
      setPendingId(null);
      openRef.current(pendingId);
      return undefined;
    }
    const t = setTimeout(() => setPendingId(null), PENDING_OPEN_MS);
    return () => clearTimeout(t);
  }, [pendingId, arrived]);

  return setPendingId;
}
