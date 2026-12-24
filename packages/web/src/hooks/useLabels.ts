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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { PaginatedResponse } from '@/api/types';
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
      const res = await apiClient.get<PaginatedResponse<ApiLabel>>(
        `/projects/${projectId}/labels/`,
      );
      return res.data.results.map(mapLabel);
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

interface AttachContext {
  previous?: Task[];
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
): Task[] | undefined {
  return tasks?.map((t) =>
    t.id === taskId
      ? { ...t, labels: [...(t.labels ?? []).filter((l) => l.id !== label.id), label] }
      : t,
  );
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

/** Optimistically add `label` to `taskId`'s pills, then attach server-side. */
export function useAttachLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation<void, Error, { taskId: string; label: TaskLabel }, AttachContext>({
    mutationFn: async ({ taskId, label }) => {
      await apiClient.post(`/projects/${projectId}/tasks/${taskId}/labels/`, {
        label_id: label.id,
      });
    },
    onMutate: async ({ taskId, label }) => {
      await qc.cancelQueries({ queryKey: tasksKey(projectId) });
      const previous = qc.getQueryData<Task[]>(tasksKey(projectId));
      qc.setQueryData<Task[]>(tasksKey(projectId), (old) => addLabelToTasks(old, taskId, label));
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(tasksKey(projectId), ctx.previous);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: tasksKey(projectId) }),
  });
}

/** Optimistically remove `labelId` from `taskId`'s pills, then detach server-side. */
export function useDetachLabel(projectId: string | undefined) {
  const qc = useQueryClient();
  return useMutation<void, Error, { taskId: string; labelId: string }, AttachContext>({
    mutationFn: async ({ taskId, labelId }) => {
      await apiClient.delete(`/projects/${projectId}/tasks/${taskId}/labels/${labelId}/`);
    },
    onMutate: async ({ taskId, labelId }) => {
      await qc.cancelQueries({ queryKey: tasksKey(projectId) });
      const previous = qc.getQueryData<Task[]>(tasksKey(projectId));
      qc.setQueryData<Task[]>(tasksKey(projectId), (old) =>
        removeLabelFromTasks(old, taskId, labelId),
      );
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(tasksKey(projectId), ctx.previous);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: tasksKey(projectId) }),
  });
}
