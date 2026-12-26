import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { setFeatureFlag } from '@/lib/featureFlags';
import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { ShellGate, SHELL_V2_FLAG } from './ShellGate';

vi.mock('@/features/shell/AppShell', () => ({ AppShell: () => <div data-testid="shell-v1" /> }));
vi.mock('./AppShell2', () => ({ AppShell2: () => <div data-testid="shell2" /> }));

const mockEdition = vi.fn();
vi.mock('@/hooks/useEdition', () => ({
  editionQueryOptions: {
    queryKey: ['edition'],
    queryFn: () => mockEdition() as unknown,
    staleTime: Infinity,
  },
}));

const mockPreload = vi.fn();
vi.mock('@/lib/routePreload', () => ({
  useRoutePreload: (...args: unknown[]) => mockPreload(...args) as unknown,
}));
/** Renders the gate over a cache holding `role`; `undefined` means `/auth/me/` is unresolved. */
function renderGateAs(path: string, role: number | null | undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (role !== undefined) client.setQueryData(['current-user'], { workspace_role: role });
  const router = createMemoryRouter([{ path: '*', element: <ShellGate /> }], {
    initialEntries: [path],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

const MEMBER = 100;

describe('ShellGate', () => {
  beforeEach(() => {
    localStorage.clear();
    mockPreload.mockReset();
    mockEdition.mockReset();
    mockEdition.mockResolvedValue({ edition: 'community', demo_read_only: false });
  });

  it('mounts the v1 shell by default once /edition/ settles', async () => {
    renderWithRouter(<ShellGate />);
    expect(await screen.findByTestId('shell-v1')).toBeInTheDocument();
    expect(screen.queryByTestId('shell2')).toBeNull();
  });

  it('mounts shell v2 when the flag is on, and switches back when it is turned off', async () => {
    setFeatureFlag(SHELL_V2_FLAG, true);
    renderWithRouter(<ShellGate />);
    expect(await screen.findByTestId('shell2')).toBeInTheDocument();
    act(() => setFeatureFlag(SHELL_V2_FLAG, false));
    expect(screen.getByTestId('shell-v1')).toBeInTheDocument();
  });

  it('holds a skeleton, mounting neither shell, until /edition/ settles (no v1 flash)', async () => {
    let resolve: (v: unknown) => void = () => {};
    mockEdition.mockReturnValue(new Promise((r) => (resolve = r)));
    renderWithRouter(<ShellGate />);
    expect(screen.queryByTestId('shell-v1')).toBeNull();
    expect(screen.queryByTestId('shell2')).toBeNull();
    await act(() => {
      resolve({ edition: 'community', demo_read_only: true });
      return Promise.resolve();
    });
    // First shell ever mounted is v2: the demo default applies in the same render.
    await waitFor(() => expect(screen.getByTestId('shell2')).toBeInTheDocument());
    expect(screen.queryByTestId('shell-v1')).toBeNull();
  });

  it('does not wait on /edition/ when the visitor holds an explicit override', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    mockEdition.mockReturnValue(new Promise(() => {}));
    renderWithRouter(<ShellGate />);
    expect(screen.getByTestId('shell-v1')).toBeInTheDocument();
  });

  it("a visitor's stored v1 choice outranks the demo default", async () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    mockEdition.mockResolvedValue({ edition: 'community', demo_read_only: true });
    renderWithRouter(<ShellGate />);
    expect(await screen.findByTestId('shell-v1')).toBeInTheDocument();
    expect(screen.queryByTestId('shell2')).toBeNull();
  });

  it('settles on a failed /edition/ read as a normal install', async () => {
    mockEdition.mockRejectedValue(new Error('boom'));
    renderWithRouter(<ShellGate />);
    expect(await screen.findByTestId('shell-v1')).toBeInTheDocument();
  });

  it.each([
    ['/', WORKSPACE_ADMIN_ROLE, true, false],
    ['/projects/p1/settings', WORKSPACE_ADMIN_ROLE, true, false],
    ['/settings', WORKSPACE_ADMIN_ROLE, true, true],
    ['/settings/health/retention', WORKSPACE_ADMIN_ROLE, true, true],
    ['/', MEMBER, false, false],
    ['/settings/trash', MEMBER, false, false],
    ['/', null, false, false],
    ['/settings/trash', undefined, false, false],
  ])(
    'on %s with workspace role %s, preloads the settings page: %s, its sub-pages: %s',
    async (path, role, page, subPages) => {
      renderGateAs(path, role);
      await screen.findByTestId('shell-v1');
      expect(mockPreload).toHaveBeenLastCalledWith('workspace-settings', subPages);
      expect(mockPreload).toHaveBeenCalledWith('workspace-admin', page);
      expect(mockPreload).not.toHaveBeenCalledWith('workspace-admin', !page);
    },
  );

  it('asks once the role arrives, and never fetches it', async () => {
    const client = renderGateAs('/', undefined);
    await screen.findByTestId('shell-v1');
    expect(client.getQueryState(['current-user'])?.fetchStatus).toBe('idle');
    act(() => {
      client.setQueryData(['current-user'], { workspace_role: WORKSPACE_ADMIN_ROLE });
    });
    await waitFor(() => expect(mockPreload).toHaveBeenCalledWith('workspace-admin', true));
  });
});
