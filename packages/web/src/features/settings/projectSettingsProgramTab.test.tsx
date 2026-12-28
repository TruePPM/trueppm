import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { SettingsScopeLink } from './SettingsShell';
import { ProjectSettingsPage } from './ProjectSettingsPage';

const state = vi.hoisted(() => ({ canOpen: true, links: [] as unknown[] }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { can_access_admin_settings: true } }),
}));
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({ useIsWorkspaceAdmin: () => false }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { name: 'Atlas', my_role: 300, can_open_program: state.canOpen } }),
}));
vi.mock('@/hooks/usePrograms', () => ({
  usePrograms: () => ({ data: [{ id: 'other', name: 'Other' }] }),
}));
vi.mock('@/hooks/useProjects', () => ({
  useProjects: () => ({ data: [{ id: 'p1', name: 'Atlas', programId: 'prog-1' }] }),
}));
// The scope links are the subject; the admin page's sections each need their own data.
vi.mock('./SettingsShell', async (original) => ({
  ...(await original<object>()),
  SettingsShell: (props: { scopeLinks: SettingsScopeLink[] }) => {
    state.links = props.scopeLinks;
    return null;
  },
}));

const programLink = (canOpen: boolean) => {
  state.canOpen = canOpen;
  render(
    <MemoryRouter initialEntries={['/projects/p1/settings']}>
      <ProjectSettingsPage />
    </MemoryRouter>,
  );
  return (state.links as SettingsScopeLink[]).find((l) => l.scope === 'program');
};

it("links a project Admin to the program's settings when they can open the program", () => {
  expect(programLink(true)?.to).toBe('/programs/prog-1/settings');
});

it('disables the tab, with the reason, for a project Admin outside the program (#558)', () => {
  // Null rather than some other program the person happens to be in.
  expect(programLink(false)).toMatchObject({
    to: null,
    disabledReason: 'Requires program membership',
  });
});
