/**
 * Tap-to-pin for the dependency-chain highlight (#481): the touch stand-in for
 * hover (#475). A tap pins a task's chain; hover still wins while present, so
 * mouse and keyboard behavior is unchanged.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';

/** Pin state machine: the same task or empty space unpins, another task re-pins. */
export function nextPin(pinned: string | null, tapped: string | null): string | null {
  return tapped === null || tapped === pinned ? null : tapped;
}

const INTERACTIVE = 'button, input, select, textarea, a, [role="menu"], [role="dialog"]';

export function useTapPin(setHoveredTaskId: (id: string | null) => void) {
  const [pinnedTaskId, setPinnedTaskId] = useState<string | null>(null);
  const pinnedRef = useRef<string | null>(null);
  // True while the last input was a finger. A tap also emulates mouseenter and
  // focus on the row, with no matching leave: taken as hover, that would keep
  // the chain lit after the pin is cleared.
  const touchRef = useRef(false);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      touchRef.current = e.pointerType === 'touch';
    };
    const onKey = () => {
      touchRef.current = false;
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('pointermove', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);

  const onHover = useCallback(
    (id: string | null) => setHoveredTaskId(touchRef.current ? null : id),
    [setHoveredTaskId],
  );

  const clearPin = useCallback(() => {
    pinnedRef.current = null;
    setPinnedTaskId(null);
  }, []);

  /** Apply one tap (`null` = outside any task). Returns the resulting pin. */
  const tap = useCallback(
    (taskId: string | null) => {
      const next = nextPin(pinnedRef.current, taskId);
      pinnedRef.current = next;
      setPinnedTaskId(next);
      setHoveredTaskId(null);
      return next;
    },
    [setHoveredTaskId],
  );

  /** Capture-phase click on the split pane: taps in the task list only (the canvas
   *  reports its own taps through the engine's `task-tap`). */
  const onOutlineClickCapture = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (!touchRef.current) return;
      const target = e.target as Element;
      // Portaled menus bubble through the React tree but are not in the pane.
      if (!e.currentTarget.contains(target)) return;
      if (!target.closest('[role="treegrid"]') || target.closest(INTERACTIVE)) return;
      tap(target.closest('[data-row-id]')?.getAttribute('data-row-id') ?? null);
    },
    [tap],
  );

  return { pinnedTaskId, tap, clearPin, onHover, onOutlineClickCapture };
}
