import { useQuery, type UseQueryResult, queryOptions } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { Program } from '@/api/types';

/**
 * The read behind {@link usePrograms}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function programsQueryOptions() {
  return queryOptions({
    queryKey: ['programs'],
    queryFn: async () => {
      return fetchAllPages<Program>('/programs/');
    },
  });
}

/**
 * GET /api/v1/programs/ — programs the current user is a member of (ADR-0070).
 *
 * Cached under ``['programs']`` so a single fetch services the sidebar
 * section, the /programs list page, and any header surface that needs to
 * count "how many programs do I belong to".
 *
 * The server list defaults to page_size=200 (DirectoryPagination, ADR-0401) so the
 * sidebar and command palette don't silently truncate at the default 50-program
 * page (#1940) — no client param needed.
 */
export function usePrograms(): UseQueryResult<Program[]> {
  return useQuery(programsQueryOptions());
}
