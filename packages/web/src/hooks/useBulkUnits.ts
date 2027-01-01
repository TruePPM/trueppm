import axios from 'axios';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { BulkUnitsProject, BulkUnitsResult } from '@/api/types';
import { invalidateBookingLoad } from './bookingLoad';
import { CHECK_DELAY_MS, useSettled } from './useAllocation';

/** One allocation for several of a person's assignments, before it is saved. */
export interface BulkUnitsProposal {
  resource: string;
  assignments: string[];
  /** Decimal units, 1 being full time. */
  units: number;
}

/** Cache key of one proposal's check. Every field is in it, so no answer outlives its input. */
export function bulkUnitsKey(p: BulkUnitsProposal) {
  return ['bulk-units-check', p.resource, [...p.assignments].sort(), p.units.toFixed(2)] as const;
}

function send(p: BulkUnitsProposal, extra: object, config?: object) {
  return apiClient.post<BulkUnitsResult>(
    `/resources/${p.resource}/assignments/units/`,
    { assignments: p.assignments, units: p.units.toFixed(2), ...extra },
    config,
  );
}

export interface BulkUnitsCheckState {
  /** One entry per project the selection touches, or undefined while there is no answer. */
  projects: BulkUnitsProject[] | undefined;
  isChecking: boolean;
  /** Why the check gave no answer. Nothing may be saved while this is set. */
  error: Error | null;
  retry: () => void;
}

/**
 * What the change would do to the person's load, project by project, with the whole
 * selection counted (`POST /resources/{id}/assignments/units/?dry_run=1`, which writes
 * nothing). Asked once the selection and number settle; pass null when nothing is proposed.
 */
export function useBulkUnitsCheck(proposal: BulkUnitsProposal | null): BulkUnitsCheckState {
  const settled = useSettled(
    proposal ? JSON.stringify(bulkUnitsKey(proposal)) : null,
    CHECK_DELAY_MS,
  );
  const query = useQuery({
    queryKey: proposal ? bulkUnitsKey(proposal) : ['bulk-units-check', 'none'],
    queryFn: async ({ signal }) => {
      const res = await send(proposal as BulkUnitsProposal, {}, { params: { dry_run: 1 }, signal });
      return res.data.projects;
    },
    enabled: proposal !== null && settled,
    retry: false,
    gcTime: 0,
    // It must not change under a reason being typed; the server judges again on save.
    staleTime: Infinity,
  });
  const isError = query.isError && !query.isFetching;
  return {
    projects: proposal ? query.data : undefined,
    isChecking: proposal !== null && query.data === undefined && !isError,
    error: proposal && isError ? query.error : null,
    retry: () => void query.refetch(),
  };
}

/** The per-project answer inside an "over the ceiling" 409, or null for any other failure. */
export function bulkUnitsRefusal(error: unknown): BulkUnitsProject[] | null {
  if (!axios.isAxiosError<{ code?: string; projects?: BulkUnitsProject[] }>(error)) return null;
  const { status, data } = error.response ?? {};
  if (status !== 409 || data?.code !== 'allocation_over_ceiling') return null;
  return data.projects ?? null;
}

/**
 * Save one allocation on every selected assignment, or on none of them.
 *
 * `reasons` maps a project to why its part may go over the ceiling. A save refused after a
 * clean check writes the server's answer under the check's key, so it shows in one place.
 */
export function useSaveBulkUnits() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      proposal,
      reasons,
    }: {
      proposal: BulkUnitsProposal;
      reasons: Record<string, string>;
    }) => {
      const res = await send(proposal, {
        accept_overages: Object.entries(reasons).map(([project, reason]) => ({ project, reason })),
      });
      return res.data;
    },
    onSuccess: (result, { proposal }) => {
      for (const { project } of result.projects) {
        invalidateBookingLoad(queryClient, project);
        for (const key of ['tasks', 'resource-allocation', 'project-resource-pool']) {
          void queryClient.invalidateQueries({ queryKey: [key, project] });
        }
      }
      void queryClient.invalidateQueries({ queryKey: ['task-assignments'] });
      // Returned, so the save stays pending until the list shows what was saved.
      return queryClient.invalidateQueries({
        queryKey: ['resource-assignments', proposal.resource],
      });
    },
    onError: (error, { proposal }) => {
      const projects = bulkUnitsRefusal(error);
      if (projects) queryClient.setQueryData(bulkUnitsKey(proposal), projects);
    },
  });
}
