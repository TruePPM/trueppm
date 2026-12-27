import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useSearchParams, type SetURLSearchParams } from 'react-router';

/**
 * `useSearchParams` for a view that writes its own state into the URL. The setter
 * does nothing once the address bar names another page.
 *
 * Routes load lazily inside a transition, so a view stays mounted, effects
 * included, after the router has moved on. The plain setter resolves against the
 * router's location, not the caller's, so a late write would rewrite the
 * destination's URL and drop its `#task-` hash or `?task=`.
 */
export function usePageSearchParams(): [URLSearchParams, SetURLSearchParams] {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  // Compared with the address bar's own earlier value, not with `pathname`: a
  // memory router never touches the address bar.
  const ownPath = useRef(window.location.pathname);
  // Declared before the caller's effects, so they see the updated path.
  useEffect(() => {
    ownPath.current = window.location.pathname;
  }, [pathname]);
  const setPageSearchParams = useCallback<SetURLSearchParams>(
    (...args) => {
      if (window.location.pathname === ownPath.current) setSearchParams(...args);
    },
    [setSearchParams],
  );
  return [searchParams, setPageSearchParams];
}
