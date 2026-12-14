import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';

import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { Button } from '@/components/Button';
import { Tooltip } from '@/components/Tooltip';
import { WarningIcon } from '@/components/Icons';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import type { Task } from '@/types';

import { HowDatesWorkLink } from './HowDatesWorkLink';
import { useCommitStartOrTodo } from './useCommitStartOrTodo';

/**
 * Point-of-fix affordance for the "no committed start" data-integrity flag
 * (#2313, ADR-0603). The amber chip on a Schedule task-list row is a real
 * `<button>` (not the old dead `<span>`) that opens a small anchored popover
 * naming the gap and offering the two remediations — Set committed start /
 * Move to To Do — so diagnosis and fix stay at the left edge (1 click + 1
 * click), never a cross-screen drawer round-trip.
 *
 * The popover is portaled via {@link useAnchoredPopover} (web-rule 260) because
 * the row lives inside the task list's `overflow-y-auto` scroll container, which
 * would otherwise clip it. Warning tone throughout (`semantic-at-risk` tokens) —
 * this is a genuine warning, not the neutral read-state of web-rule 149.
 *
 * Non-editors (`canEdit` false) see the explanation only, no action buttons
 * (web-rules 156/272): a false affordance that 403s is worse than none. The
 * mutations come from the shared {@link useCommitStartOrTodo} hook, reused by the
 * drawer advisory (#2315).
 */
export function MissingCommittedStartChip({
  task,
  projectId,
  canEdit,
  compact = false,
}: {
  task: Task;
  projectId: string;
  canEdit: boolean;
  /** Icon only: narrow name cell (#5355). The accessible name is unchanged. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const popoverId = useId();

  const { commitStart, moveToTodo, error, clearError } = useCommitStartOrTodo(task, projectId);

  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open,
    width: 306,
    // Sentence (~3 lines) + optional action row + the docs footer (#2484); a
    // sound flip-above estimate.
    estimatedHeight: 200,
    align: 'right',
    gap: 6,
    onDismiss: () => setOpen(false),
  });

  function closeAndRestoreFocus() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  // Move focus into the dialog on open so keyboard / SR users land on the
  // content and can Tab to the actions; a fresh open starts with no error.
  useEffect(() => {
    if (!open) return;
    clearError();
    popoverRef.current?.focus();
  }, [open, popoverRef, clearError]);

  // Escape peels this popover only (capture-phase + stopPropagation), matching
  // the FieldHelp pattern (web-rule 260) so it never closes an ancestor.
  useEffect(() => {
    if (!open) return undefined;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAndRestoreFocus();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
    // closeAndRestoreFocus is stable (refs + setState only).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The row is in an `overflow-y-auto` list; scrolling it should dismiss this
  // transient warning popover rather than let it trail the moving row.
  useEffect(() => {
    if (!open) return undefined;
    function onScroll() {
      setOpen(false);
    }
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [open]);

  function runAction(action: () => void) {
    action();
    // Offline is the one synchronous failure (the hook sets `error`); keep the
    // popover open so that message is visible. An online write is optimistic and
    // clears the flag, so close immediately.
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    closeAndRestoreFocus();
  }

  const startLabel = task.start
    ? `Set committed start (${fmtUtcShort(task.start)})`
    : 'Set committed start';

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      // Keep the #2312 accessible name, testid, and visible text; the element
      // is now a button (aria-haspopup announces the dialog it opens). No
      // `title` (#2454, rule 287): the click-opened popover already gives the
      // full explanation plus the two remediations, so a hover tooltip
      // restating the same sentence would just be a slower duplicate of what
      // one click already offers.
      aria-label="No committed start date — dates shown are auto-calculated, not committed."
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? popoverId : undefined}
      data-testid="missing-dates-chip"
      onClick={(e) => {
        // The row selects on click and opens the drawer on double-click;
        // opening this popover must do neither.
        e.stopPropagation();
        setOpen((v) => !v);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`inline-flex shrink-0 items-center gap-0.5 rounded-chip border px-1 py-px text-xs font-medium text-semantic-at-risk focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-at-risk focus-visible:ring-offset-1 ${
        open ? 'border-semantic-at-risk bg-semantic-at-risk-bg' : 'border-semantic-at-risk/40'
      }`}
    >
      <WarningIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
      <span className={compact ? 'sr-only' : undefined}>no committed start</span>
    </button>
  );

  return (
    <>
      {compact ? (
        // Icon only, so hover and keyboard focus name it (rule 287). `describe` is
        // off: the text restates the button's own accessible name.
        <Tooltip content="No committed start" describe={false} disabled={open}>
          {trigger}
        </Tooltip>
      ) : (
        trigger
      )}

      {open &&
        popoverStyle &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-modal="false"
            aria-labelledby={headingId}
            tabIndex={-1}
            style={popoverStyle}
            // Opaque `bg-neutral-surface`, not the translucent `bg-semantic-at-risk-bg`
            // (web-rule 286): this is portaled over the task list, so a 10–15%-alpha
            // fill lets the rows behind it read straight through the copy. Warning
            // tone is carried by the border, icon and heading instead.
            className="z-50 flex flex-col gap-2 rounded-lg border border-semantic-at-risk bg-neutral-surface p-3 shadow-pop focus-visible:outline-none motion-safe:animate-empty-state-in"
          >
            <h2
              id={headingId}
              className="flex items-center gap-1.5 text-sm font-semibold text-semantic-at-risk"
            >
              <WarningIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              No committed start
            </h2>
            <p className="text-xs leading-relaxed text-neutral-text-primary">
              Start and Finish here are auto-calculated by the scheduler (CPM). This task has no
              committed start, so these dates will shift whenever a predecessor moves.
            </p>

            {error && (
              <p role="alert" className="text-xs font-medium text-semantic-critical">
                {error}
              </p>
            )}

            {canEdit && (
              <div className="flex flex-wrap gap-2 pt-0.5">
                <Button variant="primary" size="sm" onClick={() => runAction(commitStart)}>
                  {startLabel}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => runAction(moveToTodo)}>
                  Move to To Do
                </Button>
              </div>
            )}

            {/* Help sits below the remediations, in a neutral-bordered footer:
                the popover asks for a scheduling decision, so the two actions
                stay the visual primary and the way out to the reasoning behind
                them is a quiet last row. Neutral divider, not an at-risk one —
                the amber tone belongs to the warning above it, and a link
                inheriting it would read as a third remediation. */}
            <div className="border-t border-neutral-border pt-1.5">
              <HowDatesWorkLink />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
