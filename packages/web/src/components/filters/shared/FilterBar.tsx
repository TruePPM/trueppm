import { useId, useState, type ReactNode, useRef } from 'react';
import { createPortal } from 'react-dom';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { FOCUS_RING } from '@/components/page2/classes';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFilterAnnouncement } from '@/hooks/useFilterAnnouncement';
import { useFeatureFlag } from '@/lib/featureFlags';
import { FilterChips } from './FilterChips';
import { FilterPanel } from './FilterPanel';
import type { SavedViews } from '@/features/savedViews/useSavedViews';
import type { ViewFilters } from './useViewFilters';

/** "9 of 41 match", or "9 / 41" where a view asks for the short form. */
function resultText(view: ViewFilters, compact: boolean): string {
  return compact
    ? `${view.matching} / ${view.total}`
    : `${view.matching} of ${view.total} ${view.capability.noun}`;
}

function ResultLine({
  view,
  compact,
  phone,
}: {
  view: ViewFilters;
  compact: boolean;
  phone: boolean;
}) {
  const place = 'shrink-0 whitespace-nowrap text-xs max-md:order-last max-md:w-full';
  const { status } = view;
  if (status === 'idle') return null;
  if (status === 'first-load') {
    return (
      <span
        role="img"
        aria-label="Counting matches"
        data-testid="filter-result-skeleton"
        data-fit-min=""
        className="h-3 w-20 shrink-0 rounded bg-p1-surface-3 motion-safe:animate-pulse max-md:order-last"
      />
    );
  }
  if (status === 'filtering')
    return (
      <span data-fit-min="" className={`${place} text-p1-text-2`}>
        Filtering…
      </span>
    );
  if (status === 'error') {
    return (
      <span role="alert" data-fit-min="" className={`${place} text-p1-risk-text`}>
        <span aria-hidden="true">◆ </span>
        {view.ids === null ? 'Filter not applied, showing all' : 'Showing the last result'}{' '}
        <button
          type="button"
          onClick={view.retry}
          className={`h-9 rounded-md px-1 font-semibold underline max-md:h-11 ${FOCUS_RING}`}
        >
          Retry
        </button>
      </span>
    );
  }
  const note = phone && view.capability.phoneNote ? ` · ${view.capability.phoneNote}` : '';
  return (
    <span
      data-testid="filter-result"
      data-fit-min=""
      className={`${place} tabular-nums text-p1-text-2`}
    >
      {resultText(view, compact)}
      {note}
    </span>
  );
}

/** 32px like the toolbar's other controls, with the hit area carried to 44px around it. */
const COMPACT_BUTTON =
  "relative h-8 before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-[max(100%,2.75rem)] before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']";

export interface FilterBarProps {
  view: ViewFilters;
  /** The view's own toggles, listed under "This view only". They are never carried. */
  viewOnly?: ReactNode;
  /** The project's saved views, listed in the panel. */
  savedViews?: SavedViews;
  /** How many of those toggles are on; added to the button's count. */
  viewOnlyCount?: number;
  /**
   * For a toolbar that measures itself: shortens the result line to "9 / 41" and drops
   * the bar's own minimum width, because the toolbar charges it by `data-fit-min`.
   */
  compact?: boolean;
}

/**
 * The shared Filter control for a view's toolbar: button, result line, chips.
 *
 * It takes the row's free space and gives it back first: chips collapse to "+N more"
 * before anything beside the bar has to move, and the bar itself never wraps above a phone.
 */
export function FilterBar({
  view,
  viewOnly,
  savedViews,
  viewOnlyCount = 0,
  compact = false,
}: FilterBarProps) {
  const phone = useBreakpoint() === 'sm';
  // The panel is portaled out of the shell, which is what sets the new typeface.
  const font = useFeatureFlag(SHELL_V2_FLAG) ? 'font-display' : '';
  const headingId = useId();
  const [focus, setFocus] = useState<'search' | 'active'>('search');
  const { panelOpen, setPanelOpen, filterButtonRef } = view;
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open: panelOpen && !phone,
    width: 360,
    estimatedHeight: 520,
    onDismiss: () => close(false),
  });

  const open = (target: 'search' | 'active') => {
    setFocus(target);
    setPanelOpen(true);
  };
  const flushSearchRef = useRef<() => void>(() => undefined);
  const close = (refocus = true) => {
    flushSearchRef.current();
    flushSearchRef.current = () => undefined;
    setPanelOpen(false);
    setFocus('search');
    if (refocus) filterButtonRef.current?.focus();
  };

  const count = view.entries.length + viewOnlyCount;
  const settledCount = useFilterAnnouncement(
    view.status === 'ready' ? `${view.matching} of ${view.total} tasks match.` : '',
  );
  const panel = (
    <FilterPanel
      view={view}
      headingId={headingId}
      // On a phone, focusing the box would raise the keyboard over the sheet.
      focus={phone && focus === 'search' ? 'none' : focus}
      viewOnly={viewOnly}
      savedViews={savedViews}
      phone={phone}
      onClose={() => close()}
      flushRef={flushSearchRef}
    />
  );

  return (
    <div
      data-testid="filter-bar"
      className={`flex min-w-0 flex-1 items-center gap-2 max-md:basis-full max-md:flex-wrap ${compact ? '' : 'md:min-w-64'}`}
    >
      <button
        ref={(el) => {
          filterButtonRef.current = el;
          triggerRef.current = el;
        }}
        type="button"
        data-fit-min=""
        aria-haspopup="dialog"
        aria-expanded={panelOpen}
        aria-label={count > 0 ? `Filter, ${count} active` : 'Filter'}
        onClick={() => (panelOpen ? close() : open('search'))}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 ${compact ? COMPACT_BUTTON : 'h-9 max-md:h-11 [@media(pointer:coarse)]:h-11'} ${FOCUS_RING}`}
      >
        Filter
        {count > 0 && (
          <span
            aria-hidden="true"
            className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-p1-brand-tint px-1 text-xs font-semibold tabular-nums"
          >
            {count}
          </span>
        )}
      </button>
      <ResultLine view={view} compact={compact} phone={phone} />
      {view.entries.length > 0 && !view.chipsHidden && (
        <FilterChips view={view} phone={phone} onMore={() => open('active')} />
      )}

      <span aria-live="polite" className="sr-only">
        {view.announcement || settledCount}
      </span>

      {phone ? (
        <BottomSheet isOpen={panelOpen} onClose={() => close()} titleId={headingId} size="large">
          {panel}
        </BottomSheet>
      ) : (
        panelOpen &&
        popoverStyle &&
        createPortal(
          // Escape bubbles here from whatever holds focus inside the panel.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div
            ref={popoverRef}
            role="dialog"
            aria-labelledby={headingId}
            style={popoverStyle}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              close();
            }}
            className={`z-50 overflow-y-auto rounded-lg border border-p1-hairline-strong bg-p1-surface-1 shadow-pop ${font}`}
          >
            {panel}
          </div>,
          document.body,
        )
      )}
    </div>
  );
}
