import { useEffect, useMemo, useRef, useState } from 'react';
import type { Task, TaskLink } from '@/types';
import { buildChainAdjacency, resolveChain, type DependencyChain } from './dependencyChain';

/**
 * Hover-driven chain highlight (#475). Resolves the predecessor and successor
 * chain reachable from the currently hovered task, coalesced through
 * requestAnimationFrame so rapid mousemove-driven hover changes never run BFS
 * more than once per frame.
 *
 * Two compute steps:
 *   1. Adjacency map (memoized on `links`): O(V + E) Map<taskId, string[]>.
 *   2. BFS from `hoveredId` (rAF-coalesced): O(V + E) worst case; sub-millisecond
 *      at 500 tasks per architect Q6.
 *
 * Hovered id comes from React row callbacks (TaskListRow.onMouseEnter /
 * onFocus → ScheduleView state); the engine doesn't drive hover itself. The
 * resulting chain is fed back to the canvas via `engine.setHoverChain` and to
 * the task-list panel via `focusChainIds`.
 */

export type { DependencyChain };

const EMPTY_CHAIN: DependencyChain = {
  hoveredId: null,
  predecessors: new Set(),
  successors: new Set(),
  chain: new Set(),
};

/**
 * Settle delay before a hover transition activates the chain (ms). Mouse
 * sweeps across rows shouldn't fire the chain on every passing row — only
 * once the cursor pauses for this long. Set to feel snappy on intent without
 * triggering on incidental movement. Clearing (taskId → null) is immediate
 * so leaving the canvas drops the chain without lag.
 */
const HOVER_SETTLE_MS = 80;

/**
 * Compute the chain reachable from `hoveredId`, debounced with a small
 * settle delay so rapid mouse sweeps don't fire the chain on every row the
 * cursor crosses. Clearing the hover (taskId becomes null) is immediate.
 *
 * Returns the empty chain when `hoveredId` is null.
 */
export function useDependencyHover(
  hoveredId: string | null,
  links: TaskLink[],
  tasks: readonly Task[],
): DependencyChain {
  const adjacency = useMemo(() => buildChainAdjacency(links, tasks), [links, tasks]);

  // Debounce hover activation; clear immediately.
  const [coalesced, setCoalesced] = useState<string | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    if (hoveredId === null) {
      // Drop the chain right away — no settle delay on clear.
      setCoalesced(null);
      return;
    }
    pendingTimerRef.current = setTimeout(() => {
      pendingTimerRef.current = null;
      setCoalesced(hoveredId);
    }, HOVER_SETTLE_MS);
    return () => {
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current);
        pendingTimerRef.current = null;
      }
    };
  }, [hoveredId]);

  return useMemo(
    () => (coalesced ? resolveChain(coalesced, adjacency) : EMPTY_CHAIN),
    [coalesced, adjacency],
  );
}
