import { useEffect, useState } from 'react';

/** Candidates for a Tab stop; `hasTabStop` then drops the `tabindex="-1"` ones. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]';

function hasTabStop(el: HTMLElement): boolean {
  return Array.from(el.querySelectorAll(FOCUSABLE)).some(
    (node) => node.getAttribute('tabindex') !== '-1',
  );
}

/**
 * True when a scroll region has content below or beside its fold AND nothing inside
 * it can take keyboard focus, so a keyboard user has no way to scroll it (WCAG 2.1.1;
 * axe `scrollable-region-focusable`).
 *
 * The caller puts `tabIndex={0}` on the region only while this is true. That is the
 * smallest mechanism that is right in every state: a region whose rows are focusable
 * already scrolls (the browser scrolls a focused row into view), so an unconditional
 * `tabindex` would mint a redundant tab stop on every such region, and a region that
 * fits needs none at all. Because both facts change at runtime, the answer is
 * re-measured on resize, on child resize, and on any DOM change under the region
 * (a pin added, an item rendered after a query resolves, a button becoming disabled).
 *
 * @param el Scroll container, or `null` before it mounts (held as state, not a ref,
 *   so the measurement runs when the node mounts late: rule 279).
 * @returns Whether the region itself must be a keyboard stop.
 */
export function useScrollRegionNeedsTabStop(el: HTMLElement | null): boolean {
  const [needsStop, setNeedsStop] = useState(false);

  useEffect(() => {
    if (!el) {
      setNeedsStop(false);
      return;
    }
    // The 1px slack absorbs sub-pixel rounding, as `useHasScrollBelow` does.
    // Set only on a change: the mutation callback fires on every DOM change under the
    // rail, and an unchanged `setState` outside `act` would still schedule a render.
    let last: boolean | undefined;
    const measure = () => {
      const overflows =
        el.scrollHeight - 1 > el.clientHeight || el.scrollWidth - 1 > el.clientWidth;
      const next = overflows && !hasTabStop(el);
      if (next === last) return;
      last = next;
      setNeedsStop(next);
    };
    measure();

    let ro: ResizeObserver | undefined;
    const observeChildren = () => {
      if (!ro) return;
      ro.disconnect();
      ro.observe(el);
      for (const child of Array.from(el.children)) ro.observe(child);
    };
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(measure);
      observeChildren();
    }
    // A content change does not resize the container, and a new child is not yet
    // observed, so re-observe as well as re-measure.
    let mo: MutationObserver | undefined;
    if (typeof MutationObserver === 'function') {
      mo = new MutationObserver(() => {
        observeChildren();
        measure();
      });
      mo.observe(el, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['tabindex', 'disabled', 'href'],
      });
    }
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [el]);

  return needsStop;
}
