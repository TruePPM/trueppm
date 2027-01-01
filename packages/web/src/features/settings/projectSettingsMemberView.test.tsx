import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { canAuthorPlan } from '@/lib/roles';
import {
  buildProjectSettingsMemberNav,
  canExportScheduleForBugReport,
  buildProjectSettingsNav,
  resolveProjectSettingsRail,
  shouldShowProjectMemberRail,
  ProjectSettingsPage,
} from './ProjectSettingsPage';

const mockUser = vi.hoisted(() => ({
  user: undefined as { can_access_admin_settings?: boolean } | undefined,
}));

vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => mockUser }));
const mockWs = vi.hoisted(() => ({ isAdmin: false as boolean | null }));
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({ useIsWorkspaceAdmin: () => mockWs.isAdmin }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
const mockProject = vi.hoisted(() => ({
  data: undefined as { name: string; my_role?: number | null } | undefined,
}));
vi.mock('@/hooks/useProject', () => ({ useProject: () => mockProject }));
vi.mock('@/hooks/usePrograms', () => ({ usePrograms: () => ({ data: [] }) }));
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }));
vi.mock('./project/ProjectTemplateDivergencePage', () => ({
  ProjectTemplateDivergencePage: () => <div>divergence stub</div>,
}));
vi.mock('./project/ProjectDiagnosticsPage', () => ({
  ProjectDiagnosticsPage: () => <div>diagnostics stub</div>,
}));
vi.mock('./project/ProjectGeneralPage', () => ({
  ProjectGeneralPage: () => <div>general stub</div>,
}));

function renderPage() {
  // The shell's empty scope tab holds a mutation hook, which needs a client.
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/projects/p1/settings']}>
        <ProjectSettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockUser.user = undefined;
  mockWs.isAdmin = false;
  mockProject.data = undefined;
});

/**
 * The reduced project-settings rail a non-admin member sees (#2971).
 *
 * The failure this pins is not "a section is missing" — it is the whole issue:
 * project settings was admin-only end to end (`RequireAdminSettings` bounces
 * anyone whose org-wide `can_access_admin_settings` is false), so a divergence
 * digest mounted only on the consolidated page would have been readable by the
 * PMO and unreachable by the team it reports on. The endpoint answering a Viewer
 * with 200 proves nothing on its own if no route renders it.
 */
