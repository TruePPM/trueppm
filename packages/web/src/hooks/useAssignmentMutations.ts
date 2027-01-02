import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { refetchAfterRefusal } from '@/lib/optimisticWrites';
import { toast } from '@/components/Toast/toast';
import type { TaskAssignment } from '@/types';
import type { AssignmentCheck, ResourceKind } from '@/api/types';
import type { CapacitySource } from '@/features/resource/resourceUtils';
import {
  allocationRefusalVerdict,
  assignmentCheckKey,
  type AssignmentProposal,
} from './useAllocation';

interface ApiTaskResource {
  id: string;
  resource: string;
  resource_name: string;
  resource_kind?: ResourceKind;
  /** DRF serializes the decimal column as a string ("1.00"). */
  units: string;
}

/**
 * A warning returned by the POST /task-resources/ 201 response (ADR-0028, issue #150).
 *
 * `assignment_not_unit_tracked` (#3047) accompanies `resource_overallocated` when the
 * total folds in a bare-`Task.assignee` task with no `TaskResource` row — the response
 * carries it so a caller knows the total includes a full-unit estimate rather than a
 * real `TaskResource.units` figure. No UI currently reads this code specifically; it
 * falls through unrendered like any other unrecognized warning, same as before #3047.
 */
export interface AssignmentWarning {
  code: 'resource_overallocated' | 'skill_mismatch' | 'assignment_not_unit_tracked';
  resource_id: string;
  resource_name: string;
  detail: string;
  /** `resource_overallocated` only: the load, its day, and the capacity it exceeds. */
  peak_units?: string;
  peak_date?: string | null;
  max_units?: string;
  max_units_source?: CapacitySource;
  /** Comma-separated task ids, present only on `assignment_not_unit_tracked`. */
  task_ids?: string;
}

/** Shape returned by the POST /task-resources/ endpoint including optional warnings. */
interface ApiTaskResourceWithWarnings extends ApiTaskResource {
  warnings: AssignmentWarning[];
}

function mapAssignment(a: ApiTaskResource): TaskAssignment {
  return {
    id: a.id,
    resourceId: a.resource,
    resourceName: a.resource_name,
    resourceKind: a.resource_kind,
    units: Number(a.units),
  };
}

/** Result returned by the useAddAssignment mutationFn — includes the new assignment and any warnings. */
export interface AddAssignmentResult {
  assignment: TaskAssignment;
  warnings: AssignmentWarning[];
}

/**
 * The ceiling fields of an assignment write. Always sent: leaving `accept_overage` out
 * makes the server save over the ceiling with only a warning.
 */
export function ceilingFields(overageReason: string | undefined) {
  return overageReason
    ? { accept_overage: true, reason: overageReason }
    : { accept_overage: false };
}

/**
 * Show a refused save as a check that broke. The server judges again on save, so it can
 * refuse after a clean check; writing its verdict under the check's own key means whoever
 * shows that check shows the conflict, with no second code path.
 *
 * @returns Whether the failure was a ceiling refusal.
 */
export function useCeilingRefusal() {
  const queryClient = useQueryClient();
  return (error: unknown, proposal: AssignmentProposal): boolean => {
    const verdict = allocationRefusalVerdict(error);
    if (!verdict) return false;
    queryClient.setQueryData<AssignmentCheck>(assignmentCheckKey(proposal), {
      judged: true,
      not_judged_reason: null,
      proposed_pct: Math.round(proposal.units * 100),
      verdict,
    });
    return true;
  };
}

// ---------------------------------------------------------------------------
// useAddAssignment — POST /api/v1/task-resources/
// ---------------------------------------------------------------------------

export interface AddAssignmentPayload {
  taskId: string;
  resourceId: string;
  units: number;
  /** Why this may go over the person's ceiling. Without it, such a save is refused. */
  overageReason?: string;
}

