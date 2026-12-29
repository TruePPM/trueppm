/**
 * Hook for GET /api/v1/projects/{pk}/imports/ — import provenance list (#799).
 *
 * Read-only audit list of MS Project (and future format) import attempts
 * for a project: filename, who initiated it, when, status, and task count.
 * Member+ on the project. Rows are purged after 7 days
 * (`purge_old_import_requests`), so this is a recent-activity view, not a
 * durable audit log — durable audit lives on the enterprise overlay.
 */

import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';

// ---------------------------------------------------------------------------
// API response shapes (hand-declared; do NOT edit src/api/types.ts).
// ---------------------------------------------------------------------------

export type ImportRequestStatus = 'pending' | 'dispatched' | 'done' | 'dead';

export interface ImportProvenanceRow {
  id: string;
  filename: string;
  status: ImportRequestStatus;
  creates_project: boolean;
  requested_at: string;
  /** Display username; null when the initiating user was deleted. */
  initiated_by_username: string | null;
  /**
   * Tasks created by the import, read from the linked TaskRun summary.
   * Null until the worker writes its summary (PENDING / DISPATCHED rows) or
   * when an import failed before any tasks were created.
   */
  task_count: number | null;
  /**
   * Everything the import did not carry over, plus the unmatched-person and
   * creation-cap notices (#2485). Empty for a queued or failed import.
   */
  warnings?: string[];
}

interface ListResponse {
  results: ImportProvenanceRow[];
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

/**
 * List recent import requests for a project, newest first.
 *
 * Returns an empty array when no imports have been recorded — the consumer
 * should treat empty as "hide the provenance UI". The query is disabled
 * when projectId is undefined.
 */
export function useImportRequests(projectId: string | undefined) {
  return useQuery<ImportProvenanceRow[]>({
    queryKey: ['project-imports', projectId],
    queryFn: async () => {
      return fetchAllPages<ImportProvenanceRow>(`/projects/${projectId}/imports/`);
    },
    enabled: !!projectId,
  });
}

/** Poll cadence while an import is not yet terminal. */
export const IMPORT_POLL_INTERVAL_MS = 1500;
/**
 * Polls before giving up (about two minutes). A row that never appears (purged,
 * or a worker that never ran) must not poll for as long as the modal is open.
 */
export const IMPORT_POLL_MAX_ATTEMPTS = 80;

/**
 * Poll one import request until it reaches a terminal state, so the modal that
 * queued it can show the outcome (#4940).
 *
 * The 202 only confirms the file was queued; the summary exists once the worker
 * finishes. Reads the provenance list (the API has no per-request MS Project
 * status endpoint) and picks the row by id. `row` is `null` until the first
 * response, or when the request has already been purged. Polling stops at a
 * terminal state, after {@link IMPORT_POLL_MAX_ATTEMPTS} polls, or when the
 * consuming component unmounts (the modal closing).
 */
export function useImportRequestOutcome(
  projectId: string | null | undefined,
  importRequestId: string | null | undefined,
) {
  const queryClient = useQueryClient();
  const queryKey = ['project-imports', projectId, 'outcome', importRequestId];
  const query = useQuery<ImportProvenanceRow | null>({
    queryKey,
    enabled: !!projectId && !!importRequestId,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === 'done' || status === 'dead') return false;
      // Failed polls count too: `dataUpdateCount` alone never moves while the
      // endpoint keeps returning 5xx or the network is down, so the poll would
      // run for as long as the modal is open.
      const attempts = query.state.dataUpdateCount + query.state.errorUpdateCount;
      return attempts >= IMPORT_POLL_MAX_ATTEMPTS ? false : IMPORT_POLL_INTERVAL_MS;
    },
    queryFn: async () => {
      const res = await apiClient.get<ListResponse>(`/projects/${projectId}/imports/`);
      return res.data.results.find((r) => r.id === importRequestId) ?? null;
    },
  });
  const status = query.data?.status;
  // The worker writes the tasks and dependencies after the 202, so this is the first
  // moment the getting-started checklist's schedule facts can have moved.
  useEffect(() => {
    if (status === 'done') invalidateGettingStarted(queryClient);
  }, [status, queryClient]);
  // `gaveUp`: the poll ceiling was reached with no terminal row. Read from the
  // query state because the result object does not expose the update count.
  const state = queryClient.getQueryState(queryKey);
  const gaveUp =
    status !== 'done' &&
    status !== 'dead' &&
    (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0) >= IMPORT_POLL_MAX_ATTEMPTS;
  return { ...query, gaveUp };
}
