import { useInfiniteQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { BatchOperationKind } from '@/hooks/useBatchOperations';

/** Why a batch cannot be undone; empty when it can. The server decides, never the client. */
export type BatchUndoBlockedReason =
  | ''
  | 'already_undone'
  | 'not_completed'
  | 'project_archived'
  | 'rows_changed'
  | 'forbidden';

/** One row of `GET /projects/{id}/batch-operations/`. */
export interface ProjectBatchOperation {
  id: string;
  kind: BatchOperationKind;
  /** Template or file name; empty for other kinds, and for a file this reader may not see. */
  label: string;
  created_at: string;
  /** Null when this reader may not see who, or the account is gone. */
  applied_by: { id: number; display_name: string } | null;
  task_count: number;
  /** Tasks an undo would leave as they are. Null once the batch is undone. */
  would_keep_count: number | null;
  changed_fields: string[];
  is_undoable: boolean;
  undo_blocked_reason: BatchUndoBlockedReason;
  undone_at: string | null;
  undo_result: { reversed: number; kept: number } | null;
}

interface ProjectBatchOperationPage {
  results: ProjectBatchOperation[];
  next_cursor: string | null;
}

/**
 * The project's batch writes, newest first, one page at a time.
 *
 * `staleTime: 0` because each row carries a live verdict: a colleague's edit since the
 * last look changes what an undo would do.
 */
export function useProjectBatchOperations(projectId: string | undefined) {
  return useInfiniteQuery({
    queryKey: ['batch-operations', projectId],
    queryFn: async ({ pageParam }) => {
      const res = await apiClient.get<ProjectBatchOperationPage>(
        `/projects/${projectId}/batch-operations/`,
        { params: pageParam ? { cursor: pageParam } : {} },
      );
      return res.data;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: !!projectId,
    staleTime: 0,
  });
}
