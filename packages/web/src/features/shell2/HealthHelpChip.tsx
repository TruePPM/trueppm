import { useId, useLayoutEffect, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { ChevronDownIcon } from '@/components/Icons';
import { HealthBandChip } from '@/components/page2/StatusChip';
import { Tooltip } from '@/components/Tooltip';
import {
  HealthEvidence,
  HEALTH_REASON_HELP,
  HEALTH_REASON_TEXT,
} from '@/features/project/HealthEvidence';
import { SET_COMMITMENT_QUERY } from '@/features/project/SetCommitmentDialog';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import type { HealthReason, ShellStats } from '@/types';

/**
 * The header's "Not computable" chip, which says why and how to fix it (#5655): a
 * tooltip on hover and focus, and on click, Enter or tap a popover with the same help
 * and the action. The tooltip is text only (rule 287), so the action lives in the dialog.
 */
export function HealthHelpChip({
  projectId,
  basePath,
  stats,
  reason,
}: {
  projectId: string;
  basePath: string;
  stats: ShellStats;
  reason: HealthReason;
}) {
  const navigate = useNavigate();
  const dialogId = useId();
  const [open, setOpen] = useState(false);
  // Keeps the tooltip shut after the popover closes from the chip itself: focus comes
  // back to the chip (or a second tap lands on it), which would reopen the same words.
  const [dismissed, setDismissed] = useState(false);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open,
    width: 280,
    estimatedHeight: 180,
    onDismiss: () => setOpen(false),
  });

  // The panel is portaled to the end of the body, so Tab cannot reach it: move focus in.
  useLayoutEffect(() => {
    if (open) popoverRef.current?.focus({ preventScroll: true });
  }, [open, popoverRef]);

  const close = () => {
    setOpen(false);
    setDismissed(true);
  };
  const closeToTrigger = () => {
    close();
    triggerRef.current?.focus();
  };

  const onDialogKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeToTrigger();
      return;
    }
    if (e.key !== 'Tab') return;
    const controls = popoverRef.current?.querySelectorAll<HTMLElement>('a[href], button');
    const active = document.activeElement;
    const atStart = active === popoverRef.current || active === controls?.[0];
    const atEnd = !controls?.length || active === controls[controls.length - 1];
    if (e.shiftKey ? atStart : atEnd) {
      // Forward Tab is left to run, so it moves on from the chip in page order.
      if (e.shiftKey) e.preventDefault();
      closeToTrigger();
    }
  };

  return (
    <>
      {/* On a wrapper because Tooltip owns the button's own blur and pointer handlers. */}
      <span
        className="flex shrink-0"
        onBlur={() => setDismissed(false)}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') setDismissed(false);
        }}
      >
        <Tooltip content={HEALTH_REASON_HELP[reason]} disabled={open || dismissed}>
          <button
            ref={triggerRef}
            type="button"
            data-testid="shell2-health"
            // The visible word stays first in the name (WCAG 2.5.3).
            aria-label={`Not computable. ${HEALTH_REASON_TEXT[reason]}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? dialogId : undefined}
            onClick={() => (open ? close() : setOpen(true))}
            // A 22px chip with a 44px hit area (rule 5).
            className="relative inline-flex items-center gap-1 rounded-full before:absolute before:inset-x-0 before:inset-y-[-11px] before:content-[''] focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-offset-1"
          >
            <HealthBandChip band="not_computable" />
            <ChevronDownIcon className="h-3.5 w-3.5 text-p1-text-2" aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
      {popoverStyle &&
        createPortal(
          // Escape and Tab for a dialog that holds its own focus; the portal has no trap.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div
            ref={popoverRef}
            id={dialogId}
            role="dialog"
            aria-label="Why health is not computable"
            tabIndex={-1}
            onKeyDown={onDialogKeyDown}
            style={popoverStyle}
            className="z-50 overflow-y-auto rounded-lg border border-p1-hairline bg-p1-surface-1 px-1 pt-3 pb-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus"
          >
            <HealthEvidence
              projectId={projectId}
              stats={stats}
              // The dialog is mounted by Overview, so the URL is what opens it. Focus
              // goes back to the chip first, so the dialog returns it there on close.
              onSetCommitment={() => {
                closeToTrigger();
                void navigate(`${basePath}/overview?${SET_COMMITMENT_QUERY}=1`);
              }}
              help={{ forecastTo: `${basePath}/forecast`, onRunForecast: close }}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
