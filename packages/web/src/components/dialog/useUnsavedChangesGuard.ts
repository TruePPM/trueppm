import { useCallback, useEffect, useState } from 'react';

import { useLeaveGuard } from '@/features/schedule/leaveGuard';

export interface UnsavedChangesGuard {
  /**
   * Attempt to dismiss the surface. If the form is dirty this opens the guard
   * instead of closing; if clean it closes immediately. Wire it to the close
   * button, the scrim/backdrop click, and (by default) the Escape key.
   */
  requestClose: () => void;
  /** True while the unsaved-changes prompt is shown — render the dialog on this. */
  guardOpen: boolean;
  /** Dismiss the prompt and stay in the surface (the safe path). */
  keepEditing: () => void;
  /** Confirm the discard: closes the prompt and runs `onClose`. */
  discard: () => void;
}

export interface UseUnsavedChangesGuardOptions {
  /** Whether the form currently has unsaved edits. */
  dirty: boolean;
  /** The real close handler, invoked on a clean close or a confirmed discard. */
  onClose: () => void;
  /**
   * Install a document-level Escape listener that calls `requestClose`.
   * Defaults to true — matches the per-drawer Escape effect this replaces. Set
   * false when a parent already owns Escape (e.g. a wrapping modal's trap).
   */
  escapeToClose?: boolean;
  /**
   * Also answer `requestLeave` (web-rule 479), so a control that leaves without a
   * router navigation (the layout switch, a toast action) asks this surface first;
   * its Discard runs `onClose`, then leaves. Defaults to true. Set false only for
   * a surface that registers its own `useLeaveGuard`, which would otherwise ask
   * twice.
   */
  guardLeave?: boolean;
}

/**
 * The dismiss-guard half of the standard editable-surface contract
 * (web-rule 217): a dirty surface must prompt an unsaved-changes guard on
 * Esc / scrim / close instead of silently committing or discarding.
 *
 * Owns the prompt's open state and the "close vs. guard" decision so each
 * drawer/dialog stops re-implementing the `if (dirty) setConfirm(true)` dance.
 * Pair the returned `guardOpen` with `<UnsavedChangesDialog>` (which owns its
 * own focus trap and routes its own Escape to `keepEditing`).
 *
 * @example
 * const { requestClose, guardOpen, keepEditing, discard } =
 *   useUnsavedChangesGuard({ dirty, onClose });
 * // <button onClick={requestClose}>✕</button>
 * // {guardOpen && <UnsavedChangesDialog onKeepEditing={keepEditing} onDiscard={discard} />}
 */
export function useUnsavedChangesGuard({
  dirty,
  onClose,
  escapeToClose = true,
  guardLeave = true,
}: UseUnsavedChangesGuardOptions): UnsavedChangesGuard {
  const [closeAsked, setCloseAsked] = useState(false);
  const leave = useLeaveGuard({ dirty: guardLeave && dirty });
  const { keepEditing: keepLeaving, discard: finishLeaving } = leave;
  const guardOpen = closeAsked || leave.guardOpen;

  const requestClose = useCallback(() => {
    if (dirty) {
      setCloseAsked(true);
      return;
    }
    onClose();
  }, [dirty, onClose]);

  const keepEditing = useCallback(() => {
    setCloseAsked(false);
    keepLeaving();
  }, [keepLeaving]);

  const discard = useCallback(() => {
    setCloseAsked(false);
    onClose();
    // Runs the parked leave, if this prompt was raised by one.
    finishLeaving();
  }, [onClose, finishLeaving]);

  useEffect(() => {
    // The open prompt owns Escape ("keep editing"). A second listener here would
    // re-open it in the same keystroke.
    if (!escapeToClose || guardOpen) return undefined;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        // Stop the canvas / list behind the surface from also acting on Esc.
        e.stopPropagation();
        requestClose();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [escapeToClose, guardOpen, requestClose]);

  return { requestClose, guardOpen, keepEditing, discard };
}
