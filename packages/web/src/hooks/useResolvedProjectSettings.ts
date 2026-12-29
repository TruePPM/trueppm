import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ResolvedProjectSettings } from '@/api/types';

/**
 * A project's inherited settings with the scope that decided each one (ADR-1762).
 *
 * `sections=none` leaves out the settings that are resources of their own: this read backs
 * one table of inherited values, and composing the rest costs the server a view per section.
 *
 * The key starts with `['project', id]`, so a project save that invalidates the project
 * record invalidates this too. Program and workspace saves also change the answer but do
 * not know this key, so the read is always stale (`staleTime: 0`): every visit refetches
 * instead of showing the old value and the old deciding scope.
 */
export function useResolvedProjectSettings(
  projectId: string | null | undefined,
): UseQueryResult<ResolvedProjectSettings> {
  return useQuery({
    queryKey: ['project', projectId, 'resolved-settings'],
    queryFn: async () => {
      const res = await apiClient.get<ResolvedProjectSettings>(`/projects/${projectId}/settings/`, {
        params: { sections: 'none' },
      });
      return res.data;
    },
    enabled: !!projectId,
    staleTime: 0,
  });
}
