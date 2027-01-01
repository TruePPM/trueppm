import { useCallback } from 'react';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { parseBoardSort, type BoardSort } from './boardSort';

/**
 * The Board's sort and column switches. The URL is the only store, as it is for the
 * shared filters: each setter is one write from an event handler and nothing mirrors
 * state back, so there is no second writer to race on arrival. Defaults are left out.
 */
export function useBoardViewUrl() {
  const [searchParams, setSearchParams] = usePageSearchParams();
  const write = useCallback(
    (key: string, value: string | null) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        // Without the flush a ticked menu item springs back until the router's
        // transition lands.
        { replace: true, flushSync: true },
      ),
    [setSearchParams],
  );
  const showWip = searchParams.get('wip') !== '0';
  const showFields = searchParams.get('fields') !== '0';
  const showSpi = searchParams.get('spi') === '1';
  return {
    sort: parseBoardSort(searchParams.get('sort')),
    setSort: useCallback(
      (next: BoardSort) => write('sort', next === 'priority' ? null : next),
      [write],
    ),
    showWip,
    toggleWip: () => write('wip', showWip ? '0' : null),
    showFields,
    toggleFields: () => write('fields', showFields ? '0' : null),
    showSpi,
    toggleSpi: () => write('spi', showSpi ? null : '1'),
  };
}
