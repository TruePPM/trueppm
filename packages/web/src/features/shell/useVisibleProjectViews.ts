import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useProjectViews } from '@/hooks/useProjectViews';
import { useFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useGroupedProjectViews } from './useGroupedProjectViews';

/** The project views this user can currently open from the shell they are in. */
export function useVisibleProjectViews(projectId: string | undefined) {
  const { user } = useCurrentUser();
  const project = useProject(projectId);
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  // Only shell v2 shows the server-resolved set (ADR-1478), and reading it seeds it.
  const viewSet = useProjectViews(shellV2 ? projectId : undefined);
  const { groups, allows } = useGroupedProjectViews(projectId);
  const { isLoading: roleLoading } = useCurrentUserRole(projectId);

  const resolved = shellV2 ? viewSet.data?.views : undefined;
  const visibleViews = new Set(
    resolved
      ? resolved.filter((v) => v.visible && allows(v.key)).map((v) => v.key)
      : groups.flatMap((g) => g.visibleViews),
  );
  // Shell v2 offers Schedule whatever the methodology says (ADR-1298).
  if (shellV2 && !resolved && !user?.hidden_views?.includes('schedule'))
    visibleViews.add('schedule');

  return {
    visibleViews,
    isPending: project.isPending || (shellV2 && viewSet.isPending),
    isError: project.isError,
    roleLoading,
  };
}
