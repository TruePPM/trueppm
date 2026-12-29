import { useCallback, useId, useRef, useState } from 'react';
import { Link } from 'react-router';

import { useFocusHandoff } from '@/hooks/useFocusHandoff';

import type { ChecklistItem } from './gettingStartedModel';
import { progressText } from './gettingStartedModel';
import {
  focusAccountMenuTrigger,
  useDismissGettingStarted,
  useGettingStarted,
  useGettingStartedFocusRequest,
} from './useGettingStarted';

/**
 * The getting-started checklist (#1413) — shell furniture in the v1 left rail, above
 * the Jump tier and outside the `<nav>` (`D1`), so it is on every route at no
 * cost to any canvas and never counts as a nav item. Shell v2 has no room for it in
 * its rail and shows it at the top of `/home` instead (`placement="home"`).
 *
 * A named `<section aria-labelledby>` — not `complementary`, `dialog`, or a
 * `role="status"` container. It owns NO live region (#3134 `T8`): the rail's
 * "No projects yet" empty state is the rail column's only live region, and the
 * two never co-render (`T7`). Dismissal announces through the app's single polite
 * region, because a region cannot announce its own removal.
 *
 * Mount gate: workspace admins only (#3272 Option A), at least one project, not
 * dismissed — all in `showChecklist`. Items are links to destinations, never
 * in-place actions (`D2`); rows never reorder or leave (`D8`).
 */
export function GettingStartedChecklist({ placement = 'rail' }: { placement?: 'rail' | 'home' }) {
  const onHome = placement === 'home';
  const { visible, items } = useGettingStarted();
  const dismiss = useDismissGettingStarted();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  // The panel can also go without a dismissal (dismissed in another tab, the
  // last project removed, the rail collapsed): same destination as dismissing.
  const panelRef = useFocusHandoff(focusAccountMenuTrigger);

  // `D6`: re-opening from the account menu lands on the heading (tabindex -1,
  // not a tab stop), so the name and progress are heard before the actions.
  // Only an explicit re-open moves focus, never a self-completion (`D8`).
  useGettingStartedFocusRequest(
    visible,
    useCallback(() => headingRef.current?.focus(), []),
  );

  if (!visible || items.length === 0) return null;

  return (
    <section
      ref={panelRef}
      aria-labelledby={headingId}
      data-testid="getting-started-checklist"
      className={
        onHome
          ? 'mx-4 my-4 shrink-0 rounded-card border border-p1-hairline bg-p1-surface-2 px-4 py-3 md:mx-5 lg:mx-6 2xl:mx-8'
          : 'mx-2 mb-2 shrink-0 rounded-card border border-neutral-border bg-chrome-surface-raised px-3 py-2'
      }
    >
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className={`${onHome ? 'text-sm' : 'text-xs'} font-semibold text-neutral-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary`}
      >
        Getting started
      </h2>
      <p className="mt-0.5 text-xs text-neutral-text-secondary">{progressText(items)}</p>
      <ul className={onHome ? 'mt-1 grid gap-x-8 lg:grid-cols-2' : 'mt-1 flex flex-col'}>
        {items.map((item) => (
          <ChecklistRow key={item.key} item={item} touch={onHome} />
        ))}
      </ul>
      {/* `D10`: dismiss is the LAST tab stop. Esc does nothing — nothing here is modal. */}
      <button
        type="button"
        onClick={dismiss}
        className={`${onHome ? 'min-h-11 text-sm' : 'mt-1 min-h-6 text-xs'} text-neutral-text-secondary underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control`}
      >
        Dismiss
      </button>
    </section>
  );
}

function StateGlyph({ state }: { state: ChecklistItem['state'] }) {
  // Every glyph is aria-hidden (`D9`); the visible status word carries the state.
  if (state === 'done') {
    return (
      <span
        aria-hidden="true"
        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-brand-primary text-neutral-text-inverse"
      >
        <svg
          viewBox="0 0 12 12"
          className="h-2.5 w-2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="M2.5 6.5 5 9l4.5-6" />
        </svg>
      </span>
    );
  }
  if (state === 'partial') {
    return (
      <span
        aria-hidden="true"
        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border-[1.5px] border-brand-primary"
      >
        <span className="h-1 w-1 rounded-full bg-brand-primary" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-neutral-text-secondary"
    />
  );
}

/**
 * One row. A done row is static text (`D4`: demoted to secondary, never
 * disabled) — except that a row whose link currently holds focus is NOT torn
 * out when it self-completes (`D8`): it keeps its element until focus leaves,
 * then re-renders as text. The link fills the row, so the target is 24px in the
 * rail (WCAG 2.5.8) and 44px on the phone and the shell v2 home card (`touch`).
 */
export function ChecklistRow({ item, touch = false }: { item: ChecklistItem; touch?: boolean }) {
  const [focused, setFocused] = useState(false);
  const asLink = item.state !== 'done' || focused;
  const tone = item.state === 'done' ? 'text-neutral-text-secondary' : 'text-neutral-text-primary';
  return (
    <li
      className={`flex items-center gap-2 ${touch ? 'min-h-11 text-sm' : 'min-h-6 text-xs'} ${tone}`}
      data-state={item.state}
    >
      <StateGlyph state={item.state} />
      {asLink ? (
        <Link
          to={item.to}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          className={`min-w-0 flex-1 truncate underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control ${touch ? 'leading-[44px]' : 'leading-6'}`}
        >
          {item.label}
        </Link>
      ) : (
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      )}
      {/* The space keeps label and status apart where the flex gap does not apply. */}{' '}
      {item.status && <span className="shrink-0 text-neutral-text-secondary">{item.status}</span>}
    </li>
  );
}
