import type { ExternalTaskCard } from '@/api/types';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import type { LinkType } from '@/types';

/**
 * D5 ExternalTaskCard — the minimal, redacted cross-project task card
 * (ADR-0120 D5). Scheduling facts only; the API deliberately omits
 * description, assignee, status, and points so a reviewer can name the
 * counterpart task without leaking team-private data from a project they may
 * not be able to open.
 */
export type { ExternalTaskCard };

interface ApiPendingDependency {
  id: string;
  predecessor: string;
  successor: string;
  dep_type: LinkType;
  lag: number;
  pending_acceptance: boolean;
  predecessor_card: ExternalTaskCard | null;
  successor_card: ExternalTaskCard | null;
}

export interface PendingIncomingDep {
  id: string;
  depType: LinkType;
  lag: number;
  /** The upstream (blocking) task in the sibling project — D5 card. */
  predecessorCard: ExternalTaskCard | null;
  /** The reviewer's own task the edge would newly constrain — D5 card. */
  successorCard: ExternalTaskCard | null;
}

export interface PendingIncomingDepsResult {
  /**
   * `[]` while the query is loading AND after it failed — a consumer that
   * gates a consent surface on `items.length` must read `isLoading` / `error`
   * first, or an unresolved read passes as "nothing pending" (#3424).
   */
  items: PendingIncomingDep[];
  isLoading: boolean;
  error: Error | null;
  /** Re-run just this query — wired to the banner's error-state Retry. */
  refetch: () => void;
}

function pendingIncomingQuery(projectId: string | null) {
  return {
    queryKey: ['pending-incoming-deps', projectId ?? undefined],
    queryFn: () =>
      fetchAllPages<ApiPendingDependency>('/dependencies/', { pending_for_project: projectId }),
  };
}

/** A proposed edge's two task ids, for drawing it on a multi-project chart. */
export interface PendingEdge {
  id: string;
  predecessor: string;
  successor: string;
  depType: LinkType;
  lag: number;
}

/**
 * The pending edges with either end in any of several projects, for drawing them.
 * Either end, not `pending_for_project` (incoming only): whoever proposed a link
 * may belong to the upstream project alone (ADR-0120 D2/D5). Seeing an edge here
 * grants nothing; accept and decline stay with {@link usePendingIncomingDeps}'
 * consumers, under the downstream project's role.
 *
 * The key extends `['pending-incoming-deps', id]`, so a prefix invalidation
 * refreshes both reads. A failed read draws no proposed line.
 */
export function usePendingEdges(projectIds: string[]): PendingEdge[] {
  return useQueries({
    queries: projectIds.map((id) => ({
      queryKey: ['pending-incoming-deps', id, 'either-end'],
      queryFn: () =>
        fetchAllPages<ApiPendingDependency>('/dependencies/', {
          involves_project: id,
          pending_acceptance: 'true',
        }),
    })),
    combine: combinePendingEdges,
  });
}

// Module scope so `useQueries` can memoize the combined array between renders.
function combinePendingEdges(results: { data?: ApiPendingDependency[] }[]): PendingEdge[] {
  const byId = new Map<string, PendingEdge>();
  for (const result of results) {
    for (const d of result.data ?? []) {
      // A server without the `pending_acceptance` filter ignores it and returns
      // accepted edges too; never draw one of those as proposed.
      if (!d.pending_acceptance) continue;
      // Both ends may be lanes the caller can open: one edge, two reads.
      byId.set(d.id, {
        id: d.id,
        predecessor: d.predecessor,
        successor: d.successor,
        depType: d.dep_type,
        lag: d.lag,
      });
    }
  }
  return [...byId.values()];
}

/**
 * GET /api/v1/dependencies/?pending_for_project=<projectId> — the *incoming*
 * pending cross-project edges a downstream (successor) team must review
 * (ADR-0120 D2). Only edges whose successor sits in this project and that are
 * still inert (pending_acceptance) come back; the server also narrows to what
 * the caller may already see. Backs the schedule review banner.
 */
export function usePendingIncomingDeps(projectId: string | null): PendingIncomingDepsResult {
  const query = useQuery({ ...pendingIncomingQuery(projectId), enabled: !!projectId });

  const items: PendingIncomingDep[] = (query.data ?? []).map((d) => ({
    id: d.id,
    depType: d.dep_type,
    lag: d.lag,
    predecessorCard: d.predecessor_card,
    successorCard: d.successor_card,
  }));

  return {
    items,
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
  };
}

export type ResolveAction = 'accept' | 'reject';

/**
 * POST /api/v1/dependencies/{id}/accept|reject/ — resolve a pending
 * cross-project edge (ADR-0120 D2 / C2). The server is the real gate: only a
 * Scheduler+ on the successor's project may act, so this mutation only wires
 * the affordance — a caller without authority gets a 403.
 *
 * No offline queue: consent is a deliberate, one-shot decision on shared
 * cross-team state, not a field edit to reconcile later — the affordance is
 * disabled offline at the call site instead. On success we invalidate the
 * pending list (the row is gone), and the dependency + tasks queries because an
 * accept binds the edge and cascades CPM across both endpoints.
 */
export function useResolvePendingDependency(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, action }: { id: string; action: ResolveAction }) => {
      const res = await apiClient.post<ApiPendingDependency>(`/dependencies/${id}/${action}/`);
      return res.data;
    },
    onSuccess: (_row, { action }) => {
      // A rejection soft-deletes the edge, which can be the project's only one. An
      // accept binds a row that already existed, so it moves no checklist fact.
      if (action === 'reject') invalidateGettingStarted(queryClient);
      // Every project's: the program view also holds this edge under the
      // upstream project's either-end read.
      void queryClient.invalidateQueries({ queryKey: ['pending-incoming-deps'] });
      void queryClient.invalidateQueries({
        queryKey: ['dependencies', projectId ?? undefined],
      });
      void queryClient.invalidateQueries({
        queryKey: ['tasks', projectId ?? undefined],
      });
      // The program schedule view hosts this review too (issue 1118).
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'programs' && q.queryKey[2] === 'schedule',
      });
    },
  });
}
