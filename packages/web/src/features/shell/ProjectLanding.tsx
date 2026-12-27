import { Navigate } from 'react-router';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { useProjectId } from '@/hooks/useProjectId';
import { reachablePath } from '@/lib/capabilities';
import { readLastProjectView, resolveProjectLandingView } from './lastProjectView';
import { useVisibleProjectViews } from './useVisibleProjectViews';

/**
 * What `/projects/:id` renders: a single redirect to the resolved landing view.
 * It holds (renders nothing, the ProjectShell chrome stays painted) until it
 * knows what this user can see, so there is never a flash of one view before a
 * bounce to another.
 */
export function ProjectLanding({ user }: { user: CurrentUser }) {
  const projectId = useProjectId();
  const { visibleViews, isPending, isError, roleLoading } = useVisibleProjectViews(projectId);
  const { isPathOff, isSettling: areasSettling } = useCapabilities();
  const lastView = projectId ? readLastProjectView(user.id, projectId) : null;

  if (isError) return <Navigate to="overview" replace />;
  if (isPending || areasSettling) return null;
  // Team is the one role-gated view; it reads as hidden while the role loads.
  if (lastView === 'resources' && roleLoading) return null;

  const view = resolveProjectLandingView({ lastView, lens: user.role_context, visibleViews });
  // A landing is a destination the app picks, so it never names an area that is off.
  const base = `/projects/${projectId ?? '_'}/`;
  return <Navigate to={reachablePath(base + view, isPathOff).slice(base.length)} replace />;
}
