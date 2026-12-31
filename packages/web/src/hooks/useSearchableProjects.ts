import { useEffect, useMemo, useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { projectsQueryOptions, useProjects, type UseProjectsResult } from '@/hooks/useProjects';
import type { Project } from '@/types';

/** A project list that stops short of the server's total. */
export interface ListCutoff {
  shown: number;
  total: number;
}

export interface UseSearchableProjectsResult extends UseProjectsResult {
  /** Set only when the first page does not hold every project. */
  cutoff: ListCutoff | null;
}

const DEBOUNCE_MS = 200;

interface Found {
  total: number | undefined;
  byTerm: ReadonlyMap<string, Project[]>;
}
const NOTHING: Found = { total: undefined, byTerm: new Map() };

/**
 * {@link useProjects} for a picker with a search box (#5619). The list read is one
 * page, so when it is cut off a typed query also goes to `/projects/?search=` and
 * the matches join `data`; the picker keeps filtering `data` by name as before.
 * Below the page limit this is `useProjects` and sends nothing extra.
 *
 * Matches stay in `data` after the query is cleared, so a picked project that is
 * not on the first page does not vanish from its picker.
 */
export function useSearchableProjects(search: string): UseSearchableProjectsResult {
  const base = useProjects();
  const loaded = base.data?.length ?? 0;
  const total = base.count;
  const cutoff = useMemo(
    () => (total !== undefined && total > loaded ? { shown: loaded, total } : null),
    [loaded, total],
  );

  const term = search.trim();
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(term), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  // Built only when needed, so a caller below the limit never touches the search read.
  const searching = cutoff !== null && debounced !== '';
  const { data: matches } = useQuery({
    queryKey: ['projects', 'search', debounced],
    queryFn: searching ? projectsQueryOptions(debounced).queryFn : skipToken,
  });

  // Matches per search term, with the server total they were read against. Reset and
  // merge are one update: done separately, a reset could outlive unchanged matches.
  const [found, setFound] = useState<Found>(NOTHING);
  const items = searching ? matches?.items : undefined;
  useEffect(() => {
    setFound((prev) => {
      // A changed total means a project was added or removed, so other terms may be stale.
      const byTerm = new Map(prev.total === total ? prev.byTerm : NOTHING.byTerm);
      // Replacing the term's own entry lets a match the server stops returning drop out.
      if (items) byTerm.set(debounced, items);
      return { total, byTerm };
    });
  }, [items, total, debounced]);

  const data = useMemo(() => {
    if (!base.data || found.byTerm.size === 0) return base.data;
    const extra = new Map([...found.byTerm.values()].flat().map((p) => [p.id, p]));
    for (const p of base.data) extra.delete(p.id);
    return extra.size === 0 ? base.data : [...base.data, ...extra.values()];
  }, [base.data, found]);

  return { ...base, data, cutoff };
}
