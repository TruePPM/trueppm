import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { renderWithProvidersAndRouter } from '@/test/utils';

const h = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  isLoading: false,
  facts: {
    project_count: 1,
    teammate_invited: false,
    schedule_project_id: 'p1',
    schedule_has_items: true,
    schedule_has_dependencies: false,
  },
  get: vi.fn(),
  patch: vi.fn(),
  announce: vi.fn(),
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: h.user, isLoading: h.isLoading, isError: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, patch: h.patch } }));
vi.mock('@/components/emptyStateAnnouncements', () => ({ announcePolite: h.announce }));

import { GettingStartedChecklist } from './GettingStartedChecklist';
import { GettingStartedMenuRow } from './GettingStartedMenuRow';
import { useGettingStartedFocusStore } from './useGettingStarted';

function admin(extra: Record<string, unknown> = {}) {
  return {
    id: 1,
    workspace_role: WORKSPACE_ADMIN_ROLE,
    getting_started_dismissed: false,
    ...extra,
  };
}

beforeEach(() => {
  h.user = admin();
  h.isLoading = false;
  h.get.mockReset().mockImplementation(() => Promise.resolve({ data: h.facts }));
  h.patch.mockReset().mockResolvedValue({ data: {} });
  h.announce.mockReset();
});

describe('GettingStartedChecklist', () => {
  it('renders a named section with three rows, the counter, and no live region', async () => {
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const region = await screen.findByRole('region', { name: 'Getting started' });
    expect(region.querySelectorAll('li')).toHaveLength(3);
    expect(screen.getByText('1 of 3 done')).toBeInTheDocument();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(region.querySelector('[aria-live],[role="status"]')).toBeNull();
    // Done row is static text, not a link (D4); open rows are links (D2).
    expect(screen.queryByRole('link', { name: 'Create a project' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Build a schedule' })).toHaveAttribute(
      'href',
      '/projects/p1/schedule',
    );
    // Dismiss is the last focusable control (D10).
    const focusables = region.querySelectorAll('a, button');
    expect(focusables[focusables.length - 1]).toHaveTextContent('Dismiss');
  });

  it.each([
    ['member', WORKSPACE_ADMIN_ROLE - 100],
    ['viewer', 0],
  ])('never mounts for a %s and never fetches the facts', async (_r, role) => {
    h.user = admin({ workspace_role: role });
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('does not flash in while /auth/me is in flight', async () => {
    h.user = null;
    h.isLoading = true;
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await act(async () => {});
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('never mounts at zero projects (T7)', async () => {
    h.get.mockImplementation(() => Promise.resolve({ data: { ...h.facts, project_count: 0 } }));
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('stays hidden when the server says dismissed', async () => {
    h.user = admin({ getting_started_dismissed: true });
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('dismiss persists server-side, announces, and lands focus on the account trigger (T10)', async () => {
    const trigger = document.createElement('button');
    trigger.setAttribute('data-account-menu-trigger', '');
    document.body.appendChild(trigger);
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(h.patch).toHaveBeenCalledWith('/auth/me/profile/', {
        getting_started_dismissed: true,
      }),
    );
    expect(h.announce).toHaveBeenCalledWith(
      'Getting started dismissed. Reopen it from the account menu.',
    );
    expect(document.activeElement).toBe(trigger);
    expect(document.activeElement).not.toBe(document.body);
    trigger.remove();
  });

  it('a re-open request focuses the heading (D6)', async () => {
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const heading = await screen.findByRole('heading', { name: 'Getting started' });
    act(() => useGettingStartedFocusStore.getState().requestFocus());
    expect(document.activeElement).toBe(heading);
  });
});

describe('GettingStartedMenuRow', () => {
  it('is absent with no hosting rail, and for a non-admin', async () => {
    renderWithProvidersAndRouter(<GettingStartedMenuRow onClose={() => {}} className="" />);
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Getting started/ })).toBeNull();
  });

  it('restores a dismissed checklist and shows the residual counter', async () => {
    const release = useGettingStartedFocusStore.getState().addHost();
    h.user = admin({ getting_started_dismissed: true });
    const onClose = vi.fn();
    renderWithProvidersAndRouter(<GettingStartedMenuRow onClose={onClose} className="" />);
    const row = await screen.findByRole('button', { name: 'Getting started · 2 left' });
    fireEvent.click(row);
    expect(onClose).toHaveBeenCalled();
    await waitFor(() =>
      expect(h.patch).toHaveBeenCalledWith('/auth/me/profile/', {
        getting_started_dismissed: false,
      }),
    );
    act(() => release());
  });

  it('a non-admin has no row even with a hosting rail (#3272)', async () => {
    const release = useGettingStartedFocusStore.getState().addHost();
    h.user = admin({ workspace_role: 0 });
    renderWithProvidersAndRouter(<GettingStartedMenuRow onClose={() => {}} className="" />);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /Getting started/ })).toBeNull();
    act(() => release());
  });
});
