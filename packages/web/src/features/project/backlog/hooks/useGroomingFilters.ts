/**
 * Grooming filter state (issue 1044): the search query, DoR-state facet, label facet and
 * "unestimated only" toggle shared by the desktop bar and the mobile toolbar.
 *
 * The URL is the only store (#3886), so a copied address opens the same list. Search and
 * labels use the shared filter's keys (`q`, `label`) with the same meaning; readiness
 * (`dor`) and `unestimated` exist only here.
 */

import { useCallback, useMemo } from 'react';
import type { DorState } from '@/types';
import { useUrlWriter } from '@/hooks/useUrlSettings';
import { MAX_QUERY_LENGTH } from '@/components/filters/shared/sharedFilters';
import { isFilterActive, type GroomingFilters } from '../filter';

export interface GroomingFilterControls {
  filters: GroomingFilters;
  active: boolean;
  setQuery: (query: string) => void;
  toggleDor: (state: DorState) => void;
  setUnestimatedOnly: (on: boolean) => void;
  setLabelIds: (ids: string[]) => void;
  reset: () => void;
}

const DOR_STATES: ReadonlySet<string> = new Set<DorState>(['idea', 'refine', 'ready']);

const list = (params: URLSearchParams, key: string): string[] => [
  ...new Set((params.get(key) ?? '').split(',').filter(Boolean)),
];

/** Read the grooming filter out of a query string. Values it does not know are ignored. */
export function parseGroomingFilters(params: URLSearchParams): GroomingFilters {
  return {
    query: (params.get('q') ?? '').slice(0, MAX_QUERY_LENGTH),
    dorStates: list(params, 'dor').filter((v): v is DorState => DOR_STATES.has(v)),
    unestimatedOnly: params.get('unestimated') === '1',
    labelIds: list(params, 'label'),
  };
}

export function useGroomingFilters(): GroomingFilterControls {
  const [searchParams, write] = useUrlWriter();
  const filters = useMemo(() => parseGroomingFilters(searchParams), [searchParams]);

  const setQuery = useCallback(
    (query: string) => write({ q: query.slice(0, MAX_QUERY_LENGTH) || null }),
    [write],
  );
  const { dorStates } = filters;
  const toggleDor = useCallback(
    (state: DorState) => {
      const next = dorStates.includes(state)
        ? dorStates.filter((s) => s !== state)
        : [...dorStates, state];
      write({ dor: next.join(',') || null });
    },
    [dorStates, write],
  );
  const setUnestimatedOnly = useCallback(
    (on: boolean) => write({ unestimated: on ? '1' : null }),
    [write],
  );
  const setLabelIds = useCallback(
    (labelIds: string[]) => write({ label: labelIds.join(',') || null }),
    [write],
  );
  const reset = useCallback(
    () => write({ q: null, dor: null, unestimated: null, label: null }),
    [write],
  );

  const active = useMemo(() => isFilterActive(filters), [filters]);

  return { filters, active, setQuery, toggleDor, setUnestimatedOnly, setLabelIds, reset };
}
