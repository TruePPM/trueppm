import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { SettingsContextOption } from './SettingsShell';
import { ProgramSettingsPage } from './ProgramSettingsPage';

const state = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({ useIsWorkspaceAdmin: () => false }));
vi.mock('@/hooks/useProgramId', () => ({ useProgramId: () => 'open' }));
vi.mock('@/hooks/useProgram', () => ({ useProgram: () => ({ data: { name: 'Open' } }) }));
vi.mock('@/hooks/usePrograms', () => ({
  usePrograms: () => ({
    data: [
      { id: 'closed', name: 'Closed', my_role: null },
      { id: 'open', name: 'Open', my_role: 100 },
    ],
  }),
}));
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }));
// The switcher options are the subject; the page's sections each need their own data.
vi.mock('./SettingsShell', async (original) => ({
  ...(await original<object>()),
  SettingsShell: (props: { contextOptions: SettingsContextOption[] }) => {
    state.options = props.contextOptions;
    return null;
  },
}));

it('leaves a program the person cannot open out of the sibling switcher (#558)', () => {
  render(
    <MemoryRouter>
      <ProgramSettingsPage />
    </MemoryRouter>,
  );
  expect((state.options as SettingsContextOption[]).map((o) => o.id)).toEqual(['open']);
});
