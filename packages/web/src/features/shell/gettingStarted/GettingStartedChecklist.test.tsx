import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WORKSPACE_ADMIN_ROLE,
  WORKSPACE_MEMBER_ROLE,
  WORKSPACE_OWNER_ROLE,
} from '@/lib/workspaceRoles';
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
    commitment_set: false,
  },
  get: vi.fn(),
  patch: vi.fn(),
  announce: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: h.user, isLoading: h.isLoading, isError: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, patch: h.patch } }));
vi.mock('@/components/emptyStateAnnouncements', () => ({ announcePolite: h.announce }));

vi.mock('@/components/Toast', () => ({ toast: { error: h.toastError } }));

import { ChecklistRow, GettingStartedChecklist } from './GettingStartedChecklist';
import type { ChecklistItem } from './gettingStartedModel';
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
  h.toastError.mockReset();
  useGettingStartedFocusStore.setState({ focusRequested: false });
});

const FINISHED = {
  teammate_invited: true,
  schedule_has_items: true,
  schedule_has_dependencies: true,
  commitment_set: true,
};

describe('GettingStartedChecklist', () => {
  it('renders a named section with three rows, the counter, and no live region', async () => {
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const region = await screen.findByRole('region', { name: 'Getting started' });
    expect(region.querySelectorAll('li')).toHaveLength(4);
    expect(screen.getByText('1 of 4 done')).toBeInTheDocument();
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

  it('finished: every row reads done, nothing links on, and Dismiss is the one control', async () => {
    h.get.mockImplementation(() => Promise.resolve({ data: { ...h.facts, ...FINISHED } }));
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    expect(await screen.findByText('4 of 4 done')).toBeInTheDocument();
    const region = screen.getByRole('region', { name: 'Getting started' });
    const rows = within(region).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toHaveTextContent(/Done/);
    expect(screen.queryByRole('link')).toBeNull();
    expect(
      within(region)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Dismiss']);
  });

  // The workspace ladder has three tiers; a project Viewer or contributor reaches
  // this gate as a workspace Member, or with no workspace membership at all.
  it.each([
    ['member', WORKSPACE_MEMBER_ROLE],
    ['tier just below admin', WORKSPACE_ADMIN_ROLE - 1],
    ['user with no workspace membership', null],
    ['payload with no workspace_role field', undefined],
  ])('never mounts for a %s and never fetches the facts', async (_r, role) => {
    h.user = admin({ workspace_role: role });
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it.each([
    ['admin', WORKSPACE_ADMIN_ROLE],
    ['owner', WORKSPACE_OWNER_ROLE],
  ])('mounts for a workspace %s', async (_r, role) => {
    h.user = admin({ workspace_role: role });
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    expect(await screen.findByRole('region', { name: 'Getting started' })).toBeInTheDocument();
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

  it('hands focus to the account trigger when dismissed from elsewhere (T11)', async () => {
    const trigger = document.createElement('button');
    trigger.setAttribute('data-account-menu-trigger', '');
    document.body.appendChild(trigger);
    const { rerender } = renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const button = await screen.findByRole('button', { name: 'Dismiss' });
    act(() => button.focus());
    h.user = admin({ getting_started_dismissed: true });
    rerender(<GettingStartedChecklist />);
    expect(screen.queryByTestId('getting-started-checklist')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
    expect(h.patch).not.toHaveBeenCalled();
    trigger.remove();
  });

  it('a re-open request focuses the heading (D6)', async () => {
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const heading = await screen.findByRole('heading', { name: 'Getting started' });
    act(() => useGettingStartedFocusStore.getState().requestFocus());
    expect(document.activeElement).toBe(heading);
  });

  it('a later mount does not replay an old re-open request (T11)', async () => {
    const first = renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await screen.findByRole('heading', { name: 'Getting started' });
    act(() => useGettingStartedFocusStore.getState().requestFocus());
    first.unmount();

    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const heading = await screen.findByRole('heading', { name: 'Getting started' });
    expect(heading).not.toHaveFocus();
  });

  it('says so when the dismissal could not be saved', async () => {
    h.patch.mockRejectedValue(new Error('500'));
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1));
  });
});

describe('GettingStartedChecklist when the last project is deleted (#1413)', () => {
  it('unmounts without persisting a dismissal, and returns when a project does', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <GettingStartedChecklist />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('region', { name: 'Getting started' });

    // The delete lands: the server now reports no project, and the facts refetch.
    const withProject = h.facts;
    h.facts = {
      project_count: 0,
      teammate_invited: false,
      schedule_project_id: null as never,
      schedule_has_items: false,
      schedule_has_dependencies: false,
      commitment_set: false,
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['getting-started'] });
    });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull(),
    );
    // Leaving is not a dismissal: nothing was written, and the flag the account
    // menu reads is still false, so the panel owes the user a return.
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.user?.getting_started_dismissed).toBe(false);

    h.facts = withProject;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['getting-started'] });
    });
    expect(await screen.findByRole('region', { name: 'Getting started' })).toBeInTheDocument();
    expect(h.patch).not.toHaveBeenCalled();
  });
});

