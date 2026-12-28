import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';

interface ApiBaselineAcknowledgment {
  acknowledged: boolean;
  acknowledged_at: string | null;
}

/**
 * The server's record that this user confirmed editing against a baseline
 * (ADR-1749). `serverAck` is `true` / `false` once a read settles and
 * `undefined` while it cannot say (loading, failed, or an unexpected body),
 * which the gate treats as "ask".
 */
export function useBaselineAcknowledgment(
  projectId: string | undefined,
  baselineId: string | undefined,
  userId: string | undefined,
) {
  const queryClient = useQueryClient();
  const queryKey = ['baseline-acknowledgment', projectId, baselineId, userId];
  const { data } = useQuery<ApiBaselineAcknowledgment, Error>({
    queryKey,
    queryFn: async () => {
      const res = await apiClient.get<ApiBaselineAcknowledgment>(
        `/projects/${projectId}/baselines/${baselineId}/acknowledgment/`,
      );
      return res.data;
    },
    enabled: !!projectId && !!baselineId && !!userId,
  });

  // Offline, TanStack pauses the mutation and sends it on reconnect. A failure is
  // silent: the confirm already took effect on this device, and the next toggle
  // into Author here sends the record again.
  const { mutate } = useMutation<ApiBaselineAcknowledgment, Error, void>({
    mutationFn: async () => {
      const res = await apiClient.post<ApiBaselineAcknowledgment>(
        `/projects/${projectId}/baselines/${baselineId}/acknowledgment/`,
      );
      return res.data;
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: ['project-changelog', projectId] });
    },
  });

  return {
    serverAck: typeof data?.acknowledged === 'boolean' ? data.acknowledged : undefined,
    record: useCallback(() => mutate(), [mutate]),
  };
}
