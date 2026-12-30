import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { useCurrentUser } from '@/hooks/useCurrentUser';

/** `view_badges` on `GET /projects/{id}/status-summary/?view_badges=true` (#1465). */
export interface ProjectViewBadgeFacts {
  sprint: { day: number; total: number; trend_points: number | null } | null;
  wip_over: boolean;
  critical_overdue_count: number;
}

export interface ViewBadgeText {
  /** Visible text, so the state never rides on color alone. */
  short: string;
  /** What the link's accessible name adds. */
  label: string;
}

export type ViewBadges = Partial<Record<string, ViewBadgeText>>;

/** Writes already handled: several shell surfaces mount the hook, and one refetch is enough. */
const handledWrites = new WeakSet<object>();

/** Turn the server's facts into per-view badge copy, keyed by route segment. */
export function viewBadgesFrom(facts: ProjectViewBadgeFacts | undefined): ViewBadges {
  const badges: ViewBadges = {};
  if (!facts) return badges;
  if (facts.sprint) {
    const { day, total, trend_points: trend } = facts.sprint;
    // A null trend is withheld or not yet measurable; say nothing either way.
    const arrow = trend === null ? '' : trend > 0 ? ' ↗' : trend < 0 ? ' ↘' : ' →';
    const pace =
      trend === null
        ? ''
        : trend === 0
          ? ', on the ideal line'
          : `, ${Math.abs(trend)} ${Math.abs(trend) === 1 ? 'point' : 'points'} ${trend > 0 ? 'ahead' : 'behind'}`;
    badges.sprints = { short: `${day}/${total}${arrow}`, label: `day ${day} of ${total}${pace}` };
  }
  if (facts.wip_over) badges.board = { short: 'WIP', label: 'over WIP limit' };
  const late = facts.critical_overdue_count;
  if (late > 0) {
    badges.schedule = {
      short: 'Slip',
      label: `${late} critical ${late === 1 ? 'task' : 'tasks'} overdue`,
    };
  }
  return badges;
}

/**
 * The open project's tab badges. Fetches nothing unless the user opted in.
 *
 * Kept fresh two ways: `useProjectWebSocket` invalidates this key on task, sprint,
 * and board-config events, and any successful local write invalidates it here.
 * The second is deliberately not per-mutation: task and sprint writers are spread
 * over many hooks, and one that forgot would leave a stale badge. The cost is one
 * small read after an unrelated write, only for users who opted in.
 */
export function useViewBadges(projectId: string | null | undefined): ViewBadges {
  const { user } = useCurrentUser();
  const enabled = Boolean(projectId) && user?.view_badges === true;
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) return undefined;
    return queryClient.getMutationCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      if (handledWrites.has(event.action)) return;
      handledWrites.add(event.action);
      void queryClient.invalidateQueries({ queryKey: ['shellStats', projectId, 'viewBadges'] });
    });
  }, [enabled, projectId, queryClient]);
  const { data } = useQuery({
    queryKey: ['shellStats', projectId, 'viewBadges'],
    queryFn: async () => {
      const res = await apiClient.get<{ view_badges?: ProjectViewBadgeFacts }>(
        `/projects/${projectId}/status-summary/`,
        { params: { view_badges: true } },
      );
      return res.data.view_badges ?? null;
    },
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return enabled ? viewBadgesFrom(data ?? undefined) : {};
}

/** Turn the per-user badge preference on or off (stored beside Customize views). */
export function useUpdateViewBadges() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (view_badges: boolean) => {
      await apiClient.patch('/auth/me/profile/', { view_badges });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['current-user'] });
    },
  });
}
