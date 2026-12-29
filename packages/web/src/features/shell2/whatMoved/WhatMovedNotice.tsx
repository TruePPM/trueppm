import { useId } from 'react';

import { announcePolite } from '@/components/emptyStateAnnouncements';
import { CloseIcon } from '@/components/Icons';
import { useFocusHandoff } from '@/hooks/useFocusHandoff';

import { useCloseWhatMoved, useWhatMovedVisible } from './useWhatMoved';
import { WHAT_MOVED } from './whatMovedCopy';

/** Nothing brings the notice back, so focus goes to the page it was sitting above. */
function focusPage() {
  document.getElementById('main-content')?.focus();
}

/**
 * The one-time "what moved" strip for people who used the previous shell. Mounted by
 * `AppShell2` above the routed page, because someone who misses a tool is on the page
 * that had it, not on Home. A named region that never takes focus on appearance and
 * carries no live region; dismissing it is the only thing that retires it.
 */
export function WhatMovedNotice() {
  const visible = useWhatMovedVisible();
  const close = useCloseWhatMoved();
  const headingId = useId();
  const ref = useFocusHandoff(focusPage);
  if (!visible) return null;

  return (
    <section
      ref={ref}
      aria-labelledby={headingId}
      data-testid="what-moved-notice"
      className="flex items-start gap-2 border-b border-p1-hairline bg-p1-surface-2 py-2 pl-4 pr-2 text-sm text-p1-text-2 md:pl-5 lg:pl-6"
    >
      <div className="min-w-0 flex-1 py-1">
        <h2 id={headingId} className="text-sm font-semibold text-p1-text-1">
          {WHAT_MOVED.title}
        </h2>
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {WHAT_MOVED.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <a
          href={WHAT_MOVED.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center rounded font-medium text-p1-brand underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus"
        >
          {WHAT_MOVED.linkLabel}
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </div>
      <button
        type="button"
        aria-label="Dismiss layout notice"
        onClick={() => {
          // Not left to the hand-off alone: a mouse click does not focus a button in Safari.
          focusPage();
          close();
          announcePolite('Layout notice dismissed.');
        }}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded text-p1-text-2 hover:bg-p1-surface-3 hover:text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus"
      >
        <CloseIcon aria-hidden="true" />
      </button>
    </section>
  );
}