describe('ChecklistRow', () => {
  it('keeps a focused link when its item completes, and becomes text on blur (D8)', () => {
    const row = (state: ChecklistItem['state']) => (
      <MemoryRouter>
        <ChecklistRow
          item={{ key: 'schedule', label: 'Build a schedule', to: '/s', state, status: null }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(row('partial'));
    const link = screen.getByRole('link', { name: 'Build a schedule' });
    act(() => link.focus());
    rerender(row('done'));
    expect(screen.getByRole('link', { name: 'Build a schedule' })).toBe(link);
    expect(link).toHaveFocus();
    act(() => link.blur());
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Build a schedule')).toBeInTheDocument();
  });
});

describe('GettingStartedChecklist: Escape and unstyled reading', () => {
  it('Escape does nothing, from a link, the heading or Dismiss', async () => {
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    const region = await screen.findByRole('region', { name: 'Getting started' });
    for (const el of [
      screen.getByRole('link', { name: 'Set a commitment' }),
      screen.getByRole('heading', { name: 'Getting started' }),
      screen.getByRole('button', { name: 'Dismiss' }),
    ]) {
      act(() => el.focus());
      fireEvent.keyDown(el, { key: 'Escape' });
      expect(el).toHaveFocus();
    }
    expect(region).toBeInTheDocument();
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
  });

  it('reads as words with CSS disabled: label and status never run together', async () => {
    h.get.mockImplementation(() =>
      Promise.resolve({ data: { ...h.facts, schedule_has_items: true } }),
    );
    renderWithProvidersAndRouter(<GettingStartedChecklist />);
    await screen.findByRole('region', { name: 'Getting started' });
    expect(screen.getAllByRole('listitem').map((li) => li.textContent?.trim())).toEqual([
      'Create a project Done',
      'Invite a teammate',
      'Build a schedule 1 of 2',
      'Set a commitment',
    ]);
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
    const row = await screen.findByRole('button', { name: 'Getting started · 3 left' });
    fireEvent.click(row);
    expect(onClose).toHaveBeenCalled();
    await waitFor(() =>
      expect(h.patch).toHaveBeenCalledWith('/auth/me/profile/', {
        getting_started_dismissed: false,
      }),
    );
    act(() => release());
  });

  it('announces the restore through the polite region, and not when nothing was restored', async () => {
    const release = useGettingStartedFocusStore.getState().addHost();
    h.user = admin({ getting_started_dismissed: true });
    const { unmount } = renderWithProvidersAndRouter(
      <GettingStartedMenuRow onClose={() => {}} className="" />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Getting started/ }));
    expect(h.announce).toHaveBeenCalledExactlyOnceWith('Getting started restored.');
    unmount();

    h.announce.mockReset();
    h.user = admin({ getting_started_dismissed: false });
    renderWithProvidersAndRouter(<GettingStartedMenuRow onClose={() => {}} className="" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Getting started/ }));
    expect(h.announce).not.toHaveBeenCalled();
    act(() => release());
  });

  it('finished: the row stays, and says there is nothing left', async () => {
    h.get.mockImplementation(() => Promise.resolve({ data: { ...h.facts, ...FINISHED } }));
    const release = useGettingStartedFocusStore.getState().addHost();
    renderWithProvidersAndRouter(<GettingStartedMenuRow onClose={() => {}} className="" />);
    expect(
      await screen.findByRole('button', { name: 'Getting started · all done' }),
    ).toBeInTheDocument();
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
