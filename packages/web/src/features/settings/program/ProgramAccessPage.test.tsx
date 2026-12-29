import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProgramAccessPage } from './ProgramAccessPage';
import { ROLE_OWNER, ROLE_MEMBER, ROLE_SCHEDULER } from '@/lib/roles';
import type { ProgramMembership } from '@/api/types';

const useProgram = vi.fn();
const useCurrentUser = vi.fn();
const useProgramMembers = vi.fn();
const updateRole = vi.fn();
const removeMember = vi.fn();

vi.mock('@/hooks/useProgram', () => ({
  useProgram: () => useProgram() as { data: unknown },
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => useCurrentUser() as { user: { id: string } | null },
}));

vi.mock('@/features/programs/hooks/useProgramMembers', () => ({
  useProgramMembers: () =>
    useProgramMembers() as { data: ProgramMembership[]; isLoading: boolean; isError: boolean },
}));

vi.mock('@/features/programs/hooks/useProgramMemberMutations', () => ({
  useUpdateProgramMemberRole: () => ({ mutate: updateRole, isPending: false }),
  useRemoveProgramMember: () => ({ mutate: removeMember, isPending: false }),
  useAddProgramMember: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));

// The invite form pulls in a user-search hook + apiClient — stub it so this
// test stays scoped to the Access page's own permission and table behavior.
vi.mock('@/features/programs/members/ProgramInviteForm', () => ({
  ProgramInviteForm: () => <div data-testid="invite-form" />,
}));

function makeMembership(overrides: Partial<ProgramMembership> = {}): ProgramMembership {
  return {
    id: 'm-1',
    server_version: 1,
    program: 'p-1',
    user: 1,
    user_detail: { id: 1, username: 'anika.k', email: 'anika@example.com' },
    role: ROLE_OWNER,
    role_label: 'Project Admin',
    role_title: '',
    joined_at: '2026-01-01T00:00:00Z',
    role_changed_at: null,
    reinstated_at: null,
    ...overrides,
  };
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/programs/p-1/settings/access']}>
        <Routes>
          <Route path="/programs/:programId/settings/access" element={<ProgramAccessPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProgramAccessPage (settings)', () => {
  beforeEach(() => {
    useProgram.mockReset();
    useCurrentUser.mockReset();
    useProgramMembers.mockReset();
    updateRole.mockReset();
    removeMember.mockReset();
    useCurrentUser.mockReturnValue({ user: { id: '1' } });
  });

  it('renders members from the API and shows the member count', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({ id: 'm-1', user: 1 }),
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'james.t', email: 'james@example.com' },
          role: ROLE_SCHEDULER,
          role_label: 'Resource Manager',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();
    expect(screen.getByText('anika.k')).toBeInTheDocument();
    expect(screen.getByText('james.t')).toBeInTheDocument();
    expect(screen.getByText(/2 members/)).toBeInTheDocument();
  });

  it('shows the Add member button only for Owners', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: 300 } });
    useProgramMembers.mockReturnValue({ data: [], isLoading: false, isError: false });
    renderPage();
    expect(screen.queryByRole('button', { name: /Add member/i })).not.toBeInTheDocument();
  });

  it('renders the Add member toggle and invite form for Owners', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({ data: [], isLoading: false, isError: false });
    renderPage();
    const toggle = screen.getByRole('button', { name: /Add member/i });
    expect(toggle).toBeInTheDocument();
    expect(screen.queryByTestId('invite-form')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(screen.getByTestId('invite-form')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument();
  });

  it('changing a non-owner role calls updateRole with the new ordinal', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({ id: 'm-1', user: 1 }),
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'sofia.p', email: 'sofia@example.com' },
          role: ROLE_MEMBER,
          role_label: 'Team Member',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();
    // Reach it the way a user does. Before #3476 this select had an `id` and no
    // accessible name at all, and this test narrowed by `getElementById` — which
    // worked, and quietly documented the `select-name` defect as the premise.
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Role for sofia.p' });
    await user.selectOptions(select, String(ROLE_SCHEDULER));
    expect(updateRole).toHaveBeenCalledWith({ membershipId: 'm-2', role: ROLE_SCHEDULER });
  });

  it('hides the role picker for the Owner row', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({
      data: [makeMembership({ id: 'm-1', user: 1, role: ROLE_OWNER })],
      isLoading: false,
      isError: false,
    });
    renderPage();
    // The dash placeholder appears in place of the role picker for the Owner row.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('remove flow requires a confirm click before calling removeMember', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({ id: 'm-1', user: 1 }),
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'sofia.p', email: 'sofia@example.com' },
          role: ROLE_MEMBER,
          role_label: 'Team Member',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();
    await user.click(screen.getByRole('button', { name: /Remove sofia.p/i }));
    expect(removeMember).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /^Confirm$/ }));
    expect(removeMember).toHaveBeenCalledWith('m-2');
  });

  // #2549: create (Add member) and role changes are refused on a closed program,
  // so an Owner there must not see a live Add-member button or role picker.
  // #4014: removal splits on who is removed — ProgramMembershipViewSet.destroy
  // refuses removing SOMEONE ELSE on a closed program but lets the caller leave.
  it('hides Add member, role picker and Remove-other but keeps Leave for an Owner on a closed program', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER, is_closed: true } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({ id: 'm-1', user: 1 }),
        // A second Owner, so the caller is not the sole Owner and may leave.
        makeMembership({
          id: 'm-3',
          user: 3,
          user_detail: { id: 3, username: 'ravi.s', email: 'ravi@example.com' },
        }),
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'sofia.p', email: 'sofia@example.com' },
          role: ROLE_MEMBER,
          role_label: 'Team Member',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();

    expect(screen.queryByRole('button', { name: /Add member/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByText(/Read-only — program closed/i)).toBeInTheDocument();
    // The per-row role dash explains the same reason (Owner-row dash keeps its
    // own "Owner role cannot be changed" tooltip, unaffected by closed).
    expect(
      screen.getAllByTitle('This program is closed and cannot be modified. Reopen it first.')
        .length,
    ).toBeGreaterThan(0);

    // Removing someone else is refused server-side on a closed program.
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();

    // Leaving yourself still works.
    await user.click(screen.getByRole('button', { name: 'Leave program' }));
    await user.click(screen.getByRole('button', { name: /^Leave$/ }));
    expect(removeMember).toHaveBeenCalledWith('m-1');
  });

  it('shows Remove-other for an Owner on an open program', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER, is_closed: false } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({ id: 'm-1', user: 1 }),
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'sofia.p', email: 'sofia@example.com' },
          role: ROLE_MEMBER,
          role_label: 'Team Member',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();
    expect(screen.getByRole('button', { name: 'Remove sofia.p' })).toBeInTheDocument();
  });

  it('shows the sole-owner guard when the only Owner is self', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({
      data: [makeMembership({ id: 'm-1', user: 1, role: ROLE_OWNER })],
      isLoading: false,
      isError: false,
    });
    renderPage();
    expect(screen.getByText(/Sole owner/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Leave/i })).not.toBeInTheDocument();
  });

  it('Member-role caller sees role labels but no role picker or remove button', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_MEMBER } });
    useProgramMembers.mockReturnValue({
      data: [
        makeMembership({
          id: 'm-2',
          user: 2,
          user_detail: { id: 2, username: 'sofia.p', email: 'sofia@example.com' },
          role: ROLE_MEMBER,
          role_label: 'Team Member',
        }),
      ],
      isLoading: false,
      isError: false,
    });
    renderPage();
    expect(screen.getByText('Team Member')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/i })).not.toBeInTheDocument();
  });

  it('renders the error state when the members query fails', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent(/Failed to load members/i);
  });

  it('renders the empty state when there are no members', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_OWNER } });
    useProgramMembers.mockReturnValue({ data: [], isLoading: false, isError: false });
    renderPage();
    expect(screen.getByText(/No members yet/i)).toBeInTheDocument();
  });

  it('keeps the row and its columns when a roster email is withheld (#1727)', () => {
    useProgram.mockReturnValue({ data: { id: 'p-1', my_role: ROLE_MEMBER } });
    useProgramMembers.mockReturnValue({
      data: [makeMembership({ user: 2, user_detail: { id: 2, username: 'james.t', email: null } })],
      isLoading: false,
      isError: false,
    });
    renderPage();
    const nameCell = screen.getByText('james.t').parentElement;
    expect(nameCell?.nextElementSibling).toBeEmptyDOMElement();
    expect(screen.queryByText('null')).not.toBeInTheDocument();
  });
});