describe('project settings — member view', () => {
  it('carries the divergence digest, the one section a member is here for', () => {
    const ids = buildProjectSettingsMemberNav().flatMap((g) => g.items.map((i) => i.id));
    expect(ids).toContain('template-divergence');
  });

  it('carries nothing a non-admin cannot act on', () => {
    // A declared allow-list, not a filter: a section becomes member-visible by
    // being named in the member builder. If this ever grows, it must grow by
    // someone deciding it should — which is what makes this assertion worth having
    // even though it looks like it just restates the builder.
    const ids = buildProjectSettingsMemberNav().flatMap((g) => g.items.map((i) => i.id));
    expect(ids).toEqual(['template-divergence', 'effective-configuration', 'baselines']);
  });

  it('adds Diagnostics, and only that, for a Scheduler (#5197)', () => {
    const ids = buildProjectSettingsMemberNav({ canExportSchedule: true }).flatMap((g) =>
      g.items.map((i) => i.id),
    );
    expect(ids).toEqual([
      'template-divergence',
      'effective-configuration',
      'baselines',
      'diagnostics',
    ]);
  });

  it('gates the export on Scheduler or above on THIS project, with no workspace-admin bypass', () => {
    const f = (myRole: number | null | undefined) => canExportScheduleForBugReport({ myRole });
    expect(f(200)).toBe(true);
    expect(f(300)).toBe(true);
    expect(f(100)).toBe(false);
    expect(f(1)).toBe(false);
    expect(f(null)).toBe(false);
    expect(f(undefined)).toBe(false);
  });

  it('uses the same section id as the admin rail, so one anchor serves both', () => {
    // `/projects/:id/settings#template-divergence` must resolve for an admin and a
    // member alike. Two ids would mean two addresses for one report, which is the
    // seam a "PMO copy" would eventually grow out of.
    const adminIds = buildProjectSettingsNav({
      showTeamTab: true,
      iterationSingular: 'Sprint',
    }).flatMap((g) => g.items.map((i) => i.id));
    expect(adminIds).toContain('template-divergence');
  });

  it('labels the member rail for its audience, not as a subset of the admin one', () => {
    const groups = buildProjectSettingsMemberNav();
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('Your project');
  });

  it('resolves the rail from the caller role on THIS project (#3005)', () => {
    const base = { projectResolved: true, isWorkspaceAdmin: false, canAccessAdminSettings: true };
    // Admin here and Owner here raise the admin rail; Member / Viewer / non-member do not,
    // even though the org-wide flag is true (they are Admin on some OTHER project).
    expect(resolveProjectSettingsRail({ ...base, myRole: 300 })).toBe('admin');
    expect(resolveProjectSettingsRail({ ...base, myRole: 400 })).toBe('admin');
    expect(resolveProjectSettingsRail({ ...base, myRole: 100 })).toBe('member');
    expect(resolveProjectSettingsRail({ ...base, myRole: 1 })).toBe('member');
    expect(resolveProjectSettingsRail({ ...base, myRole: null })).toBe('member');
    // A workspace admin with no membership still gets the admin rail.
    expect(resolveProjectSettingsRail({ ...base, isWorkspaceAdmin: true, myRole: null })).toBe(
      'admin',
    );
    // Unresolved project: its own state, never admin.
    expect(resolveProjectSettingsRail({ ...base, projectResolved: false, myRole: undefined })).toBe(
      'loading',
    );
    // Payload without my_role falls back to the org-wide flag.
    expect(resolveProjectSettingsRail({ ...base, myRole: undefined })).toBe('admin');
    expect(
      resolveProjectSettingsRail({ ...base, canAccessAdminSettings: undefined, myRole: undefined }),
    ).toBe('member');
  });

  it('falls back to the org-wide flag when the project GET failed, so sections can show Retry', () => {
    const base = {
      projectResolved: false,
      projectFailed: true,
      myRole: undefined,
      isWorkspaceAdmin: false,
    };
    expect(resolveProjectSettingsRail({ ...base, canAccessAdminSettings: true })).toBe('admin');
    expect(resolveProjectSettingsRail({ ...base, canAccessAdminSettings: false })).toBe('member');
    expect(resolveProjectSettingsRail({ ...base, canAccessAdminSettings: undefined })).toBe(
      'member',
    );
    // Still in flight (not failed): withheld.
    expect(
      resolveProjectSettingsRail({ ...base, projectFailed: false, canAccessAdminSettings: true }),
    ).toBe('loading');
  });

  it('withholds the full admin rail unless the rail resolves to admin (#3449, rule 379)', () => {
    expect(shouldShowProjectMemberRail('loading')).toBe(true);
    expect(shouldShowProjectMemberRail('member')).toBe(true);
    expect(shouldShowProjectMemberRail('admin')).toBe(false);
  });

  it('pins the two permission-affordance polarities against each other (rule 379(c))', () => {
    expect(canAuthorPlan(undefined)).toBe(false);
    expect(shouldShowProjectMemberRail('loading')).toBe(true);
    expect(canAuthorPlan(true)).toBe(true);
    expect(shouldShowProjectMemberRail('admin')).toBe(false);
  });

  describe('rendered ProjectSettingsPage', () => {
    it('renders the member rail while the project is still loading', () => {
      mockUser.user = { can_access_admin_settings: true };
      mockProject.data = undefined;
      renderPage();
      expect(screen.getAllByText('Your project').length).toBeGreaterThan(0);
      expect(screen.queryByText('How this team works')).toBeNull();
    });

    it('renders the member rail for a Member HERE who is Admin elsewhere (can_access_admin_settings true)', () => {
      mockUser.user = { can_access_admin_settings: true };
      mockProject.data = { name: 'B', my_role: 100 };
      renderPage();
      expect(screen.getAllByText('Your project').length).toBeGreaterThan(0);
      expect(screen.queryByText('How this team works')).toBeNull();
    });

    it('gives a Scheduler (member rail) the Diagnostics section, and a Member not (#5197)', () => {
      mockUser.user = { can_access_admin_settings: false };
      mockProject.data = { name: 'S', my_role: 200 };
      const { unmount } = renderPage();
      expect(screen.getAllByText('Diagnostics').length).toBeGreaterThan(0);
      expect(screen.getByText('diagnostics stub')).toBeInTheDocument();
      expect(screen.queryByText('How this team works')).toBeNull();
      unmount();

      mockProject.data = { name: 'M', my_role: 100 };
      renderPage();
      expect(screen.queryByText('Diagnostics')).toBeNull();
      expect(screen.queryByText('diagnostics stub')).toBeNull();
    });

    it('withholds Diagnostics from a workspace admin who is not a project member (#5197)', () => {
      mockUser.user = { can_access_admin_settings: true };
      mockWs.isAdmin = true;
      mockProject.data = { name: 'W', my_role: null };
      renderPage();
      expect(screen.getAllByText('How this team works').length).toBeGreaterThan(0);
      expect(screen.queryByText('Diagnostics')).toBeNull();
      expect(screen.queryByText('diagnostics stub')).toBeNull();
    });

    it('renders the full rail for an Admin on this project', () => {
      mockUser.user = { can_access_admin_settings: true };
      mockProject.data = { name: 'A', my_role: 300 };
      renderPage();
      expect(screen.getAllByText('How this team works').length).toBeGreaterThan(0);
    });

    it('renders the full rail for a workspace admin with no membership here', () => {
      mockUser.user = { can_access_admin_settings: true };
      mockWs.isAdmin = true;
      mockProject.data = { name: 'A', my_role: null };
      renderPage();
      expect(screen.getAllByText('How this team works').length).toBeGreaterThan(0);
    });
  });
});

// These mocks have no QueryClient; the cut-off search itself is covered in
// useSearchableProjects.test.tsx.
vi.mock('@/hooks/useSearchableProjects', async () => {
  const { useProjects } = await import('@/hooks/useProjects');
  return { useSearchableProjects: () => ({ ...useProjects(), cutoff: null }) };
});
