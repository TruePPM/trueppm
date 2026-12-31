import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { PickerSearch } from './SettingsContextSwitcher';
import type { SettingsScopeLink } from './SettingsShell';
import { ProjectSettingsPage } from './ProjectSettingsPage';

const state = vi.hoisted(() => ({
  canOpen: true,
  programId: 'prog-1' as string | null,
  links: [] as unknown[],
  contextSearch: undefined as PickerSearch | undefined,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { can_access_admin_settings: true } }),
}));
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({ useIsWorkspaceAdmin: () => false }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { name: 'Atlas', my_role: 300, can_open_program: state.canOpen } }),
}));
vi.mock('@/hooks/usePrograms', () => ({
  usePrograms: () => ({
    data: [
      { id: 'closed', name: 'Closed', my_role: null },
      { id: 'other', name: 'Other', my_role: 100 },
    ],
  }),
}));
vi.mock('@/hooks/useProjects', () => ({
  useProjects: () => ({ data: [{ id: 'p1', name: 'Atlas', programId: state.programId }] }),
}));
// The scope links are the subject; the admin page's sections each need their own data.
vi.mock('./SettingsShell', async (original) => ({
  ...(await original<object>()),
  SettingsShell: (props: { scopeLinks: SettingsScopeLink[]; contextSearch?: PickerSearch }) => {
    state.contextSearch = props.contextSearch;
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

it('sends a standalone project to the first program the person can open', () => {
  state.programId = null;
  const link = programLink(false);
  state.programId = 'prog-1';
  expect(link?.to).toBe('/programs/other/settings');
});

it('disables the tab, with the reason, for a project Admin outside the program (#558)', () => {
  // Null rather than some other program the person happens to be in.
  expect(programLink(false)).toMatchObject({
    to: null,
    disabledReason: 'Requires program membership',
  });
});

// These mocks have no QueryClient; the cut-off search itself is covered in
// useSearchableProjects.test.tsx.
const searchable = vi.hoisted(() => ({
  cutoff: null as { shown: number; total: number } | null,
  queries: [] as string[],
}));
vi.mock('@/hooks/useSearchableProjects', async () => {
  const { useProjects } = await import('@/hooks/useProjects');
  return {
    useSearchableProjects: (q: string) => {
      searchable.queries.push(q);
      return { ...useProjects(), cutoff: searchable.cutoff };
    },
  };
});

it('gives the context switcher the cut-off and searches past it (#5619)', () => {
  searchable.cutoff = { shown: 1, total: 201 };
  programLink(true);
  expect(state.contextSearch?.cutoff).toEqual({ shown: 1, total: 201 });
  act(() => state.contextSearch?.onQueryChange('zephyr'));
  expect(searchable.queries).toContain('zephyr');
  searchable.cutoff = null;
});
