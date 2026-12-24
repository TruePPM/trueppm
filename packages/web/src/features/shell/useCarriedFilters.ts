import { useCallback } from 'react';
import { useLocation } from 'react-router';
import { carriedFilterSearch } from '@/components/filters/shared/sharedFilters';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useFeatureFlag } from '@/lib/featureFlags';
import { segmentAfterRef } from '@/lib/refPath';

/**
 * The query string a project view link should carry so the shared task filter survives
 * the switch: `(toView) => '?owner=…'`, or `''` for a view that has no shared filter.
 */
export function useCarriedFilters(): (toView: string) => string {
  const { pathname, search } = useLocation();
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  const fromView = segmentAfterRef(pathname, 'project') ?? 'overview';
  return useCallback(
    (toView: string) => {
      let from = search;
      if (fromView === 'board' && !shellV2) {
        // The v1 Board writes its default sprint into the URL, so `sprint` there is not
        // something the person chose and must not arrive in the Grid as a filter.
        const params = new URLSearchParams(search);
        params.delete('sprint');
        from = params.toString();
      }
      return carriedFilterSearch(fromView, toView, from);
    },
    [fromView, search, shellV2],
  );
}
