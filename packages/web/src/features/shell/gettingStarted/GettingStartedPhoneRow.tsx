import { useCallback, useId, useRef, useState } from 'react';

import { ChevronDownIcon } from '@/components/Icons';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusHandoff } from '@/hooks/useFocusHandoff';

import { ChecklistRow } from './GettingStartedChecklist';
import { progressText } from './gettingStartedModel';
import {
  focusAccountMenuTrigger,
  useDismissGettingStarted,
  useGettingStarted,
  useGettingStartedFocusRequest,
  useGettingStartedHost,
} from './useGettingStarted';

/**
 * The getting-started checklist below `md` (#1413 `D7`): one collapsed 44px
 * summary row at the top of the workspace home route, and nowhere else. The rail
 * is a drawer there, and a teaching panel inside a drawer is only met by someone
 * who already opened it.
 *
 * Mounted by My Work (`/me/work`) in the v1 shell, where `/` lands, and by `/home` in
 * shell v2. Each shell has one home route, so My Work drops the row under shell v2.
 *
 * It registers itself as the checklist's host only while mounted on a phone, so
 * the account menu offers "Getting started" on this route and on no other phone
 * route, where the row would restore something that does not render.
 */
export function GettingStartedPhoneRow() {
  return useBreakpoint() === 'sm' ? <PhoneRow /> : null;
}

function PhoneRow() {
  useGettingStartedHost(true);
  const { visible, items } = useGettingStarted();
  const dismiss = useDismissGettingStarted();
  const [expanded, setExpanded] = useState(false);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const panelId = useId();
  const rowRef = useFocusHandoff(focusAccountMenuTrigger);

  // Re-opening from the account menu is a request to see the items, so it
  // expands the row; every other appearance stays collapsed and leaves focus be.
  useGettingStartedFocusRequest(
    visible,
    useCallback(() => {
      setExpanded(true);
      summaryRef.current?.focus();
    }, []),
  );

  if (!visible || items.length === 0) return null;

  return (
    <section
      ref={rowRef}
      aria-labelledby={headingId}
      data-testid="getting-started-phone-row"
      className="shrink-0 border-b border-neutral-border bg-neutral-surface-raised"
    >
      <h2 id={headingId}>
        <button
          ref={summaryRef}
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={() => setExpanded((v) => !v)}
          className="flex h-11 w-full items-center gap-2 px-4 text-left text-sm font-semibold text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary"
        >
          <span className="min-w-0 flex-1 truncate">
            Getting started{' '}
            <span className="font-normal text-neutral-text-secondary">· {progressText(items)}</span>
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className={`h-4 w-4 shrink-0 text-neutral-text-secondary ${expanded ? 'rotate-180' : ''}`}
          />
        </button>
      </h2>
      {expanded && (
        <div id={panelId} className="px-4 pb-1">
          <ul>
            {items.map((item) => (
              <ChecklistRow key={item.key} item={item} touch />
            ))}
          </ul>
          <button
            type="button"
            onClick={dismiss}
            className="h-11 rounded-control text-sm text-neutral-text-secondary underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
          >
            Dismiss
          </button>
        </div>
      )}
    </section>
  );
}
