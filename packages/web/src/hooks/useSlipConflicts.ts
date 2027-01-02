import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import type { ExternalTaskCard } from '@/api/types';

/**
 * A committed sprint task pushed past its sprint's finish by a cross-project
 * link (ADR-0120 D4). The program scheduling pass writes these; the API only
 * reads and acknowledges them.
 */
export interface CrossProjectSlipConflict {
  id: string;
  sprint: string;
  sprint_name: string;
  sprint_finish_date: string;
  task: string;
  task_name: string;
  task_hex_id: string;
  project_id: string;
  /** The D5 card of the task on the other end; `null` once the link is gone. */
  upstream_task: ExternalTaskCard | null;
  pushed_to: string;
  /** Times an already-acknowledged conflict came back worse. */
  re_slip_count: number;
}

/** Narrow the list to one sprint (sprint header) or one program (program view). */
export type SlipConflictScope = { sprint: string } | { program: string };

/**
 * GET /api/v1/slip-conflicts/?open=true — the unresolved, unacknowledged set. The
 * server lists only conflicts in projects the caller is a member of. The
 * `slip-conflicts` key prefix is what the WebSocket handlers invalidate.
 */
export function useOpenSlipConflicts(scope: SlipConflictScope) {
  return useQuery({
    queryKey: ['slip-conflicts', scope],
    queryFn: () =>
      fetchAllPages<CrossProjectSlipConflict>('/slip-conflicts/', { ...scope, open: true }),
  });
}

/**
 * POST /api/v1/slip-conflicts/{id}/acknowledge/ — "seen, handling it". It changes
 * no schedule, sprint or commitment. No offline queue: the call site disables the
 * control while offline. The list refetches however the call ends, because a 400
 * (already resolved) means the row on screen is stale.
 */
export function useAcknowledgeSlipConflict() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.post(`/slip-conflicts/${id}/acknowledge/`);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['slip-conflicts'] }),
  });
}
