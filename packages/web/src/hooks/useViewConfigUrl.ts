import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';

/** A string writes the key, `null` removes it, `undefined` leaves it as the URL has it. */
export type ViewConfigParams = Record<string, string | null | undefined>;

/**
 * Keeps a view's configuration in the address bar, so a copied URL opens the same
 * view (#3886). One call writes all of a view's keys in one replace; separate
 * writes in one tick would overwrite each other. The hash and location state are
 * kept, so a `#task-` deep link survives. The write is re-asserted whenever the
 * query changes, because another writer on the page can overwrite it.
 *
 * Reading the keys back is the view's job: a value from a link applies to that
 * visit and must not be saved over the reader's own stored preference.
 */
export function useViewConfigUrl(params: ViewConfigParams): void {
  const location = useLocation();
  const navigate = useNavigate();
  // Same guard as `usePageSearchParams`: never write once another page owns the URL.
  const ownPath = useRef(window.location.pathname);
  useEffect(() => {
    ownPath.current = window.location.pathname;
  }, [location.pathname]);

  const wanted = JSON.stringify(params);
  useEffect(() => {
    if (window.location.pathname !== ownPath.current) return;
    const current = new URLSearchParams(location.search);
    const next = new URLSearchParams(current);
    for (const [key, value] of Object.entries(JSON.parse(wanted) as ViewConfigParams)) {
      // `undefined` does not survive the JSON round trip, which is what "leave it" needs.
      if (value === null) next.delete(key);
      else if (value !== undefined) next.set(key, value);
    }
    if (next.toString() === current.toString()) return;
    void navigate(
      { search: `?${next.toString()}`, hash: location.hash },
      { replace: true, state: location.state as unknown },
    );
  }, [wanted, location, navigate]);
}
