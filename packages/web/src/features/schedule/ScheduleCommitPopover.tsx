import { fmtUtcShort } from '@/lib/formatUtcDate';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { RefusalAlert } from '@/components/dialog';
import type { WriteRefusal } from '@/lib/writeRefusal';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { DragCascadeSummary } from '@/types';
import { cascadeLine } from './commitCascadeLine';

/**
 * Pull-to-commit popover anchored above a task bar on the Schedule canvas (ADR-0067).
 *
 * Mounted after the user releases a drag or resize. Holds the pending change
 * until Confirm fires the PATCH or Cancel/Esc/click-outside reverts. Desktop-only
 * (the bar gesture that opens this is off below `lg`, per ADR-0064, so the popover
 * itself is never hidden by width: one already open when the window narrows must
 * stay reachable); touch is deferred to #481.
 *
 * Esc inside this popover takes priority over the hover-chain reset (ADR-0066)
 * and build-mode focus rollback (ADR-0054) — the listener captures at the
 * window level and stops propagation.
 */

export type CommitAction =
  | {
      kind: 'reschedule';
      oldStartIso: string;
      newStartIso: string;
      /**
       * The start-no-earlier-than date Confirm saves, set only when a task in another
       * project holds the preview later than the drop. The bar then shows the held
       * date, so the popover also names the date being saved and who holds the task.
       * When the dates do not change on screen, the saved date replaces the move line.
       */
      heldSaveIso?: string;
      /** The preview worker's cascade summary — downstream count and finish shift (#4314). */
      cascade?: DragCascadeSummary | null;
    }
  | {
      kind: 'resize';
      oldDurationDays: number;
      newDurationDays: number;
      /** See the `reschedule` variant. */
      cascade?: DragCascadeSummary | null;
    };

export interface ScheduleCommitPopoverProps {
  /** Viewport-coordinate anchor — center-x and top-y of the pending bar. */
  anchor: { x: number; y: number };
  /** Sprint name to surface when the task is committed to an ACTIVE sprint. */
  activeSprintName: string | null;
  action: CommitAction;
  /** Drives the Confirm button spinner + disabled state during the in-flight PATCH. */
  isPending: boolean;
  /**
   * The refusal after a failed PATCH. Switches Confirm to "Retry" **only when a
   * replay could succeed** — a 403 or a validation refusal keeps the verb, which
   * is what tells the user what they are about to commit (web-rule 372a, #3332).
   */
  error: WriteRefusal | null;
  /**
   * Terminal read-only-demo state (ADR-1197 D3). Mutually exclusive with `error`:
   * this is not a failure, it is the mode working as designed, and rendering it
   * through `RefusalAlert` would paint `semantic-critical` — a red refusal is exactly
   * what D3 forbids.
   */
  demoRefusal?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Fired when the user clicks outside the popover; the host surfaces the toast. */
  onDismissByOutsideClick: () => void;
}

const POPOVER_WIDTH = 288;
const VIEWPORT_PAD = 8;
const POINTER_TRIANGLE_HEIGHT = 6;
// Assumed task-bar height (rule 14) when anchor.y is the bar top — used to place
// the popover below the bar when it flips down.
const ANCHOR_BAR_HEIGHT = 18;

function formatShortDate(iso: string): string {
  // Parse as UTC midnight to match the canvas's date arithmetic (rule 56).
  return fmtUtcShort(iso);
}

