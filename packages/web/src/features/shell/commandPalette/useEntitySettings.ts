import { useMemo } from 'react';

import { useProgram } from '@/hooks/useProgram';
import { useProgramId } from '@/hooks/useProgramId';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { buildProgramSettingsNav } from '@/features/settings/programSettingsNav';
import {
  buildProjectSettingsMemberNav,
  buildProjectSettingsNav,
  canExportScheduleForBugReport,
  resolveProjectSettingsRail,
} from '@/features/settings/projectSettingsNav';
import { iterationLabelForms } from '@/lib/iterationLabel';
import { programPath, projectPath } from '@/lib/refPath';
import type { EntitySettings } from './settingsItems';

/**
 * The settings sections of the project or program in context, gated exactly as
 * the settings pages gate them: a project uses the page's own rail resolver (a
 * member sees only the member rail); a program sits behind
 * `RequireAdminSettings`, so it needs `can_access_admin_settings`. Null off both,
 * while closed, and until the entity has loaded — an unresolved signal lists
 * nothing rather than a section the user might be refused.
 */
export function useEntitySettings(enabled: boolean): EntitySettings | null {
  const routeProjectId = useProjectId();
  const routeProgramId = useProgramId();
  const projectId = enabled ? routeProjectId : undefined;
  const programId = enabled ? routeProgramId : undefined;
  const { data: project } = useProject(projectId);
  const { data: program } = useProgram(programId);
  const { user } = useCurrentUser();

  return useMemo(() => {
    if (projectId && project) {
      const rail = resolveProjectSettingsRail({
        projectResolved: true,
        myRole: project.my_role,
        isWorkspaceAdmin: (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE,
        canAccessAdminSettings: user?.can_access_admin_settings,
      });
      const canExportSchedule = canExportScheduleForBugReport({ myRole: project.my_role });
      return {
        scope: 'project',
        id: projectId,
        name: project.name,
        role: project.my_role,
        path: projectPath(project, 'settings'),
        navGroups:
          rail === 'admin'
            ? buildProjectSettingsNav({
                showTeamTab: project.methodology === 'AGILE' || project.methodology === 'HYBRID',
                iterationSingular: iterationLabelForms(project.iteration_label).singular,
                canExportSchedule,
              })
            : buildProjectSettingsMemberNav({ canExportSchedule }),
      };
    }
    if (programId && program && user?.can_access_admin_settings === true) {
      return {
        scope: 'program',
        id: programId,
        name: program.name,
        role: program.my_role,
        path: programPath(program, 'settings'),
        navGroups: buildProgramSettingsNav(),
      };
    }
    return null;
  }, [projectId, programId, project, program, user]);
}
