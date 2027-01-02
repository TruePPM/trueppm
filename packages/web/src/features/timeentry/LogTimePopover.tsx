import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { XMarkIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { LogTimeForm, type LogTimeCloseReason, type LogTimeFormProps } from './LogTimeForm';

interface LogTimePopoverProps extends LogTimeFormProps {
  /** What the popover hangs from. Without one, as from Cmd+K, it opens near the top center. */
  anchorRef?: RefObject<HTMLElement | null>;
}

const WIDTH = 360;

/**
 * The log time form's surface (ADR-1810 §1): anchored from the `md` breakpoint, a bottom
 * sheet below it. Render it while it is open; `onClose` says why it is done.
 *
 * Focus returns to whatever opened it, or to the page when that is gone (stopping a timer
 * removes its chip). Leaving for the timesheet moves focus nowhere: the new page owns it.
 */
export function LogTimePopover({ anchorRef, onClose, ...form }: LogTimePopoverProps) {
  const titleId = useId();
  const phone = useBreakpoint() === 'sm';
  // Read while rendering: the form takes focus in its own effect, before any effect here.
  const [opener] = useState(() =>
    document.activeElement === document.body ? null : (document.activeElement as HTMLElement),
  );
  const reason = useRef<LogTimeCloseReason>('dismissed');

  const close = useCallback(
    (why: LogTimeCloseReason) => {
      reason.current = why;
      onClose(why);
    },
    [onClose],
  );
  const dismiss = useCallback(() => close('dismissed'), [close]);
  const returnFocusTo = useCallback(() => {
    if (reason.current === 'navigate') return null;
    const back = [opener, anchorRef?.current].find((el) => el?.isConnected);
    return back ?? document.getElementById('main-content');
  }, [opener, anchorRef]);

  const panelRef = useFocusTrap<HTMLDivElement>(!phone, dismiss, undefined, returnFocusTo);
  const { popoverRef, popoverStyle, reposition } = useAnchoredPopover<HTMLElement, HTMLDivElement>({
    open: !phone,
    width: WIDTH,
    estimatedHeight: 520,
    align: 'right',
    onDismiss: dismiss,
    anchorRef,
  });

  // Escape stops here. The form can be open over another surface that listens on the
  // document, and one press must close only the form (rule 489).
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      dismiss();
    };
    content.addEventListener('keydown', onKeyDown);
    return () => content.removeEventListener('keydown', onKeyDown);
  }, [dismiss, phone]);

  // The form grows (a notice, the task list), and opened upward it would cover its anchor.
  useEffect(() => {
    if (phone || !contentRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(reposition);
    observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [phone, reposition]);

  const content = (
    // The portal leaves the shell, which sets this typeface on its root.
    <div
      ref={contentRef}
      className="p-4 font-display max-md:pb-[max(1rem,env(safe-area-inset-bottom))]"
    >
      <div className="-mr-2 -mt-2 mb-1 flex items-center justify-between">
        <h2 id={titleId} className="text-base font-semibold text-p1-text-1">
          {form.entry ? 'Change time' : 'Log time'}
        </h2>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Close"
          className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-p1-text-2 hover:bg-p1-surface-2 ${FOCUS_RING}`}
        >
          <XMarkIcon aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      <LogTimeForm {...form} onClose={close} />
    </div>
  );

  // Portaled either way: a row, a card or the shell's bar may clip or contain fixed children.
  if (phone) {
    return createPortal(
      <BottomSheet isOpen onClose={dismiss} titleId={titleId} returnFocusTo={returnFocusTo}>
        {content}
      </BottomSheet>,
      document.body,
    );
  }
  return createPortal(
    <div
      ref={(node) => {
        panelRef.current = node;
        popoverRef.current = node;
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      style={anchorRef ? (popoverStyle ?? undefined) : { width: WIDTH }}
      className={`z-[70] overflow-y-auto rounded-xl border border-p1-hairline-strong bg-p1-surface-1 focus:outline-none ${
        anchorRef ? '' : 'fixed left-1/2 top-[12vh] max-h-[80vh] -translate-x-1/2'
      }`}
    >
      {content}
    </div>,
    document.body,
  );
}
