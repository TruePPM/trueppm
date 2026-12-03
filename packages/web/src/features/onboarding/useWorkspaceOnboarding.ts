import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { OnboardingStage, OnboardingState, WorkspaceOnboarding } from '@/api/types';

export const ONBOARDING_QUERY_KEY = ['workspace-onboarding'] as const;

/** `GET /workspace/onboarding/` — workspace ADMIN+ only; a 403 means "not yours to see". */
export function useWorkspaceOnboarding() {
  return useQuery({
    queryKey: ONBOARDING_QUERY_KEY,
    queryFn: async () => (await apiClient.get<WorkspaceOnboarding>('/workspace/onboarding/')).data,
    retry: false,
  });
}

export interface OnboardingPatch {
  stage?: OnboardingStage;
  state?: OnboardingState;
}

/**
 * `PATCH /workspace/onboarding/`. The server owns the transition table, so the
 * response is written straight into the cache. A state change also refetches
 * `/auth/me/`, because `onboarding_required` is derived there and a stale `true`
 * would bounce the admin back into setup from `/`.
 */
export function useUpdateOnboarding() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (patch: OnboardingPatch) =>
      (await apiClient.patch<WorkspaceOnboarding>('/workspace/onboarding/', patch)).data,
    onSuccess: async (data, patch) => {
      queryClient.setQueryData(ONBOARDING_QUERY_KEY, data);
      if (patch.state !== undefined) {
        await queryClient.invalidateQueries({ queryKey: ['current-user'] });
      }
    },
  });
}
