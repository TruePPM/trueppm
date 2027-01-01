import { useEffect, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { invalidateBookingLoad } from '@/hooks/bookingLoad';
import type {
  AllocationRefusal,
  AllocationRequest,
  AllocationResult,
  AllocationVerdict,
  AssignmentCheck,
  RosterLoad,
} from '@/api/types';

/** A booking to judge: what a save would send, before any overage is accepted. */
export type AllocationProposal = Pick<
  AllocationRequest,
  'project' | 'resource' | 'share_pct' | 'start' | 'end'
>;

/** Long enough that holding the stepper asks once, short enough to feel immediate. */
export const CHECK_DELAY_MS = 350;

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

/** Turns true once `id` has stopped changing for `delayMs`. */
export function useSettled(id: string | null, delayMs: number): boolean {
  const [settledId, setSettledId] = useState<string | null>(null);
  useEffect(() => {
    if (id === null) return undefined;
    const timer = setTimeout(() => setSettledId(id), delayMs);
    return () => clearTimeout(timer);
  }, [id, delayMs]);
  return id !== null && settledId === id;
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
  const settled = useSettled(
    proposal ? JSON.stringify(allocationCheckKey(proposal)) : null,
    CHECK_DELAY_MS,
  );

  const query = useQuery({
    queryKey: proposal ? allocationCheckKey(proposal) : ['allocation-check', 'none'],
    queryFn: async ({ signal }) => {
      const res = await apiClient.post<AllocationResult>('/allocations/', proposal, {
        params: { dry_run: 1 },
        signal,
      });
      return res.data.verdict;
    },
    enabled: proposal !== null && settled,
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
    onSuccess: (_result, body) => {
      invalidateBookingLoad(queryClient, body.project);
      return queryClient.invalidateQueries({ queryKey: ['project-resource-pool', body.project] });
    },
    onError: (error, body) => {
      const verdict = allocationRefusalVerdict(error);
      if (verdict) queryClient.setQueryData(allocationCheckKey(body), verdict);
    },
  });
}

/** Assigning one person to one task at some units, before it is saved. */
export interface AssignmentProposal {
  project: string;
  task: string;
  resource: string;
  /** Decimal units, 1 being full time. */
  units: number;
}

/** Cache key of one assignment's check. Every field is in it, as for a booking. */
export function assignmentCheckKey(p: AssignmentProposal) {
  return ['assignment-check', p.project, p.task, p.resource, p.units.toFixed(2)] as const;
}

export interface AssignmentCheckState {
  /** The answer on exactly this proposal. `judged: false` is an answer, and not "fits". */
  result: AssignmentCheck | undefined;
  isChecking: boolean;
  /** Why the check gave no answer. Nothing may be saved while this is set. */
  error: Error | null;
  retry: () => void;
}

/**
 * What each proposed assignment would do to that person's load
 * (`GET /projects/{id}/assignment-check/`), in the order given. Writes nothing.
 *
 * `delayMs` waits for typing to stop; pass 0 where a proposal is already a decision.
 */
export function useAssignmentChecks(
  proposals: AssignmentProposal[],
  delayMs: number = CHECK_DELAY_MS,
): AssignmentCheckState[] {
  const settled = useSettled(
    proposals.length > 0 ? JSON.stringify(proposals.map(assignmentCheckKey)) : null,
    delayMs,
  );
  const queries = useQueries({
    queries: proposals.map((p) => ({
      queryKey: assignmentCheckKey(p),
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const res = await apiClient.get<AssignmentCheck>(
          `/projects/${p.project}/assignment-check/`,
          { params: { task: p.task, resource: p.resource, units: p.units.toFixed(2) }, signal },
        );
        return res.data;
      },
      enabled: settled,
      retry: false,
      gcTime: 0,
      // An answer can trigger a save, so it must not change because a window got focus.
      // The server judges again on save, which is what catches a stale one.
      staleTime: Infinity,
    })),
  });
  return queries.map((query) => {
    const isError = query.isError && !query.isFetching;
    return {
      result: query.data,
      isChecking: query.data === undefined && !isError,
      error: isError ? query.error : null,
      retry: () => void query.refetch(),
    };
  });
}

/** Whether a check found a week over the ceiling. */
export function checkBreaks(check: AssignmentCheckState | undefined): boolean {
  return check?.result?.verdict?.fits === false;
}
