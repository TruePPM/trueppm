/**
 * TanStack Query hooks for project-scoped task labels (ADR-0400, #1089).
 *
 * - {@link useLabels} reads the project's label catalog (`['labels', projectId]`).
 * - Catalog CRUD (create/update/delete) invalidates the catalog and, for
 *   update/delete, the board tasks cache so pills re-render with the new
 *   name/color or disappear.
 * - {@link useCopyLabels} copies another project's catalog into this one (#3802).
 * - {@link useAttachLabel} / {@link useDetachLabel} write through the idempotent
 *   attach/detach endpoints and optimistically patch the `['tasks', projectId]`
 *   cache (already domain-shaped `Task[]`), rolling back on error and
 *   reconciling with the server (and the WS `task_updated` refetch) on settle.
 */
import {
  beginOptimisticWrite,
  refetchAfterRefusal,
  type OptimisticWrite,
} from '@/lib/optimisticWrites';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import type { Task, TaskLabel } from '@/types';

/** A label catalog entry (domain shape). */
export interface Label {
  id: string;
  name: string;
  color: string;
  position: number;
  serverVersion: number;
  /** Non-deleted tasks carrying this label (list/retrieve only; 0 elsewhere). */
  taskCount: number;
}

interface ApiLabel {
  id: string;
  name: string;
  color: string;
  position: number;
  server_version: number;
  created_at?: string;
  task_count?: number;
}

function mapLabel(l: ApiLabel): Label {
  return {
    id: l.id,
    name: l.name,
    color: l.color,
    position: l.position,
    serverVersion: l.server_version,
    taskCount: l.task_count ?? 0,
  };
}

const labelsKey = (projectId?: string) => ['labels', projectId] as const;
const tasksKey = (projectId?: string) => ['tasks', projectId] as const;

/** Read the project's label catalog (ordered by palette position). */
export function useLabels(projectId?: string) {
  return useQuery({
    queryKey: labelsKey(projectId),
    queryFn: async () => {
      const rows = await fetchAllPages<ApiLabel>(`/projects/${projectId}/labels/`);
      return rows.map(mapLabel);
    },
    enabled: !!projectId,
  });
}

export interface LabelInput {
  name: string;
  color: string;
  position?: number;
}

export function useCreateLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: LabelInput) => {
      const res = await apiClient.post<ApiLabel>(`/projects/${projectId}/labels/`, input);
      return mapLabel(res.data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: labelsKey(projectId) }),
  });
}

export function useUpdateLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ labelId, ...input }: LabelInput & { labelId: string }) => {
      const res = await apiClient.patch<ApiLabel>(
        `/projects/${projectId}/labels/${labelId}/`,
        input,
      );
      return mapLabel(res.data);
    },
    onSuccess: () => {
      // Renaming/recoloring a shared label changes every card that carries it.
      void qc.invalidateQueries({ queryKey: labelsKey(projectId) });
      void qc.invalidateQueries({ queryKey: tasksKey(projectId) });
    },
  });
}

export function useDeleteLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (labelId: string) => {
      await apiClient.delete(`/projects/${projectId}/labels/${labelId}/`);
    },
    onSuccess: () => {
      // The label vanishes from every card it was on — refetch the board too.
      void qc.invalidateQueries({ queryKey: labelsKey(projectId) });
      void qc.invalidateQueries({ queryKey: tasksKey(projectId) });
    },
  });
}

export interface LabelCopyResult {
  created: Label[];
  /** Source names this catalog already had. */
  skippedExisting: string[];
  /** Source names left out because the catalog reached the soft cap. */
  skippedOverLimit: string[];
}

/** Copy the label catalog of another project the caller belongs to (#3802). */
export function useCopyLabels(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (sourceProjectId: string): Promise<LabelCopyResult> => {
      const res = await apiClient.post<{
        created: ApiLabel[];
        skipped_existing: string[];
        skipped_over_limit: string[];
      }>(`/projects/${projectId}/labels/copy/`, { source_project_id: sourceProjectId });
      return {
        created: res.data.created.map(mapLabel),
        skippedExisting: res.data.skipped_existing,
        skippedOverLimit: res.data.skipped_over_limit,
      };
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: labelsKey(projectId) }),
  });
}

interface LabelContext {
  write: OptimisticWrite;
}

/** The server's pill order: palette position, then name. */
function sortsAfter(a: TaskLabel, b: TaskLabel): boolean {
  return ((a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name)) > 0;
}

