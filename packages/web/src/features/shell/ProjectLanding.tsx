import { Navigate } from 'react-router';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useFeatureFlag } from '@/lib/featureFlags';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useProjectViews } from '@/hooks/useProjectViews';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { readLastProjectView, resolveProjectLandingView } from './lastProjectView';
import { useGroupedProjectViews } from './useGroupedProjectViews';

/**
 * What `/projects/:id` renders: a single redirect to the resolved landing view.
 * It holds (renders nothing, the ProjectShell chrome stays painted) until it
 * knows what this user can see, so there is never a flash of one view before a
 * bounce to another.
 */
export function ProjectLanding({ user }: { user: CurrentUser }) {
  const projectId = useProjectId();
  const project = useProject(projectId);
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  // Only shell v2 shows the server-resolved set (ADR-1478), and reading it seeds it.
  const viewSet = useProjectViews(shellV2 ? projectId : undefined);
  const { groups, allows } = useGroupedProjectViews(projectId);
  const { isLoading: roleLoading } = useCurrentUserRole(projectId);
  const lastView = projectId ? readLastProjectView(user.id, projectId) : null;

  if (project.isError) return <Navigate to="overview" replace />;
  if (project.isPending || (shellV2 && viewSet.isPending)) return null;
  // Team is the one role-gated view; it reads as hidden while the role loads.
  if (lastView === 'resources' && roleLoading) return null;

  const resolved = shellV2 ? viewSet.data?.views : undefined;
  const visibleViews = new Set(
    resolved
      ? resolved.filter((v) => v.visible && allows(v.key)).map((v) => v.key)
      : groups.flatMap((g) => g.visibleViews),
  );
  // Shell v2 offers Schedule whatever the methodology says (ADR-1298).
  if (shellV2 && !resolved && !user.hidden_views?.includes('schedule'))
    visibleViews.add('schedule');

  return (
    <Navigate
      to={resolveProjectLandingView({ lastView, lens: user.role_context, visibleViews })}
      replace
    />
  );
}
