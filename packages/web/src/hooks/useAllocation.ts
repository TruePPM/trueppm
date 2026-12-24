import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import type {
  AllocationRefusal,
  AllocationRequest,
  AllocationResult,
  AllocationVerdict,
  RosterLoad,
} from '@/api/types';

/** A booking to judge: what a save would send, before any overage is accepted. */
export type AllocationProposal = Pick<
  AllocationRequest,
  'project' | 'resource' | 'share_pct' | 'start' | 'end'
>;

/** Long enough that holding the stepper asks once, short enough to feel immediate. */
const CHECK_DELAY_MS = 350;

/**
 * Every rostered person's booking, ceiling, fullest week and visible shares:
 * `GET /projects/{id}/roster-load/`.
 *
 * The key sits UNDER the roster's own (`project-resource-pool`) on purpose. Whatever
 * makes the roster stale makes this stale too: a peer's booking, an assignment, a
 * capacity override, a changed availability baseline. Prefix invalidation then covers
 * all of them, including the ones written later.
 */
export function useRosterLoad(projectId: string) {
  return useQuery({
    queryKey: ['project-resource-pool', projectId, 'load'],
    queryFn: async () => {
      const res = await apiClient.get<RosterLoad>(`/projects/${projectId}/roster-load/`);
      return res.data;
    },
    enabled: Boolean(projectId),
    staleTime: 30_000,
  });
}

/** Cache key of one proposal's verdict. Every field is in it, so no verdict outlives its input. */
export function allocationCheckKey(p: AllocationProposal) {
  return ['allocation-check', p.project, p.resource, p.share_pct, p.start, p.end] as const;
}

export interface AllocationCheckState {
  /** The verdict on exactly this proposal, or undefined while there is none. */
  verdict: AllocationVerdict | undefined;
  isChecking: boolean;
  /** Why the check gave no verdict. Nothing may be saved while this is set. */
  error: Error | null;
  retry: () => void;
}

/**
 * The server's verdict on a proposed booking, asked for as the proposal settles
 * (`POST /allocations/?dry_run=1`, which writes nothing).
 *
 * A query rather than a mutation because the key carries the whole proposal: a slow
 * answer for 60% can never be shown against 80%. Pass null when nothing is proposed.
 */
export function useAllocationCheck(proposal: AllocationProposal | null): AllocationCheckState {
  const id = proposal ? JSON.stringify(allocationCheckKey(proposal)) : null;
  const [settledId, setSettledId] = useState<string | null>(null);
  useEffect(() => {
    if (id === null) return undefined;
    const timer = setTimeout(() => setSettledId(id), CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [id]);

  const query = useQuery({
    queryKey: proposal ? allocationCheckKey(proposal) : ['allocation-check', 'none'],
    queryFn: async ({ signal }) => {
      const res = await apiClient.post<AllocationResult>('/allocations/', proposal, {
        params: { dry_run: 1 },
        signal,
      });
      return res.data.verdict;
    },
    enabled: proposal !== null && settledId === id,
    retry: false,
    // Someone else's booking can change the answer, so none is kept for later.
    gcTime: 0,
  });

  const isError = query.isError && !query.isFetching;
  return {
    verdict: proposal ? query.data : undefined,
    isChecking: proposal !== null && query.data === undefined && !isError,
    error: proposal && isError ? query.error : null,
    retry: () => void query.refetch(),
  };
}

/** The verdict inside a "this breaks the ceiling" 409, or null for any other failure. */
export function allocationRefusalVerdict(error: unknown): AllocationVerdict | null {
  if (!axios.isAxiosError<Partial<AllocationRefusal>>(error)) return null;
  const { status, data } = error.response ?? {};
  if (status !== 409 || data?.code !== 'allocation_over_ceiling') return null;
  return data.verdict ?? null;
}

/**
 * Save a booking (`POST /allocations/`); a share of 0 removes it.
 *
 * The server judges again under a lock, so a save can still be refused after a clean
 * check. That refusal's verdict replaces the checked one in the cache, and whoever is
 * showing the check shows the new conflict with no second code path.
 */
export function useSaveAllocation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: AllocationRequest) => {
      const res = await apiClient.post<AllocationResult>('/allocations/', body);
      return res.data;
    },
    // Returned, so the save stays pending until the roster shows what was saved.
    onSuccess: (_result, body) =>
      queryClient.invalidateQueries({ queryKey: ['project-resource-pool', body.project] }),
    onError: (error, body) => {
      const verdict = allocationRefusalVerdict(error);
      if (verdict) queryClient.setQueryData(allocationCheckKey(body), verdict);
    },
  });
}
