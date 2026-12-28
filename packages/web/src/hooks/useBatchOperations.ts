import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';

/**
 * ⌘Z undo for the schedule outline's batch write operations (ADR-0810, #2756).
 *
 * Server-recorded operation ledgers, mirroring `useUndoTemplateApplication`
 * (`useProjectTemplates.ts`) exactly: POST an empty body to the operation's own
 * `/undo/` action, get back how many rows reverted vs. how many were kept because
 * they changed since. Undoing an already-undone operation is a 400, and so is an undo
 * that would reverse nothing; the second leaves the undo available.
 */

export interface UndoSummary {
  /** Rows the paste/import undo deleted, or the cascade undo reverted. */
  deleted?: number;
  reverted?: number;
  /** Rows skipped because they changed since the original write, or sit above one that stays. */
  kept: number;
  /** Bulk edit only: rows a rule no longer lets go back to their earlier values. */
  refused?: number;
}

/** Which ledger a batch sits in, and so which endpoint reverses it. */
export type BatchOperationKind =
  | 'paste'
  | 'bulk_edit'
  | 'classification'
  | 'template'
  | 'csv_import';

/** The undo route for each kind of batch in a project's batch list. */
const UNDO_PATH: Record<BatchOperationKind, (id: string, projectId: string) => string> = {
  paste: (id) => `/paste-many-operations/${id}/undo/`,
  bulk_edit: (id) => `/bulk-edit-operations/${id}/undo/`,
  classification: (id) => `/cascade-classification-operations/${id}/undo/`,
  template: (id) => `/template-applications/${id}/undo/`,
  csv_import: (id, projectId) => `/projects/${projectId}/import/csv/${id}/undo/`,
};

/** Everything a batch undo can move: rows, sprint membership and owners. */
function invalidateAfterBatchUndo(queryClient: QueryClient, projectId: string | null) {
  for (const key of ['tasks', 'sprints', 'project-resource-pool', 'batch-operations']) {
    void queryClient.invalidateQueries({ queryKey: [key, projectId ?? undefined] });
  }
  invalidateGettingStarted(queryClient);
}

/**
 * Undo any batch from the project's batch list (#3392).
 *
 * Refetches on failure too: a refusal usually means the list is out of date (someone
 * else undid the batch first), and the fresh row says so.
 */
export function useUndoBatchOperation(projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ kind, id }: { kind: BatchOperationKind; id: string }) => {
      const res = await apiClient.post<{ undo: UndoSummary }>(
        UNDO_PATH[kind](id, projectId ?? ''),
        {},
      );
      return res.data;
    },
    onSuccess: () => invalidateAfterBatchUndo(queryClient, projectId),
    onError: () =>
      void queryClient.invalidateQueries({
        queryKey: ['batch-operations', projectId ?? undefined],
      }),
  });
}

/** POST /api/v1/bulk-edit-operations/{id}/undo/ (#2792) */
export function useUndoBulkEditOperation(projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (operationId: string) => {
      const res = await apiClient.post<{ undo: UndoSummary }>(
        UNDO_PATH.bulk_edit(operationId, projectId ?? ''),
        {},
      );
      return res.data;
    },
    onSuccess: () => invalidateAfterBatchUndo(queryClient, projectId),
  });
}

/** POST /api/v1/paste-many-operations/{id}/undo/ */
export function useUndoPasteManyOperation(projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (operationId: string) => {
      const res = await apiClient.post<{ undo: UndoSummary }>(
        `/paste-many-operations/${operationId}/undo/`,
        {},
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      invalidateGettingStarted(queryClient);
    },
  });
}

/** POST /api/v1/cascade-classification-operations/{id}/undo/ */
export function useUndoCascadeClassificationOperation(projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (operationId: string) => {
      const res = await apiClient.post<{ undo: UndoSummary }>(
        `/cascade-classification-operations/${operationId}/undo/`,
        {},
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
    },
  });
}

/**
 * POST /api/v1/projects/{projectId}/import/csv/{id}/undo/
 *
 * Project-nested, unlike the two router-registered siblings above — the backend
 * endpoint follows `apps/csvimport`'s own path()-based convention rather than a
 * flat `import-fix-operations` collection (ADR-0810's amendment explains why).
 */
export function useUndoImportFixOperation(projectId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (importRequestId: string) => {
      const res = await apiClient.post<{ status: string; undo: UndoSummary }>(
        `/projects/${projectId}/import/csv/${importRequestId}/undo/`,
        {},
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      invalidateGettingStarted(queryClient);
    },
  });
}

/**
 * A human-readable summary line for a finished undo, shared across every ledger.
 *
 * A delete-style undo also keeps untouched rows that sit above one it keeps
 * (deleting a parent deletes its subtree), so its `kept` must not be described as
 * only rows the user changed. A classification revert has no such rule.
 */
export function describeUndo(undo: UndoSummary): string {
  const isRevert = undo.reverted !== undefined;
  const count = undo.reverted ?? undo.deleted ?? 0;
  const verb = isRevert ? 'reverted' : 'removed';
  const rowWord = `row${count === 1 ? '' : 's'}`;
  if (undo.refused) {
    // The two causes stay apart: "changed since" is someone's newer work, "not allowed"
    // is a rule, and only the second is something the reader may want to look into.
    const kept = undo.kept > 0 ? ` Kept ${undo.kept} changed since.` : '';
    const refusedWord = `row${undo.refused === 1 ? '' : 's'}`;
    return `Undone — ${verb} ${count} ${rowWord}.${kept} ${undo.refused} ${refusedWord} can't go back to earlier values: a sprint closed, or a rule now refuses them.`;
  }
  if (undo.kept > 0 && !isRevert) {
    const keptWord = `row${undo.kept === 1 ? '' : 's'}`;
    return `Undone — ${verb} ${count} ${rowWord}, kept ${undo.kept} ${keptWord} (changed since, or above a row that stays).`;
  }
  if (undo.kept > 0) {
    return `Undone — ${verb} ${count} ${rowWord}, kept ${undo.kept} changed since.`;
  }
  return `Undone — ${verb} ${count} ${rowWord}.`;
}