/** POST /api/v1/task-resources/ — assign a resource to a task at a given allocation percentage. */
export function useAddAssignment(projectId: string) {
  const queryClient = useQueryClient();
  const showRefusal = useCeilingRefusal();

  return useMutation<AddAssignmentResult, Error, AddAssignmentPayload>({
    mutationFn: async ({ taskId, resourceId, units, overageReason }: AddAssignmentPayload) => {
      const res = await apiClient.post<ApiTaskResourceWithWarnings>('/task-resources/', {
        task: taskId,
        resource: resourceId,
        units,
        ...ceilingFields(overageReason),
      });
      return {
        assignment: mapAssignment(res.data),
        warnings: res.data.warnings ?? [],
      };
    },
    onSuccess: (_data, { taskId }) => {
      void queryClient.invalidateQueries({ queryKey: ['task-assignments', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
    },
    // The combobox closes in the caller's onSettled regardless of outcome, so a
    // failed add would otherwise vanish with no signal. Fire an explicit error
    // toast so the user knows the resource was not assigned (issue 1631).
    onError: (error, { taskId, resourceId, units }) => {
      if (showRefusal(error, { project: projectId, task: taskId, resource: resourceId, units })) {
        return;
      }
      toast.error("Couldn't add the resource — try again.");
    },
  });
}

// ---------------------------------------------------------------------------
// useUpdateAssignment — PATCH /api/v1/task-resources/{id}/
// ---------------------------------------------------------------------------

export interface UpdateAssignmentPayload {
  id: string;
  resourceId: string;
  units: number;
  /** Set to hand the assignment to `resourceId`, who is called this (#5513). */
  replacementName?: string;
  /** The new resource's kind. The old row's kind is never carried over to them. */
  replacementKind?: TaskAssignment['resourceKind'];
  /** Why this may go over the person's ceiling. Without it, such a save is refused. */
  overageReason?: string;
}

/**
 * PATCH /api/v1/task-resources/{id}/ — update a resource allocation percentage.
 * Applies an optimistic update and rolls back on error.
 */
export function useUpdateAssignment(taskId: string, projectId: string) {
  const queryClient = useQueryClient();
  const showRefusal = useCeilingRefusal();

  return useMutation({
    mutationFn: async ({
      id,
      resourceId,
      units,
      replacementName,
      overageReason,
    }: UpdateAssignmentPayload) => {
      const res = await apiClient.patch<ApiTaskResource>(`/task-resources/${id}/`, {
        units,
        // Only a replacement re-points the row. One write, so the task is never left with
        // both people or with neither, and the server records it as one unassign + assign.
        ...(replacementName !== undefined && { resource: resourceId }),
        ...ceilingFields(overageReason),
      });
      return mapAssignment(res.data);
    },
    onMutate: async ({ id, resourceId, units, replacementName, replacementKind }) => {
      await queryClient.cancelQueries({ queryKey: ['task-assignments', taskId] });
      const snapshot = queryClient.getQueryData<TaskAssignment[]>(['task-assignments', taskId]);
      const person =
        replacementName === undefined
          ? {}
          : { resourceId, resourceName: replacementName, resourceKind: replacementKind };
      queryClient.setQueryData<TaskAssignment[]>(['task-assignments', taskId], (prev) =>
        prev?.map((a) => (a.id === id ? { ...a, ...person, units } : a)),
      );
      return { snapshot };
    },
    onError: (error, { resourceId, units, replacementName }, context) => {
      if (context?.snapshot !== undefined) {
        queryClient.setQueryData(['task-assignments', taskId], context.snapshot);
      }
      if (showRefusal(error, { project: projectId, task: taskId, resource: resourceId, units })) {
        return;
      }
      toast.error(
        replacementName === undefined
          ? "Couldn't update the allocation — try again."
          : "Couldn't replace the resource — try again.",
      );
    },
    onSettled: (_data, error) => {
      void queryClient.invalidateQueries({ queryKey: ['task-assignments', taskId] });
      if (error) refetchAfterRefusal(queryClient, ['tasks', projectId]);
      else void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
    },
  });
}

// ---------------------------------------------------------------------------
// useRemoveAssignment — DELETE /api/v1/task-resources/{id}/
// ---------------------------------------------------------------------------

/**
 * DELETE /api/v1/task-resources/{id}/ — remove a resource from a task.
 * Applies an optimistic removal and rolls back on error.
 */
export function useRemoveAssignment(taskId: string, projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (assignmentId: string) => {
      await apiClient.delete(`/task-resources/${assignmentId}/`);
    },
    onMutate: async (assignmentId) => {
      await queryClient.cancelQueries({ queryKey: ['task-assignments', taskId] });
      const snapshot = queryClient.getQueryData<TaskAssignment[]>(['task-assignments', taskId]);
      queryClient.setQueryData<TaskAssignment[]>(['task-assignments', taskId], (prev) =>
        prev?.filter((a) => a.id !== assignmentId),
      );
      return { snapshot };
    },
    onError: (_err, _vars, context) => {
      if (context?.snapshot !== undefined) {
        queryClient.setQueryData(['task-assignments', taskId], context.snapshot);
      }
      toast.error("Couldn't remove the resource — try again.");
    },
    onSettled: (_data, error) => {
      void queryClient.invalidateQueries({ queryKey: ['task-assignments', taskId] });
      if (error) refetchAfterRefusal(queryClient, ['tasks', projectId]);
      else void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
    },
  });
}
