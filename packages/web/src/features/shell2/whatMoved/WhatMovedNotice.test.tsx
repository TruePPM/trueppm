import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeGettingStarted } from '@/features/shell2/HomeGettingStarted';
import { useGettingStartedFocusStore } from '@/features/shell/gettingStarted/useGettingStarted';
import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { renderWithProvidersAndRouter } from '@/test/utils';

const h = vi.hoisted(() => ({
  user: undefined as Record<string, unknown> | undefined,
  get: vi.fn(),
  patch: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => 'lg' }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: h.user, isLoading: false, isError: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, patch: h.patch } }));
vi.mock('@/components/Toast', () => ({ toast: { error: h.toastError } }));

import { useWhatMovedStore } from './useWhatMoved';
import { WhatMovedNotice } from './WhatMovedNotice';
import { WHAT_MOVED } from './whatMovedCopy';

const notice = () => screen.queryByRole('region', { name: WHAT_MOVED.title });
const page = (
  <main id="main-content" tabIndex={-1}>
    <WhatMovedNotice />
    <HomeGettingStarted />
  </main>
);

beforeEach(() => {
  h.user = { id: '1', workspace_role: 0, shell_change_notice_pending: true };
  h.patch.mockReset().mockResolvedValue({ data: {} });
  h.toastError.mockReset();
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
  useWhatMovedStore.setState({ closedFor: null });
});

describe('WhatMovedNotice', () => {
  it('names itself, links to the full list, and leaves focus alone on appearance', () => {
    renderWithProvidersAndRouter(page);
    expect(notice()).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(WHAT_MOVED.lines.length);
    expect(screen.getByRole('link', { name: /See everything that moved/ })).toHaveAttribute(
      'href',
      WHAT_MOVED.href,
    );
    expect(document.activeElement).toBe(document.body);
    expect(notice()?.querySelector('[aria-live],[role="status"]')).toBeNull();
  });

  it.each([
    ['a new account', { shell_change_notice_pending: false }],
    ['a payload without the field', { shell_change_notice_pending: undefined }],
  ])('is absent for %s', (_who, extra) => {
    h.user = { ...h.user, ...extra };
    renderWithProvidersAndRouter(page);
    expect(notice()).toBeNull();
  });

  it('is absent while the user is unresolved', () => {
    h.user = undefined;
    renderWithProvidersAndRouter(page);
    expect(notice()).toBeNull();
  });

  it('dismiss clears the flag, closes at once and puts focus on the page', async () => {
    renderWithProvidersAndRouter(page);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss layout notice' }));
    expect(notice()).toBeNull();
    expect(screen.getByRole('main')).toHaveFocus();
    await waitFor(() =>
      expect(h.patch).toHaveBeenCalledWith('/auth/me/profile/', {
        shell_change_notice_pending: false,
      }),
    );
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('a refused save says so and still closes it for the visit, for this user only', async () => {
    h.patch.mockRejectedValue(new Error('403'));
    const { unmount } = renderWithProvidersAndRouter(page);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss layout notice' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(WHAT_MOVED.saveFailed));
    expect(notice()).toBeNull();
    unmount();

    h.user = { ...h.user, id: '2' };
    renderWithProvidersAndRouter(page);
    expect(notice()).toBeInTheDocument();
  });

  it('gives way to the sample-data callout', () => {
    renderWithProvidersAndRouter(page, {
      initialEntries: [
        { pathname: '/', state: { startExploringSample: 'helios-crm-replacement' } },
      ],
    });
    expect(notice()).toBeNull();
  });

  it('never stacks with the checklist, which hosts nothing until the notice is gone', async () => {
    h.user = { ...h.user, workspace_role: WORKSPACE_ADMIN_ROLE };
    renderWithProvidersAndRouter(page);
    await act(async () => {});
    expect(notice()).toBeInTheDocument();
    expect(screen.queryByTestId('getting-started-checklist')).toBeNull();
    expect(useGettingStartedFocusStore.getState().hosts).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss layout notice' }));
    expect(await screen.findByTestId('getting-started-checklist')).toBeInTheDocument();
    expect(useGettingStartedFocusStore.getState().hosts).toBe(1);
    expect(screen.getByRole('main')).toHaveFocus();
  });
});
