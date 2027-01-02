/**
 * "Log time · saves offline": the offline My Work call to action (ADR-1523 §6,
 * design "PWA Install & Offline", Offline shell · cached My day).
 *
 * Shown only while the browser reports no network. It states what still works offline
 * (logging time, checking off and changing a task's status) and opens the one log time
 * form (ADR-1810 §1), whose picker falls back to the saved My Work copy and whose entry
 * goes to the device queue.
 *
 * The CTA is `sticky` at the foot of the page rather than `fixed`, so it sits above the
 * phone bottom nav without knowing its height.
 */
import { useCallback, useRef, useState } from 'react';
import { LogTimePopover } from '@/features/timeentry/LogTimePopover';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import type { MyWorkTask } from '@/hooks/useMyWork';

export function OfflineLogTimeCta({ tasks }: { tasks: MyWorkTask[] }) {
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const offered = !online && tasks.length > 0;
  // The connection coming back must not take an open form, and what is typed in it, away.
  if (!offered && !open) return null;
  return (
    <>
      {offered && (
        <div className="sticky bottom-3 z-20 mx-4 mt-4 md:mx-6" data-testid="offline-log-time-cta">
          <div className="rounded-card border border-neutral-border bg-neutral-surface-raised p-3 shadow-pop">
            <p className="text-sm text-neutral-text-primary">
              <span className="font-semibold">You can still work.</span> Log time and check off
              tasks offline. Everything syncs automatically when you&rsquo;re back online.
            </p>
            <button
              ref={buttonRef}
              type="button"
              onClick={() => setOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={open}
              className="mt-2 h-11 w-full rounded-control bg-brand-primary px-4 text-sm font-semibold
                text-neutral-text-inverse hover:bg-brand-primary-dark focus:outline-none
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              Log time · saves offline
            </button>
          </div>
        </div>
      )}
      {open && <LogTimePopover anchorRef={buttonRef} onClose={close} />}
    </>
  );
}
