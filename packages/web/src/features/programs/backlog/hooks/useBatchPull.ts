/**
 * "Pull N to project" mutation (#1993). Deliberately not optimistic, unlike the
 * single pull: the server is all-or-nothing and may refuse the whole batch, so
 * the rows move only once it has answered. The list is refetched either way,
 * which also clears rows someone else pulled or archived underneath a refusal.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import type { BacklogItem, MemberProject } from '../types';
import { backlogKeys } from './useBacklogItems';

/** Mirrors the server's `BACKLOG_BATCH_PULL_MAX`. */
export const BATCH_PULL_MAX = 100;

export interface BatchPullArgs {
  items: BacklogItem[];
  project: MemberProject;
}

/** The server's refusal if it sent one; otherwise the outcome is unknown. */
export function batchPullErrorMessage(error: unknown): string {
  const detail = (error as { response?: { data?: { detail?: unknown } } } | null)?.response?.data
    ?.detail;
  if (typeof detail === 'string' && detail) return detail;
  return "Couldn't confirm the pull. Check the list before trying again.";
}

export function useBatchPull(
  programId: string | undefined,
  onPulled: (count: number, project: MemberProject) => void,
) {
  const queryClient = useQueryClient();
  return useMutation<unknown, unknown, BatchPullArgs>({
    mutationFn: ({ items, project }) =>
      apiClient.post(`/programs/${programId}/backlog-items/pull-batch/`, {
        project_id: project.id,
        item_ids: items.map((item) => item.id),
      }),
    // Hook-level (not per-`mutate`) so it still runs if the pane has unmounted.
    onSuccess: (_data, { items, project }) => onPulled(items.length, project),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: backlogKeys.items(programId) });
      // A pull creates a task in the target project.
      invalidateGettingStarted(queryClient);
    },
  });
}
