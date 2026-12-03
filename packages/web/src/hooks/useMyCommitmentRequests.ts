/**
 * Commitment-change requests waiting on the caller (ADR-1485 D8, #5250).
 *
 * The read is `GET /me/commitment-requests/`: only projects where the caller can
 * accept scope changes contribute, so a member below the bar reads an empty
 * envelope. The decision reuses the existing single-row routes
 * `POST /scope-changes/{id}/accept|reject/`, which keep the role gate, refuse API
 * tokens and write the audit trail. A decision needs the server, so the caller
 * disables the buttons offline rather than queueing them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import type { MyCommitmentRequests } from '@/api/types';
import { toast } from '@/components/Toast/toast';
import { invalidateMyWork } from '@/hooks/myWorkQueryKeys';

export const MY_COMMITMENT_REQUESTS_KEY = ['me', 'commitment-requests'] as const;

export interface CommitmentRequestFilter {
  sprintId?: string;
  kind?: 'injection' | 'slip';
}

/** Read the requests waiting on the caller, optionally narrowed to a sprint or kind. */
export function useMyCommitmentRequests(filter: CommitmentRequestFilter = {}, enabled = true) {
  const { sprintId, kind } = filter;
  return useQuery({
    queryKey: [...MY_COMMITMENT_REQUESTS_KEY, sprintId ?? 'all', kind ?? 'all'],
    queryFn: async () => {
      const params: Record<string, string> = {};
      if (sprintId) params.sprint = sprintId;
      if (kind) params.kind = kind;
      const res = await apiClient.get<MyCommitmentRequests>('/me/commitment-requests/', {
        params,
      });
      return res.data;
    },
    enabled,
    staleTime: 30_000,
  });
}

/** The server's sentence when a slip no longer applies (ADR-1485 D1); the row is closed. */
export function staleSlipDetail(error: unknown): string | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 409) return null;
  const data = error.response.data as { code?: string; detail?: string } | undefined;
  return data?.code === 'commitment_slip_stale' ? (data.detail ?? null) : null;
}

/** Accept or decline one request in place. */
export function useDecideCommitmentRequest() {
  const queryClient = useQueryClient();
  function invalidate() {
    void queryClient.invalidateQueries({ queryKey: MY_COMMITMENT_REQUESTS_KEY });
    void queryClient.invalidateQueries({ queryKey: ['sprints'] });
    void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    invalidateMyWork(queryClient);
  }
  return useMutation({
    mutationFn: async ({ id, accept }: { id: string; accept: boolean }) => {
      await apiClient.post(`/scope-changes/${id}/${accept ? 'accept' : 'reject'}/`, {});
      return accept;
    },
    onSuccess: (accept) => {
      toast.success(accept ? 'Date change accepted' : 'Date change declined');
      invalidate();
    },
    onError: (error) => {
      const stale = staleSlipDetail(error);
      if (stale) {
        // The server closed the stale row, so the list must refresh either way.
        toast.error(stale);
        invalidate();
        return;
      }
      toast.error("Couldn't record the decision. Try again.");
    },
  });
}
