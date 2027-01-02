import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { BoardPrefs, ProjectViewSet, SeedDiff } from '@/api/types';

/** Cache key for one project's resolved view set (per user, so per session). */
export const projectViewsKey = (projectId: string | undefined) => ['project-views', projectId];

/** A payload that is not a view set (a proxy page, an old server) must fail open, not crash. */
export function isProjectViewSet(data: unknown): data is ProjectViewSet {
  return (
    typeof data === 'object' && data !== null && Array.isArray((data as { views?: unknown }).views)
  );
}

/**
 * `GET /projects/{id}/views/` — the caller's resolved view set (ADR-1478).
 *
 * The first read for a project applies the lens seed server-side, so the tabs wait for
 * this rather than paint the full set and prune it. `retry: false` because an error
 * fails open at once (the caller falls back to the unseeded composition) and the next
 * mount retries; retrying here would only hold the skeleton up longer.
 */
export function useProjectViews(projectId: string | undefined) {
  return useQuery({
    queryKey: projectViewsKey(projectId),
    enabled: !!projectId,
    retry: false,
    staleTime: 60_000,
    queryFn: async (): Promise<ProjectViewSet> => {
      const res = await apiClient.get<unknown>(`/projects/${projectId}/views/`);
      if (!isProjectViewSet(res.data)) throw new Error('Malformed view set');
      return res.data;
    },
  });
}

/** Body of `PATCH /projects/{id}/views/`; every field is optional. */
export interface ProjectViewsPatch {
  key?: string;
  hidden?: boolean;
  seed_line_dismissed?: boolean;
  lens_offer_dismissed?: string;
  clear_seed?: boolean;
  use_project_default?: boolean;
  last_layouts?: Record<string, string>;
  board_prefs?: BoardPrefs;
  sprint_card_seen?: string;
}

/**
 * `PATCH /projects/{id}/views/` — the response is the new resolved set, written straight
 * into the cache. A per-view choice (`key`) also changes the deprecated `hidden_views`
 * union `/auth/me/` reports, so `['current-user']` is invalidated for it; layout and
 * dismissal patches leave that union alone and skip the refetch.
 */
export function useUpdateProjectViews(projectId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    // One at a time, in order: two quick changes must not land on the server reversed.
    scope: { id: `project-views-${projectId}` },
    mutationFn: async (body: ProjectViewsPatch) => {
      const url = `/projects/${projectId}/views/`;
      // The Board saves these in the background and works without them, so the read-only
      // demo's refusal must not raise a notice for a control that visibly did its job.
      const quiet = body.board_prefs !== undefined || body.sprint_card_seen !== undefined;
      const res = quiet
        ? await apiClient.patch<ProjectViewSet>(url, body, { demoRefusalHandled: true })
        : await apiClient.patch<ProjectViewSet>(url, body);
      return res.data;
    },
    onSuccess: (data, body) => {
      queryClient.setQueryData(projectViewsKey(projectId), data);
      if (body.key !== undefined || body.clear_seed || body.use_project_default)
        void queryClient.invalidateQueries({ queryKey: ['current-user'] });
    },
  });
}

/**
 * `POST …/views/apply-seed/`. `dry_run: true` returns the diff for the confirm and writes
 * nothing; `dry_run: false` rewrites only seed entries, then the view set is refetched.
 */
export function useApplyLensSeed(projectId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { lens: string; dry_run: boolean }) => {
      const res = await apiClient.post<SeedDiff>(`/projects/${projectId}/views/apply-seed/`, body);
      return res.data;
    },
    onSuccess: (diff) => {
      if (diff.applied)
        void queryClient.invalidateQueries({ queryKey: projectViewsKey(projectId) });
    },
  });
}

/**
 * `POST …/views/reset/` — restore the current lens's suggestions. Only seed entries are
 * rewritten; the person's own choices survive. The response is a diff, so the view set
 * is refetched rather than patched.
 */
export function useResetProjectViews(projectId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await apiClient.post<SeedDiff>(`/projects/${projectId}/views/reset/`);
      return res.data;
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: projectViewsKey(projectId) }),
  });
}

/**
 * `PUT`/`DELETE …/views/default/` (Admin+): set the project's default view set, or clear it
 * with `null`. The response is the caller's own resolved set.
 */
export function useSetProjectDefaultViews(projectId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    scope: { id: `project-views-${projectId}` },
    mutationFn: async (hiddenViews: string[] | null) => {
      const url = `/projects/${projectId}/views/default/`;
      const res =
        hiddenViews === null
          ? await apiClient.delete<ProjectViewSet>(url)
          : await apiClient.put<ProjectViewSet>(url, { hidden_views: hiddenViews });
      return res.data;
    },
    onSuccess: (data) => queryClient.setQueryData(projectViewsKey(projectId), data),
  });
}

/** The server's refusal copy (`{code, detail}`), or null for any other failure. */
export function viewsErrorDetail(error: unknown): string | null {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  if (typeof data === 'object' && data !== null && 'detail' in data) {
    const detail = (data as { detail: unknown }).detail;
    if (typeof detail === 'string') return detail;
  }
  return null;
}
