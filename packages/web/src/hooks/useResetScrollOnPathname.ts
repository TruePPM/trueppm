import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router';

/**
 * Starts a scroll box that outlives child routes at the top of each new page
 * (rule 496). A query or hash change keeps the reader's place.
 *
 * A layout effect, so it runs before the incoming page's passive effects and a
 * page that scrolls itself to an anchor on mount still wins.
 */
export function useResetScrollOnPathname(el: HTMLElement | null): void {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    if (!el) return;
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }, [el, pathname]);
}
