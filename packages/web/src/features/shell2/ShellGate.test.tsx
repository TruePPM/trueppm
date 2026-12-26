import { act, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { setFeatureFlag } from '@/lib/featureFlags';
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
const mockIsAdmin = vi.fn();
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({
  useIsWorkspaceAdmin: () => mockIsAdmin() as unknown,
}));

describe('ShellGate', () => {
  beforeEach(() => {
    localStorage.clear();
    mockPreload.mockReset();
    mockIsAdmin.mockReset();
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
    ['/settings', true, true],
    ['/settings/health/retention', true, true],
    ['/settings/trash', false, false],
    ['/settings/trash', null, false],
  ])('on %s with workspace admin %s, preloads the settings pages: %s', async (path, admin, on) => {
    mockIsAdmin.mockReturnValue(admin);
    renderWithRouter(<ShellGate />, { initialEntries: [path] });
    await screen.findByTestId('shell-v1');
    expect(mockPreload).toHaveBeenCalledWith('workspace-settings', on);
  });

  it.each(['/', '/me/settings/general', '/projects/p1/settings'])(
    'never asks for the workspace settings pages on %s',
    async (path) => {
      mockIsAdmin.mockReturnValue(true);
      renderWithRouter(<ShellGate />, { initialEntries: [path] });
      await screen.findByTestId('shell-v1');
      expect(mockPreload).not.toHaveBeenCalledWith('workspace-settings', expect.anything());
    },
  );
});
