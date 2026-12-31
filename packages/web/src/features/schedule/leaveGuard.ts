/**
 * leaveGuard — lets a control that leaves a surface without a router navigation
 * (a toast action, the layout switch) ask whoever is holding unsaved text first.
 * Every `useUnsavedChangesGuard` surface registers; a task surface that guards
 * unsent composer text registers its own.
 *
 * A registry rather than a prop: a toast outlives the row that raised it, so a
 * callback captured at flag time would read stale dirty state after the drawer
 * closed, swapped task or remounted. Every host registers on mount and answers
 * from its current state at click time.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

type LeaveGuard = (next: () => void) => void;

const guards = new Set<LeaveGuard>();

/** Run `proceed` once every registered host has let go (clean, or Discard). */
export function requestLeave(proceed: () => void): void {
  const step = ([head, ...tail]: LeaveGuard[]): void => {
    if (head) head(() => step(tail));
    else proceed();
  };
  step([...guards]);
}

/**
 * Register the calling surface with {@link requestLeave}. While `dirty`, a leave
 * is parked and `guardOpen` is true until `keepEditing` or `discard`. `onLeave`
 * tears the surface down, on a clean leave and on Discard alike.
 */
export function useLeaveGuard({ dirty, onLeave }: { dirty: boolean; onLeave?: () => void }) {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const latest = useRef({ dirty, onLeave });
  latest.current = { dirty, onLeave };

  useEffect(() => {
    const guard: LeaveGuard = (next) => {
      if (latest.current.dirty) {
        setPending(() => next);
        return;
      }
      latest.current.onLeave?.();
      next();
    };
    guards.add(guard);
    return () => void guards.delete(guard);
  }, []);

  const keepEditing = useCallback(() => setPending(null), []);
  const discard = useCallback(() => {
    setPending(null);
    latest.current.onLeave?.();
    pending?.();
  }, [pending]);

  return { guardOpen: pending !== null, keepEditing, discard };
}
