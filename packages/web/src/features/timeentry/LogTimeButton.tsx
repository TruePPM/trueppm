import { useCallback, useRef, useState } from 'react';
import { ClockIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import type { LogTimeFormProps } from './LogTimeForm';
import { LogTimePopover } from './LogTimePopover';

/** "Log time" with its popover, for a bar or a page header. Icon only on a phone. */
export function LogTimeButton(form: Omit<LogTimeFormProps, 'onClose' | 'entry'>) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Log time"
        onClick={() => setOpen((was) => !was)}
        className={`inline-flex h-11 min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`}
      >
        <ClockIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="hidden md:inline">Log time</span>
      </button>
      {open && <LogTimePopover {...form} anchorRef={ref} onClose={close} />}
    </>
  );
}
