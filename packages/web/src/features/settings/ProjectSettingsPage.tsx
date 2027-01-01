import { useState } from 'react';
import type { HealthState } from '@/types';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { iterationLabelForms } from '@/lib/iterationLabel';
import { usePrograms } from '@/hooks/usePrograms';
import { isMemberProgram } from '@/lib/projectMembership';
import { useSearchableProjects } from '@/hooks/useSearchableProjects';
import {
  SettingsShell,
  SettingsSection,
  type SettingsContextOption,
  type SettingsNavGroup,
} from './SettingsShell';
import {
  PROJECT_SETTINGS_ANCHOR_ALIASES,
  TEAM_WORKFLOW_SECTION_ID,
  buildProjectSettingsMemberNav,
  buildProjectSettingsNav,
  canExportScheduleForBugReport,
  resolveProjectSettingsRail,
  shouldShowProjectMemberRail,
} from './projectSettingsNav';
import { ProjectGeneralPage } from './project/ProjectGeneralPage';
import { ProjectAccessPage } from './project/ProjectAccessPage';
import { ProjectBudgetPage } from './project/ProjectBudgetPage';
import { ProjectCalendarsPage } from './project/ProjectCalendarsPage';
import { ProjectTeamPage } from './team/ProjectTeamPage';
import { ProjectSignalPrivacyPage } from './signalPrivacy/ProjectSignalPrivacyPage';
import { ProjectTeamWorkflowPage } from './project/ProjectTeamWorkflowPage';
import { ProjectIntegrationsPage } from './project/ProjectIntegrationsPage';
import { ProjectNotificationsPage } from './project/ProjectNotificationsPage';
import { ProjectAttachmentsPage } from './project/ProjectAttachmentsPage';
import { ProjectLabelsPage } from './project/ProjectLabelsPage';
import { ProjectEffectiveConfigurationPage } from './project/ProjectEffectiveConfigurationPage';
import { ProjectBaselinesPage } from './project/ProjectBaselinesPage';
import { ProjectVisibilityPage } from './project/ProjectVisibilityPage';
import { ProjectSharingPage } from './project/ProjectSharingPage';
import { ProjectAgentsPage } from './project/ProjectAgentsPage';
import { ProjectArchivePage } from './project/ProjectArchivePage';
import { ProjectDiagnosticsPage } from './project/ProjectDiagnosticsPage';
import { ProjectTemplatesPage } from './project/ProjectTemplatesPage';
import { ProjectTemplateDivergencePage } from './project/ProjectTemplateDivergencePage';

/** Map a project's health state to the settings pill dot; unknown → neutral. */
function projectHealthDot(health?: HealthState): 'onTrack' | 'atRisk' | 'critical' | null {
  switch (health) {
    case 'on-track':
      return 'onTrack';
    case 'at-risk':
      return 'atRisk';
    case 'critical':
      return 'critical';
    default:
      return null; // unknown / undefined
  }
}

/**
 * Project settings — ONE scrolling page (ADR-0146, issue 1248). Every section is an
 * anchored `<SettingsSection>` region on a single mounted page; the rail
 * scroll-spies across them. Lives at /projects/:projectId/settings (sub-slugs
 * redirect to `#<slug>` via the router). The section components are reused
 * unchanged — this wrapper changes how they're mounted, not their internals.
 */
