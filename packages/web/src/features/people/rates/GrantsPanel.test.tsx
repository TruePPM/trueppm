import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { GrantsPanel } from './GrantsPanel';

const h = vi.hoisted(() => ({
  bp: 'lg' as 'sm' | 'lg',
  grants: [] as Record<string, unknown>[],
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => h.bp }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { timezone: 'UTC', date_format: 'us' }, isLoading: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, post: h.post, delete: h.del } }));
vi.mock('@/features/settings/hooks/useWorkspaceMembers', () => ({
  useWorkspaceMembers: () => ({
    isLoading: false,
    isError: false,
    members: [
      { id: '7', name: 'Holder', email: 'h@x.io', initials: 'H', roleValue: 100, status: 'active' },
      { id: '8', name: 'Rhea', email: 'r@x.io', initials: 'R', roleValue: 100, status: 'active' },
      { id: '9', name: 'Gus', email: 'g@x.io', initials: 'G', roleValue: 100, status: 'guest' },
      { id: '1', name: 'Dana', email: 'd@x.io', initials: 'D', roleValue: 300, status: 'active' },
    ],
  }),
}));

const GRANT = {
  id: 'g1',
  user: 7,
  username: 'holder',
  user_name: 'Holder',
  scope_all: true,
  granted_by: 1,
  granted_by_name: 'Dana',
  granted_at: '2026-11-03T10:00:00Z',
};

describe('GrantsPanel', () => {
  beforeEach(() => {
    h.bp = 'lg';
    h.grants = [GRANT];
    h.get
      .mockReset()
      .mockImplementation(() =>
        Promise.resolve({ data: { count: 1, next: null, previous: null, results: h.grants } }),
      );
    h.post.mockReset().mockResolvedValue({ data: {} });
    h.del.mockReset().mockResolvedValue({ data: null });
  });

  it('offers only members the server would accept, and grants the one picked', async () => {
    renderWithRouter(<GrantsPanel />);
    const row = (await screen.findByRole('rowheader', { name: 'Holder' })).closest('tr')!;
    expect(row).toHaveTextContent(/2026 by Dana/);
    fireEvent.click(screen.getByRole('button', { name: /Choose a person/ }));
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('Rhea');
    fireEvent.click(options[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Grant Rate editor' }));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/grants/rate-editor/', { user: 8 }));
  });

  it('revokes only after confirmation', async () => {
    renderWithRouter(<GrantsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Rate editor from Holder' }));
    const dialog = screen.getByRole('dialog', { name: 'Revoke Rate editor?' });
    expect(h.del).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(h.del).toHaveBeenCalledWith('/grants/rate-editor/g1/'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the dialog open and says so when the revoke fails', async () => {
    h.del.mockRejectedValue(new Error('down'));
    renderWithRouter(<GrantsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: /Revoke Rate editor from/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not revoked.');
  });

  it('says who can set rates when there are no grants', async () => {
    h.grants = [];
    renderWithRouter(<GrantsPanel />);
    expect(await screen.findByText(/Only workspace admins can set rates/)).toBeInTheDocument();
  });

  it('is a note with a link on a phone, and reads no grants', () => {
    h.bp = 'sm';
    renderWithRouter(<GrantsPanel />);
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(h.get).not.toHaveBeenCalled();
  });
});