/**
 * Optimistic cache edit: add `label` to `taskId`'s pills (de-duped by id), leaving
 * every other task untouched. Extracted from the mutation `onMutate` so the
 * `setQueryData` updater stays a flat one-liner (avoids >4-deep callback nesting).
 */
function addLabelToTasks(
  tasks: Task[] | undefined,
  taskId: string,
  label: TaskLabel,
  ordered: boolean,
): Task[] | undefined {
  return tasks?.map((t) => {
    if (t.id !== taskId) return t;
    const labels = (t.labels ?? []).filter((l) => l.id !== label.id);
    const next = ordered ? labels.findIndex((l) => sortsAfter(l, label)) : -1;
    labels.splice(next < 0 ? labels.length : next, 0, label);
    return { ...t, labels };
  });
}

/**
 * Optimistic cache edit: remove the label `labelId` from `taskId`'s pills, leaving
 * every other task untouched. Companion to {@link addLabelToTasks}.
 */
function removeLabelFromTasks(
  tasks: Task[] | undefined,
  taskId: string,
  labelId: string,
): Task[] | undefined {
  return tasks?.map((t) =>
    t.id === taskId ? { ...t, labels: (t.labels ?? []).filter((l) => l.id !== labelId) } : t,
  );
}

/**
 * Attach (`label`) or detach (`null`) one pill. Tracked per label, not as the whole
 * `labels` array, so a refused attach leaves another label's newer change alone.
 */
function beginLabelWrite(
  qc: QueryClient,
  projectId: string | undefined,
  taskId: string,
  labelId: string,
  label: TaskLabel | null,
): OptimisticWrite {
  const key = tasksKey(projectId);
  const field = `label:${labelId}`;
  // The detached pill, so a refused detach can put it back. Its place comes from the
  // server's order, not an index: a second detach in flight has already shifted those.
  let known = label;
  return beginOptimisticWrite<Record<string, unknown>>(
    qc,
    {
      queryKey: key,
      rowId: taskId,
      read: () => {
        const task = qc.getQueryData<Task[]>(key)?.find((t) => t.id === taskId);
        if (!task) return undefined;
        const index = (task.labels ?? []).findIndex((l) => l.id === labelId);
        if (index >= 0 && !label) known = task.labels?.[index] ?? null;
        return { [field]: index >= 0 };
      },
      write: (patch) =>
        qc.setQueryData<Task[]>(key, (old) =>
          patch[field] && known
            ? addLabelToTasks(old, taskId, known, label === null)
            : removeLabelFromTasks(old, taskId, labelId),
        ),
    },
    { [field]: label !== null },
  );
}

/** Optimistically add `label` to `taskId`'s pills, then attach server-side. */
export function useAttachLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation<void, Error, { taskId: string; label: TaskLabel }, LabelContext>({
    mutationFn: async ({ taskId, label }) => {
      await apiClient.post(`/projects/${projectId}/tasks/${taskId}/labels/`, {
        label_id: label.id,
      });
    },
    onMutate: async ({ taskId, label }) => {
      await qc.cancelQueries({ queryKey: tasksKey(projectId) });
      return { write: beginLabelWrite(qc, projectId, taskId, label.id, label) };
    },
    onSuccess: (_data, _vars, ctx) => {
      ctx?.write.commit();
      return qc.invalidateQueries({ queryKey: tasksKey(projectId) });
    },
    onError: (_err, _vars, ctx) => {
      // Asked before the rollback, so that the two share one refetch; the rollback alone
      // asks for none when the entry was not loaded.
      refetchAfterRefusal(qc, tasksKey(projectId));
      ctx?.write.rollback();
    },
  });
}

/** Optimistically remove `labelId` from `taskId`'s pills, then detach server-side. */
export function useDetachLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation<void, Error, { taskId: string; labelId: string }, LabelContext>({
    mutationFn: async ({ taskId, labelId }) => {
      await apiClient.delete(`/projects/${projectId}/tasks/${taskId}/labels/${labelId}/`);
    },
    onMutate: async ({ taskId, labelId }) => {
      await qc.cancelQueries({ queryKey: tasksKey(projectId) });
      return { write: beginLabelWrite(qc, projectId, taskId, labelId, null) };
    },
    onSuccess: (_data, _vars, ctx) => {
      ctx?.write.commit();
      return qc.invalidateQueries({ queryKey: tasksKey(projectId) });
    },
    onError: (_err, _vars, ctx) => {
      // Asked before the rollback, so that the two share one refetch; the rollback alone
      // asks for none when the entry was not loaded.
      refetchAfterRefusal(qc, tasksKey(projectId));
      ctx?.write.rollback();
    },
  });
}