export function ScheduleCommitPopover({
  anchor,
  activeSprintName,
  action,
  isPending,
  error,
  demoRefusal = false,
  onConfirm,
  onCancel,
  onDismissByOutsideClick,
}: ScheduleCommitPopoverProps) {
  const itl = useIterationLabel();
  const popoverRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Place popover at a sensible spot before the first paint to avoid flicker.
  const [position, setPosition] = useState<{ top: number; left: number; flipped: boolean }>(() => ({
    top: anchor.y - POINTER_TRIANGLE_HEIGHT - 80,
    left: anchor.x - POPOVER_WIDTH / 2,
    flipped: false,
  }));

  // The cascade line can land after the popover opens (the worker's last RESULT
  // races the release), and it adds a line of height — so it is a layout input.
  const cascadeText = demoRefusal ? null : cascadeLine(action.cascade);

  // A window that shrinks under an open popover must not leave it off-screen.
  const [viewportRevision, setViewportRevision] = useState(0);
  useEffect(() => {
    const handler = () => setViewportRevision((n) => n + 1);
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);

  // Measure the popover and clamp/flip to keep it inside the viewport.
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchor.x - rect.width / 2;
    let top = anchor.y - rect.height - POINTER_TRIANGLE_HEIGHT;

    // Default to above the bar, but only flip below when doing so gains more
    // room than staying above — not merely because "above" doesn't fully fit.
    // The naive version flips whenever `top < VIEWPORT_PAD`, with no regard for
    // how much room "below" actually has: a bar near the BOTTOM of the
    // viewport has almost no room below either, so flipping there anyway
    // squeezes the popover into a sliver while abandoning hundreds of px of
    // room above (the #4228 defect shape, filed separately as #4229 because
    // this is a canvas overlay that doesn't route through useAnchoredPopover).
    const spaceAbove = Math.max(0, anchor.y - POINTER_TRIANGLE_HEIGHT - VIEWPORT_PAD);
    const spaceBelow = Math.max(
      0,
      vh - anchor.y - ANCHOR_BAR_HEIGHT - POINTER_TRIANGLE_HEIGHT - VIEWPORT_PAD,
    );
    const fitsAbove = top >= VIEWPORT_PAD;
    const flipped = !fitsAbove && spaceBelow > spaceAbove;

    if (flipped) {
      top = anchor.y + ANCHOR_BAR_HEIGHT + POINTER_TRIANGLE_HEIGHT;
    }

    if (left < VIEWPORT_PAD) left = VIEWPORT_PAD;
    if (left + rect.width > vw - VIEWPORT_PAD) left = vw - VIEWPORT_PAD - rect.width;
    // Clamp vertically too — when neither side has enough room (a popover taller
    // than the viewport, or squeezed between two short edges), staying on the
    // non-flipped side per the comparison above must not leave it floating
    // off-screen; pull it back inside both edges the same way `left` already is.
    if (top < VIEWPORT_PAD) top = VIEWPORT_PAD;
    if (top + rect.height > vh - VIEWPORT_PAD) top = vh - VIEWPORT_PAD - rect.height;

    setPosition({ top, left, flipped });
  }, [anchor.x, anchor.y, cascadeText, viewportRevision]);

  // Initial focus to Confirm — Sarah's MS Project muscle memory expects the
  // primary action to be ready under Enter (ADR-0067 ux-design spec).
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);

  // Entering the terminal demo state replaces the two buttons with one, so focus is
  // re-seated on it (WCAG 2.4.3) rather than left on a control that no longer exists.
  useEffect(() => {
    if (demoRefusal) confirmRef.current?.focus();
  }, [demoRefusal]);

  // Esc cancels regardless of focus location. Capture at the window level so
  // we take priority over the hover-chain Esc (ADR-0066) and the build-mode
  // focus rollback (ADR-0054).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if (e.key === 'Enter') {
        // Only intercept Enter when our own elements are focused; otherwise
        // unrelated text inputs (e.g. inline rename) would lose Enter handling.
        const target = e.target as HTMLElement | null;
        if (popoverRef.current?.contains(target)) {
          e.preventDefault();
          e.stopPropagation();
          // In the terminal demo state there is nothing left to confirm — the single
          // button acknowledges and dismisses, so Enter must do the same.
          if (demoRefusal) onCancel();
          else if (!isPending) onConfirm();
        }
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [onCancel, onConfirm, isPending, demoRefusal]);

  // Click-outside cancels with a discoverable toast.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current && !popoverRef.current.contains(target)) {
        onDismissByOutsideClick();
      }
    };
    // Listen on mousedown so we fire before any inner click registers.
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onDismissByOutsideClick]);

  // Focus trap — Tab cycles Cancel ↔ Confirm only.
  useEffect(() => {
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const c = cancelRef.current;
      const k = confirmRef.current;
      // Terminal demo state: one button, so Tab has nowhere else to go inside the
      // dialog and must not walk out behind it.
      if (!c && k) {
        e.preventDefault();
        k.focus();
        return;
      }
      if (!c || !k) return;
      // Only two focusable elements, so Tab and Shift+Tab both toggle to the
      // other one — a single direction-agnostic swap covers both.
      const active = document.activeElement;
      if (active === c) {
        e.preventDefault();
        k.focus();
      } else if (active === k) {
        e.preventDefault();
        c.focus();
      }
    };
    window.addEventListener('keydown', trap);
    return () => window.removeEventListener('keydown', trap);
  }, []);

  const title = demoRefusal
    ? 'Calculated, not saved'
    : action.kind === 'reschedule'
      ? 'Reschedule task?'
      : 'Resize task?';
  const verb = action.kind === 'reschedule' ? 'Reschedule' : 'Resize';

  const heldSaveIso = action.kind === 'reschedule' ? action.heldSaveIso : undefined;
  // Only the dates are monospaced; the sentences around them are prose.
  const date = (iso: string) => <span className="tppm-mono">{formatShortDate(iso)}</span>;
  const savesLine = heldSaveIso ? (
    <>
      {demoRefusal ? 'Start' : 'Saves: start'} no earlier than {date(heldSaveIso)}
    </>
  ) : null;
  const staysPut =
    action.kind === 'reschedule' &&
    Boolean(heldSaveIso) &&
    action.oldStartIso === action.newStartIso;
  const heldNote =
    action.kind === 'reschedule' && heldSaveIso && !demoRefusal ? (
      <>
        {!staysPut && <div>{savesLine}</div>}
        <div>
          A task in another project holds this one at {date(action.newStartIso)}. After you save,
          the schedule is recalculated and may keep it there.
        </div>
      </>
    ) : null;

  const changeText =
    action.kind === 'reschedule'
      ? `${formatShortDate(action.oldStartIso)} → ${formatShortDate(action.newStartIso)}`
      : `${action.oldDurationDays}d → ${action.newDurationDays}d`;

  const triangleStyle: CSSProperties = position.flipped
    ? {
        top: -POINTER_TRIANGLE_HEIGHT,
        left: Math.max(12, Math.min(POPOVER_WIDTH - 12, anchor.x - position.left)),
        borderBottom: `${POINTER_TRIANGLE_HEIGHT}px solid rgb(var(--neutral-surface))`,
        borderLeft: '6px solid transparent',
        borderRight: '6px solid transparent',
      }
    : {
        bottom: -POINTER_TRIANGLE_HEIGHT,
        left: Math.max(12, Math.min(POPOVER_WIDTH - 12, anchor.x - position.left)),
        borderTop: `${POINTER_TRIANGLE_HEIGHT}px solid rgb(var(--neutral-surface))`,
        borderLeft: '6px solid transparent',
        borderRight: '6px solid transparent',
      };

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby="schedule-commit-title"
      aria-describedby={
        demoRefusal
          ? 'schedule-commit-demo-notice'
          : [
              'schedule-commit-change',
              heldNote && 'schedule-commit-held',
              cascadeText && 'schedule-commit-cascade',
            ]
              .filter(Boolean)
              .join(' ')
      }
      // Not hidden below `lg`: a confirm opened at a wider window must stay reachable
      // when the window narrows, or the pending change could be neither saved nor undone.
      className="fixed z-[70] bg-neutral-surface border border-neutral-border rounded-card p-3"
      style={{ top: position.top, left: position.left, width: POPOVER_WIDTH }}
    >
      <div id="schedule-commit-title" className="text-sm font-semibold text-neutral-text-primary">
        {title}
      </div>

      <div
        id="schedule-commit-change"
        className={`mt-1 text-xs text-neutral-text-secondary${staysPut ? '' : ' tppm-mono'}`}
      >
        {staysPut ? savesLine : changeText}
      </div>

      {heldNote && (
        <div
          id="schedule-commit-held"
          data-testid="commit-popover-held"
          className="mt-0.5 text-xs text-neutral-text-secondary"
        >
          {heldNote}
        </div>
      )}

      {cascadeText && (
        <div
          id="schedule-commit-cascade"
          data-testid="commit-popover-cascade"
          className="mt-0.5 text-xs text-neutral-text-secondary"
        >
          {cascadeText}
        </div>
      )}

      {activeSprintName !== null && (
        <div
          className="mt-2 border-l-2 border-semantic-at-risk bg-semantic-at-risk-bg text-semantic-at-risk pl-2 py-1 pr-2 text-xs truncate"
          data-testid="commit-popover-active-sprint-notice"
          title={`Committed in ${itl.singular} ${activeSprintName}`}
        >
          Committed in {itl.singular} <span className="font-medium">{activeSprintName}</span>
        </div>
      )}

      {demoRefusal && (
        <div
          id="schedule-commit-demo-notice"
          data-testid="commit-popover-demo-notice"
          // Brand tone, deliberately NOT a semantic-critical alert: the same geometry
          // as the active-sprint notice above, one token family over.
          className="mt-2 border-l-2 border-brand-primary bg-brand-primary/5 pl-2 py-1 pr-2 text-xs text-neutral-text-primary"
        >
          <p>
            {
              // True for both gestures: useDragCpm runs a real client-side CPM
              // forward pass (packages/web/src/workers/cpmEngine.ts) over the
              // dragged/resized task's downstream subgraph while the gesture is
              // held — a reschedule overrides the task's start, a resize its
              // duration, and both cascade through the same worker (#4237).
              'This is a read-only demo. Your change ran through the scheduling engine in your browser — nothing was written to the server.'
            }
          </p>
          <p className="mt-1 text-neutral-text-secondary">
            The bar stays where you put it until you reload the page.
          </p>
        </div>
      )}

      {!demoRefusal && (
        <RefusalAlert refusal={error} testId="commit-popover-error" className="mt-2" persistent />
      )}

      <div className="mt-3 flex justify-end gap-2">
        {/* Terminal demo state: one acknowledgment, no Cancel and no Retry. There is
            nothing to cancel (the change was never going to be saved) and nothing a
            replay could achieve (the deployment refuses every write by design). */}
        {!demoRefusal && (
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={isPending}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="border border-neutral-border text-neutral-text-primary px-3 h-8 rounded-control text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            Cancel
          </button>
        )}
        <Button
          ref={confirmRef}
          variant="primary"
          onClick={demoRefusal ? onCancel : onConfirm}
          disabled={!demoRefusal && isPending}
          // Bound to the BUTTON as well as the dialog: focus lands here on the same
          // commit that writes the assertive announcement, and a focus move during an
          // announcement truncates it often enough to matter. The dialog's own
          // `aria-describedby` change is not re-announced, because the dialog never
          // receives focus — so without this a user whose announcement was cut is left
          // on a button named "Got it" with no idea what it acknowledges.
          aria-describedby={demoRefusal ? 'schedule-commit-demo-notice' : undefined}
        >
          {demoRefusal ? 'Got it' : isPending ? 'Saving…' : error?.retryable ? 'Retry' : verb}
        </Button>
      </div>

      {/* Triangle pointer to the new bar */}
      <span aria-hidden="true" className="absolute w-0 h-0" style={triangleStyle} />
    </div>,
    document.body,
  );
}
