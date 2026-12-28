import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { SettingsScopeLink } from '../SettingsShell';
import { WorkspaceSettingsPage } from './WorkspaceSettingsPage';

const state = vi.hoisted(() => ({ programs: [] as unknown[], links: [] as unknown[] }));
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }));
vi.mock('@/hooks/usePrograms', () => ({ usePrograms: () => ({ data: state.programs }) }));
vi.mock('../hooks/useWorkspaceSettings', () => ({ useWorkspaceSettings: () => ({}) }));
// The scope links are the subject; the page's sections each need their own data.
vi.mock('../SettingsShell', async (original) => ({
  ...(await original<object>()),
  SettingsShell: (props: { scopeLinks: SettingsScopeLink[] }) => {
    state.links = props.scopeLinks;
    return null;
  },
}));

const programLink = (programs: unknown[]) => {
  state.programs = programs;
  render(
    <MemoryRouter>
      <WorkspaceSettingsPage />
    </MemoryRouter>,
  );
  return (state.links as SettingsScopeLink[]).find((l) => l.scope === 'program');
};

it('points the Program tab at the first program the person can open', () => {
  const closed = { id: 'closed', my_role: null };
  expect(programLink([closed, { id: 'open', my_role: 100 }])?.to).toBe('/programs/open/settings');
  expect(programLink([closed])?.to).toBeNull();
});
