import { useCallback } from 'react';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { RISK_FILTERS, type RiskFilter, type RiskOrdering } from '../riskFilters';

const ORDERINGS: ReadonlySet<string> = new Set<RiskOrdering>(['asc', 'desc', 'newest']);

function parseSegment(params: URLSearchParams): RiskFilter {
  const linked = RISK_FILTERS.find((f) => f.value === params.get('segment'))?.value;
  // `?severity=high` is the Overview "Open risks" drill-in (#1691).
  return linked ?? (params.get('severity') === 'high' ? 'high' : 'all');
}

/**
 * The risk register's segment and ordering. The URL is the only store: each setter is
 * one write from an event handler, so two changes in one act must be one call (a second
 * write in the same tick would overwrite the first). Defaults are left out.
 */
export function useRiskViewUrl() {
  const [searchParams, setSearchParams] = usePageSearchParams();
  const write = useCallback(
    (change: (next: URLSearchParams) => void) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          change(next);
          return next;
        },
        // The pressed segment follows the URL; without the flush it lags the click.
        { replace: true, flushSync: true },
      ),
    [setSearchParams],
  );
  const setFilter = useCallback(
    (filter: RiskFilter) =>
      write((next) => {
        next.delete('severity');
        if (filter === 'all') next.delete('segment');
        else next.set('segment', filter);
      }),
    [write],
  );
  const setOrdering = useCallback(
    (ordering: RiskOrdering) =>
      write((next) => {
        if (ordering === 'none') next.delete('order');
        else next.set('order', ordering);
      }),
    [write],
  );
  const order = searchParams.get('order');
  return {
    filter: parseSegment(searchParams),
    setFilter,
    ordering: (order !== null && ORDERINGS.has(order) ? order : 'none') as RiskOrdering,
    setOrdering,
  };
}
