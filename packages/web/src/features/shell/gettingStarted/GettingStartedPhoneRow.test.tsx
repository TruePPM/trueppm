import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { useShellStore } from '@/stores/shellStore';
import { renderWithProvidersAndRouter } from '@/test/utils';

const h = vi.hoisted(() => ({
  breakpoint: 'sm',
  role: 0,
  dismissed: false,
  get: vi.fn(),
  patch: vi.fn(),
}));

vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => h.breakpoint }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { id: 1, workspace_role: h.role, getting_started_dismissed: h.dismissed },
    isLoading: false,
    isError: false,
  }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, patch: h.patch } }));

import { HomeGettingStarted } from '@/features/shell2/HomeGettingStarted';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { setFeatureFlag } from '@/lib/featureFlags';

import { GettingStartedMenuRow } from './GettingStartedMenuRow';
import { GettingStartedPhoneRow } from './GettingStartedPhoneRow';
import { useGettingStartedFocusStore } from './useGettingStarted';

beforeEach(() => {
  localStorage.clear();
  h.breakpoint = 'sm';
  h.role = WORKSPACE_ADMIN_ROLE;
  h.dismissed = false;
  h.patch.mockReset().mockResolvedValue({ data: {} });
  h.get.mockReset().mockResolvedValue({
    data: {
      project_count: 1,
      teammate_invited: false,
      schedule_project_id: 'p1',
      schedule_has_items: false,
      schedule_has_dependencies: false,
      commitment_set: false,
    },
  });
  useGettingStartedFocusStore.setState({ focusRequested: false });
});

const summary = () => screen.findByRole('button', { name: /^Getting started · 1 of 4 done$/ });

describe('GettingStartedPhoneRow (#1413 D7)', () => {
  it('starts collapsed, expands to the three items, and leaves focus alone on arrival', async () => {
    renderWithProvidersAndRouter(<GettingStartedPhoneRow />);
    const button = await summary();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByRole('list')).toBeNull();

    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('renders nothing and hosts nothing from md up, where the rail has the panel', async () => {
    h.breakpoint = 'md';
    renderWithProvidersAndRouter(<GettingStartedPhoneRow />);
    await act(async () => {});
    expect(screen.queryByRole('region')).toBeNull();
    expect(useGettingStartedFocusStore.getState().hosts).toBe(0);
  });

  it.each([
    ['a non-admin', () => (h.role = 0)],
    ['a user who dismissed it', () => (h.dismissed = true)],
  ])('is absent for %s', async (_who, arrange) => {
    arrange();
    renderWithProvidersAndRouter(<GettingStartedPhoneRow />);
    await act(async () => {});
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('the account-menu row exists only while this row is mounted, and expands it', async () => {
    const collapse = vi.spyOn(useShellStore.getState(), 'setSidebarCollapsed');
    const menuOnly = renderWithProvidersAndRouter(
      <GettingStartedMenuRow onClose={() => {}} className="" />,
    );
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /3 left/ })).toBeNull();
    menuOnly.unmount();

    renderWithProvidersAndRouter(
      <>
        <GettingStartedMenuRow onClose={() => {}} className="" />
        <GettingStartedPhoneRow />
      </>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Getting started · 3 left' }));
    const button = await summary();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveFocus();
    // The saved desktop rail preference is not this viewport's to change.
    expect(collapse).not.toHaveBeenCalled();
  });

  it.each([
    ['v1 expands the rail that holds the panel', false, 1],
    ['shell v2 leaves the saved rail preference alone', true, 0],
  ])('re-opening on a desktop: %s', async (_what, v2, calls) => {
    h.breakpoint = 'lg';
    setFeatureFlag(SHELL_V2_FLAG, v2);
    const collapse = vi.spyOn(useShellStore.getState(), 'setSidebarCollapsed').mockClear();
    renderWithProvidersAndRouter(
      <>
        <GettingStartedMenuRow onClose={() => {}} className="" />
        <HomeGettingStarted />
      </>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Getting started · 3 left' }));
    expect(await screen.findByRole('heading', { name: 'Getting started' })).toHaveFocus();
    expect(collapse).toHaveBeenCalledTimes(calls);
  });
});

describe('HomeGettingStarted (shell v2)', () => {
  it.each([
    ['sm', 'getting-started-phone-row', 'getting-started-checklist'],
    ['md', 'getting-started-checklist', 'getting-started-phone-row'],
    ['lg', 'getting-started-checklist', 'getting-started-phone-row'],
  ])('at %s mounts one checklist and one host', async (bp, shown, absent) => {
    h.breakpoint = bp;
    const { unmount } = renderWithProvidersAndRouter(<HomeGettingStarted />);
    expect(await screen.findByTestId(shown)).toBeInTheDocument();
    expect(screen.queryByTestId(absent)).toBeNull();
    expect(useGettingStartedFocusStore.getState().hosts).toBe(1);
    unmount();
    expect(useGettingStartedFocusStore.getState().hosts).toBe(0);
  });
});
