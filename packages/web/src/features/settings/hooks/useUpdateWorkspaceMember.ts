import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';

interface UpdateMemberPayload {
  userId: string;
  role?: number;
  status?: string;
  /** Availability baseline fields (#542); a key's presence, not truthiness, drives the PATCH. */
  availabilityPercent?: number;
  availabilityEffectiveFrom?: string | null;
  availabilityEffectiveTo?: string | null;
  availabilityNotes?: string;
}

/** Every cached read whose denominator is a person's capacity, which the baseline can cap. */
const CAPACITY_QUERY_ROOTS = [
  'resource-allocation',
  'utilization',
  'resources-heatmap',
  'resources-summary',
  'project-resource-pool',
  'program-resource-contention',
  'people-load',
  // Over-allocation flags and counts measured against the same capacity.
  'project-attention',
  'project-overview',
  'tasks',
] as const;

export function useUpdateWorkspaceMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, role, status, ...availability }: UpdateMemberPayload) => {
      const body: Record<string, unknown> = {};
      if (role !== undefined) body.role = role;
      if (status !== undefined) body.status = status;
      if (availability.availabilityPercent !== undefined)
        body.availability_percent = availability.availabilityPercent;
      if (availability.availabilityEffectiveFrom !== undefined)
        body.availability_effective_from = availability.availabilityEffectiveFrom;
      if (availability.availabilityEffectiveTo !== undefined)
        body.availability_effective_to = availability.availabilityEffectiveTo;
      if (availability.availabilityNotes !== undefined)
        body.availability_notes = availability.availabilityNotes;
      const res = await apiClient.patch(`/workspace/members/${userId}/`, body);
      return res.data as unknown;
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['workspace-members'] });
      // Only a status change (deactivate/reactivate) moves the "teammate" fact; a role or
      // availability edit cannot.
      if (variables.status !== undefined) invalidateGettingStarted(queryClient);
      for (const root of CAPACITY_QUERY_ROOTS) {
        void queryClient.invalidateQueries({ queryKey: [root] });
      }
      void queryClient.invalidateQueries({ queryKey: ['me', 'active-sprints'] });
      // Keyed `['sprint', id, 'capacity']`: the id sits between the two fixed parts.
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === 'sprint' && queryKey[2] === 'capacity',
      });
    },
  });
}

export function useRemoveWorkspaceMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      await apiClient.delete(`/workspace/members/${userId}/`);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['workspace-members'] });
      invalidateGettingStarted(queryClient);
    },
  });
}

/**
 * Email a member with no local password a single-use set-password link (#2927,
 * #5066). Refetches the member list on success and on a 409 `member_has_password`,
 * since the list's `has_password` is what decided the action was offered.
 */
export function useSendSetPasswordLink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      await apiClient.post(`/workspace/members/${userId}/send-set-password-link/`);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['workspace-members'] });
    },
  });
}

/**
 * Copy for every refusal the endpoint returns. 409/503 carry a machine `code`; the
 * 403s carry only a `detail` (their reasons differ: role ceiling, operator account,
 * own row, API-token session), which is already user-safe copy, so it is shown.
 */
export function setPasswordLinkErrorMessage(err: unknown): string {
  const response = (
    err as { response?: { status?: number; data?: { code?: unknown; detail?: unknown } } }
  )?.response;
  const status = response?.status;
  const code = response?.data?.code;
  const detail = response?.data?.detail;
  if (status === 429) return 'Too many links sent. Wait a while and try again.';
  if (status === 409) {
    switch (code) {
      case 'member_has_password':
        return 'This member already has a password. They can reset it from the sign-in page.';
      case 'member_inactive':
        return 'This member is deactivated, so no link was sent.';
      case 'member_has_no_email':
        return 'This member has no email address on record, so a link cannot be sent.';
      case 'set_password_link_unavailable':
        return 'The server is missing its base URL setting, so the email cannot carry a link. Ask the operator to set FRONTEND_BASE_URL.';
    }
  }
  if (status === 503 && code === 'email_delivery_failed')
    return 'The email could not be sent. Check the workspace mail settings.';
  if (status === 403)
    return typeof detail === 'string' && detail
      ? detail
      : 'You do not have permission to send this member a link.';
  if (status === 404) return 'This member no longer exists.';
  return 'Could not send the link. Please try again.';
}
