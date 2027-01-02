import type { ProgramHealth } from '@/api/types';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';
import { useProgram } from '@/hooks/useProgram';
import { usePrograms } from '@/hooks/usePrograms';
import { isMemberProgram } from '@/lib/projectMembership';
import { useProjects } from '@/hooks/useProjects';
import {
  SettingsShell,
  SettingsSection,
  type SettingsContextOption,
  type SettingsNavGroup,
} from './SettingsShell';
import { buildProgramSettingsNav } from './programSettingsNav';
import { ProgramGeneralPage } from './program/ProgramGeneralPage';
import { ProgramProjectsPage } from './program/ProgramProjectsPage';
import { ProgramAccessPage } from './program/ProgramAccessPage';
import { ProgramStakeholdersPage } from './program/ProgramStakeholdersPage';
import { ProgramRollupPage } from './program/ProgramRollupPage';
import { ProgramCadencePage } from './program/ProgramCadencePage';
import { ProgramCalendarPage } from './program/ProgramCalendarPage';
import { ProgramRiskPolicyPage } from './program/ProgramRiskPolicyPage';
import { ProgramIntegrationsPage } from './program/ProgramIntegrationsPage';
import { ProgramAttachmentsPage } from './program/ProgramAttachmentsPage';
import { ProgramAgentsPage } from './program/ProgramAgentsPage';
import { ProgramArchivePage } from './program/ProgramArchivePage';
import { useProgramId } from '@/hooks/useProgramId';

/** Map a program's health override to the settings pill dot; AUTO → neutral. */
function programHealthDot(health?: ProgramHealth): 'onTrack' | 'atRisk' | 'critical' | null {
  switch (health) {
    case 'ON_TRACK':
      return 'onTrack';
    case 'AT_RISK':
      return 'atRisk';
    case 'CRITICAL':
      return 'critical';
    default:
      return null; // AUTO / undefined
  }
}

/**
 * Program settings — ONE scrolling page (ADR-0146, issue 1248). Lives at
 * /programs/:programId/settings; sub-slugs redirect to `#<slug>`. Sections are
 * reused unchanged inside anchored `<SettingsSection>` regions.
 */
export function ProgramSettingsPage() {
  const programId = useProgramId();
  const { data: program } = useProgram(programId);
  const { data: programs } = usePrograms();
  const { data: projects } = useProjects();
  // The Workspace scope tab links to `/settings`, which RequireWorkspaceAdmin
  // bounces a non-workspace-admin away from (#2012). Disable the tab (rather than
  // render a dead link) when the user is positively not a workspace admin.
  const isWorkspaceAdmin = useIsWorkspaceAdmin();

  if (!programId) return null;

  // Project scope prefers a project belonging to THIS program, else any (issue 776).
  const projectTarget =
    projects?.find((p) => p.programId === programId)?.id ?? projects?.[0]?.id ?? null;

  // Sibling-program switcher options (issue 776).
  const contextOptions: SettingsContextOption[] = (programs ?? [])
    .filter(isMemberProgram)
    .map((p) => ({
      id: p.id,
      name: p.name,
      health: programHealthDot(p.health),
      to: `/programs/${p.id}/settings`,
    }));

  const navGroups: SettingsNavGroup[] = buildProgramSettingsNav();

  return (
    <SettingsShell
      scope="program"
      fieldRole={program?.my_role}
      scopeLinks={[
        {
          scope: 'workspace',
          label: 'Workspace',
          to: isWorkspaceAdmin === false ? null : '/settings',
          disabledReason: 'Requires workspace admin',
        },
        { scope: 'program', label: 'Program', to: `/programs/${programId}/settings` },
        {
          scope: 'project',
          label: 'Project',
          to: projectTarget ? `/projects/${projectTarget}/settings` : null,
          disabledReason: 'Scoped settings appear once you create a project',
          onboard: projects?.length === 0 ? 'project' : undefined,
        },
      ]}
      contextName={program?.name ?? 'Program settings'}
      contextHealth={programHealthDot(program?.health)}
      contextOptions={contextOptions}
      contextActiveId={programId}
      navGroups={navGroups}
      exitTo={`/programs/${programId}`}
      exitLabel="Overview"
    >
      <SettingsSection id="general">
        <ProgramGeneralPage />
      </SettingsSection>
      <SettingsSection id="projects">
        <ProgramProjectsPage />
      </SettingsSection>
      <SettingsSection id="access">
        <ProgramAccessPage />
      </SettingsSection>
      <SettingsSection id="calendar">
        <ProgramCalendarPage />
      </SettingsSection>
      <SettingsSection id="stakeholders">
        <ProgramStakeholdersPage />
      </SettingsSection>
      <SettingsSection id="rollup">
        <ProgramRollupPage />
      </SettingsSection>
      <SettingsSection id="cadence">
        <ProgramCadencePage />
      </SettingsSection>
      <SettingsSection id="risk">
        <ProgramRiskPolicyPage />
      </SettingsSection>
      <SettingsSection id="attachments">
        <ProgramAttachmentsPage />
      </SettingsSection>
      <SettingsSection id="agents">
        <ProgramAgentsPage />
      </SettingsSection>
      <SettingsSection id="integrations">
        <ProgramIntegrationsPage />
      </SettingsSection>
      <SettingsSection id="lifecycle">
        <ProgramArchivePage />
      </SettingsSection>
    </SettingsShell>
  );
}

export { buildProgramSettingsNav } from './programSettingsNav';
