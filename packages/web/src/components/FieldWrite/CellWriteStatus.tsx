import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, XMarkIcon } from '@/components/Icons';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import type { FieldWrite } from '@/stores/fieldWriteStore';
import { FieldWriteActions, useSlow } from './FieldWriteStatus';

/**
 * A grid cell's write state. A fixed-height row has no room for the reason, so the
 * refusal opens in a panel under the cell, from a ✕ that stays until it is resolved.
 *
 * The cell speaks up only for a refusal of its own edit that arrives while it is mounted:
 * not for one the drawer sent, and not when a virtualized row scrolls back into view. Even
 * then the panel opens by itself only when the user is not typing: Enter in the outline moves
 * straight into a new row, and a panel over that row would hide what they type.
 */
export function CellWriteStatus({
  write,
  compact = false,
}: {
  write: FieldWrite | undefined;
  /** Glyphs without words, for a column too narrow for both. */
  compact?: boolean;
}) {
  const online = useOnlineStatus();
  const failed = write?.status === 'failed';
  const slow = useSlow(write?.status === 'pending' && online);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const token = failed ? write.token : null;
  const fromCell = write?.fromCell ?? false;
  const [announced, setAnnounced] = useState(false);
  const seenToken = useRef(token);
  useEffect(() => {
    if (seenToken.current === token) return;
    seenToken.current = token;
    const own = token !== null && fromCell;
    setAnnounced(own);
    setOpen(own && !document.activeElement?.matches('input, textarea, select'));
  }, [token, fromCell]);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open: failed && open,
    width: 300,
    estimatedHeight: 90,
    onDismiss: () => setOpen(false),
  });
  if (slow) {
    return (
      <span className="ml-1 shrink-0 text-xs text-neutral-text-secondary">
        {compact ? <span aria-hidden="true">◌</span> : 'saving…'}
      </span>
    );
  }
  if (write?.status === 'saved') {
    return (
      <span className="ml-1 inline-flex shrink-0 items-center gap-0.5 text-xs text-semantic-on-track">
        <CheckIcon aria-hidden="true" className="h-3 w-3" />
        {!compact && 'saved'}
      </span>
    );
  }
  if (!failed) return null;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${write.label} of ${write.taskName} not saved. Show why`}
        // 44px target around a 20px glyph; the row itself is shorter than 44px.
        className="relative ml-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-control text-semantic-critical before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 before:content-[''] focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // Enter and Space belong to this button, not to the row's edit shortcut.
          e.stopPropagation();
          if (e.key === 'Escape') setOpen(false);
        }}
      >
        <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      {announced && (
        <span role="alert" className="sr-only">
          {`${write.label} of ${write.taskName} not saved. ${write.refusal?.message ?? ''}`}
        </span>
      )}
      {open &&
        popoverStyle &&
        createPortal(
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes the disclosure from its own buttons
          <div
            ref={popoverRef}
            id={panelId}
            role="group"
            aria-label={`${write.label} not saved`}
            style={popoverStyle}
            className="z-50 overflow-y-auto rounded-card border border-semantic-critical bg-neutral-surface p-2 text-left shadow-card"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key !== 'Escape') return;
              setOpen(false);
              triggerRef.current?.focus();
            }}
          >
            <RefusalMessage write={write} />
            <FieldWriteActions
              write={write}
              onDone={() => triggerRef.current?.closest<HTMLElement>('[role="row"]')?.focus()}
            />
          </div>,
          document.body,
        )}
    </>
  );
}

/** Plain text: the cell's own alert already announced it. */
function RefusalMessage({ write }: { write: FieldWrite }) {
  return (
    <p className="break-words text-xs leading-snug text-semantic-critical">
      Not saved. {write.refusal?.message}
      {write.refusal?.detail ? ` ${write.refusal.detail}` : ''}
    </p>
  );
}