export function ProjectSettingsPage() {
  const projectId = useProjectId();
  const { data: project, isError: projectErrored } = useProject(projectId);
  // Sticky: once the admin sections mount they re-fetch the errored query on mount, and
  // TanStack reports a data-less refetch as `pending` (isError false). Without the latch
  // the rail would flip back to member, unmount the sections, and loop.
  const [projectFailed, setProjectFailed] = useState(false);
  if (projectErrored && !projectFailed) setProjectFailed(true);
  if (project !== undefined && projectFailed) setProjectFailed(false);
  const { data: programs } = usePrograms();
  const [projectQuery, setProjectQuery] = useState('');
  const { data: projects, cutoff } = useSearchableProjects(projectQuery);
  // The Workspace scope tab links to `/settings`, which RequireWorkspaceAdmin
  // bounces a non-workspace-admin away from (#2012). Disable the tab (rather than
  // render a dead link) when the user is positively not a workspace admin.
  const isWorkspaceAdmin = useIsWorkspaceAdmin();
  const { user } = useCurrentUser();

  if (!projectId) return null;

  // Program scope lands on THIS project's parent program (issue 776) — not an arbitrary
  // first program. Standalone projects fall through to the first program they can open.
  const listedProject = projects?.find((p) => p.id === projectId);
  const parentProgramId = listedProject?.programId ?? null;
  // A project Admin need not be in the program, and its settings refuse them (#558).
  const programClosedToMe = parentProgramId !== null && project?.can_open_program === false;
  const programTarget = programClosedToMe
    ? null
    : (parentProgramId ?? programs?.find(isMemberProgram)?.id ?? null);

  // Sibling-project switcher options (issue 776).
  const contextOptions: SettingsContextOption[] = (projects ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    health: projectHealthDot(p.healthState),
    to: `/projects/${p.id}/settings`,
  }));
  const activeProjectHealth = projects?.find((p) => p.id === projectId)?.healthState;

  // Team + Signal-privacy sections are methodology-gated (ADR-0078/ADR-0104):
  // agile/hybrid only. Waterfall projects never see them. HYBRID is the default
  // for pre-methodology rows.
  const showTeamTab = project?.methodology === 'AGILE' || project?.methodology === 'HYBRID';
  const iterationSingular = iterationLabelForms(project?.iteration_label).singular;

  // #2971: a member who is not an admin of THIS project (#3005) reaches this page (the route no longer
  // bounces them) and gets the reduced rail — today, the divergence digest alone.
  //
  // Polarity (#3449, rule 379): the full rail is an AFFORDANCE — it raises
  // several controls that mutate — so an unresolved signal defaults to WITHHELD.
  // `/auth/me` loading, errored, or missing the field renders the member rail
  // (explicit `=== true` for the full one). The cost is a one-row rail for an
  // admin for the beat before `/auth/me` lands, which is rare because the shell
  // has already fetched it; the alternative shows a genuine non-admin the full
  // admin rail of 403-prone controls on a blip. The server still refuses writes.
  const memberView = shouldShowProjectMemberRail(
    resolveProjectSettingsRail({
      projectResolved: project !== undefined,
      projectFailed,
      myRole: project?.my_role,
      isWorkspaceAdmin,
      canAccessAdminSettings: user?.can_access_admin_settings,
    }),
  );

  const canExportSchedule = canExportScheduleForBugReport({
    myRole: project?.my_role,
  });
  const navGroups: SettingsNavGroup[] = memberView
    ? buildProjectSettingsMemberNav({ canExportSchedule })
    : buildProjectSettingsNav({ showTeamTab, iterationSingular, canExportSchedule });

  if (memberView) {
    return (
      <SettingsShell
        scope="project"
        scopeLinks={[
          {
            scope: 'workspace',
            label: 'Workspace',
            to: null,
            disabledReason: 'Requires workspace admin',
          },
          {
            scope: 'program',
            label: 'Program',
            to: null,
            disabledReason: 'Requires program admin',
          },
          { scope: 'project', label: 'Project', to: `/projects/${projectId}/settings` },
        ]}
        contextName={project?.name ?? 'Project settings'}
        contextHealth={projectHealthDot(activeProjectHealth)}
        contextOptions={contextOptions}
        contextSearch={{ cutoff, onQueryChange: setProjectQuery }}
        contextActiveId={projectId}
        navGroups={navGroups}
        // No `anchorAliases` here on purpose: every retired anchor resolves to
        // `how-this-team-works`, which the member rail does not mount, so the map
        // could only ever be dead config. The shell would decline the rewrite
        // anyway — this makes the reason readable at the call site instead of
        // leaving a future reader to work out why it silently does nothing.
        exitTo={`/projects/${projectId}/overview`}
        exitLabel="Dashboard"
      >
        <SettingsSection id="template-divergence">
          <ProjectTemplateDivergencePage />
        </SettingsSection>
        <SettingsSection id="effective-configuration">
          <ProjectEffectiveConfigurationPage linkToOwners={false} />
        </SettingsSection>
        <SettingsSection id="baselines">
          <ProjectBaselinesPage />
        </SettingsSection>
        {canExportSchedule && (
          <SettingsSection id="diagnostics">
            <ProjectDiagnosticsPage />
          </SettingsSection>
        )}
      </SettingsShell>
    );
  }

  return (
    <SettingsShell
      scope="project"
      fieldRole={project?.my_role}
      scopeLinks={[
        {
          scope: 'workspace',
          label: 'Workspace',
          to: isWorkspaceAdmin === false ? null : '/settings',
          disabledReason: 'Requires workspace admin',
        },
        {
          scope: 'program',
          label: 'Program',
          to: programTarget ? `/programs/${programTarget}/settings` : null,
          onboard: !programClosedToMe && programs?.length === 0 ? 'program' : undefined,
          disabledReason: programClosedToMe
            ? 'Requires program membership'
            : 'Scoped settings appear once you create a program',
        },
        { scope: 'project', label: 'Project', to: `/projects/${projectId}/settings` },
      ]}
      contextName={project?.name ?? 'Project settings'}
      contextHealth={projectHealthDot(activeProjectHealth)}
      contextOptions={contextOptions}
      contextSearch={{ cutoff, onQueryChange: setProjectQuery }}
      contextActiveId={projectId}
      navGroups={navGroups}
      anchorAliases={PROJECT_SETTINGS_ANCHOR_ALIASES}
      exitTo={`/projects/${projectId}/overview`}
      exitLabel="Dashboard"
    >
      <SettingsSection id="general">
        <ProjectGeneralPage />
      </SettingsSection>
      <SettingsSection id="access">
        <ProjectAccessPage />
      </SettingsSection>
      <SettingsSection id={TEAM_WORKFLOW_SECTION_ID}>
        <ProjectTeamWorkflowPage />
      </SettingsSection>
      {showTeamTab && (
        <SettingsSection id="team">
          <ProjectTeamPage />
        </SettingsSection>
      )}
      <SettingsSection id="calendars">
        <ProjectCalendarsPage />
      </SettingsSection>
      <SettingsSection id="labels">
        <ProjectLabelsPage />
      </SettingsSection>
      <SettingsSection id="budget">
        <ProjectBudgetPage />
      </SettingsSection>
      {/* The publish act belongs where the evidence is: in the project whose shape
          is being claimed as reusable (#2909). */}
      <SettingsSection id="templates">
        <ProjectTemplatesPage />
      </SettingsSection>
      {/* Immediately after Templates, and unconditional — no role gate, no
          methodology gate. This is the section a team reads to see what is said
          about them, so anything that could hide it from a Viewer would recreate
          the asymmetry #2971 exists to forbid. */}
      <SettingsSection id="template-divergence">
        <ProjectTemplateDivergencePage />
      </SettingsSection>
      <SettingsSection id="effective-configuration">
        <ProjectEffectiveConfigurationPage linkToOwners showsTeamFields={showTeamTab} />
      </SettingsSection>
      {showTeamTab && (
        <SettingsSection id="signal-privacy">
          <ProjectSignalPrivacyPage />
        </SettingsSection>
      )}
      <SettingsSection id="baselines">
        <ProjectBaselinesPage />
      </SettingsSection>
      <SettingsSection id="attachments">
        <ProjectAttachmentsPage />
      </SettingsSection>
      <SettingsSection id="surfaces">
        <ProjectVisibilityPage />
      </SettingsSection>
      <SettingsSection id="sharing">
        <ProjectSharingPage />
      </SettingsSection>
      <SettingsSection id="agents">
        <ProjectAgentsPage />
      </SettingsSection>
      <SettingsSection id="integrations">
        <ProjectIntegrationsPage />
      </SettingsSection>
      <SettingsSection id="notifications">
        <ProjectNotificationsPage />
      </SettingsSection>
      {canExportSchedule && (
        <SettingsSection id="diagnostics">
          <ProjectDiagnosticsPage />
        </SettingsSection>
      )}
      <SettingsSection id="lifecycle">
        <ProjectArchivePage />
      </SettingsSection>
    </SettingsShell>
  );
}

export {
  PROJECT_SETTINGS_ANCHOR_ALIASES,
  buildProjectSettingsMemberNav,
  buildProjectSettingsNav,
  canExportScheduleForBugReport,
  resolveProjectSettingsRail,
  shouldShowProjectMemberRail,
} from './projectSettingsNav';
export type { ProjectSettingsRail } from './projectSettingsNav';
