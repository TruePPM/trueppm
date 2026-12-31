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
const NONE: Project[] = [];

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

  const [found, setFound] = useState<Project[]>(NONE);
  // A changed total means a project was added or removed, so earlier matches may be stale.
  useEffect(() => setFound(NONE), [base.count]);
  useEffect(() => {
    if (!matches) return;
    setFound((prev) => {
      const fresh = new Map(matches.items.map((p) => [p.id, p]));
      return [...prev.filter((p) => !fresh.has(p.id)), ...matches.items];
    });
  }, [matches]);

  const data = useMemo(() => {
    if (!base.data || found.length === 0) return base.data;
    const ids = new Set(base.data.map((p) => p.id));
    return [...base.data, ...found.filter((p) => !ids.has(p.id))];
  }, [base.data, found]);

  return { ...base, data, cutoff };
}
