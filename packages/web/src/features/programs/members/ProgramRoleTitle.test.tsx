import { screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import type { ProgramMembership } from '@/api/types';
import { ProgramRoleTitle } from './ProgramRoleTitle';

const saveSpy = vi.fn<(payload: unknown, opts: { onSuccess: () => void }) => void>();
const state = { isError: false };

vi.mock('../hooks/useProgramMemberMutations', () => ({
  useUpdateProgramMemberTitle: () => ({
    mutate: saveSpy,
    isPending: false,
    isError: state.isError,
  }),
}));

function member(role_title: string): ProgramMembership {
  return {
    id: 'm-1',
    server_version: 1,
    program: 'p-1',
    user: 1,
    user_detail: { id: 1, username: 'alice', email: null },
    role: 100,
    role_label: 'Team Member',
    role_title,
    joined_at: '2026-01-01T00:00:00Z',
    role_changed_at: null,
    reinstated_at: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.isError = false;
});

describe('ProgramRoleTitle (#565)', () => {
  it('shows the label read-only to someone who cannot edit', () => {
    renderWithProviders(<ProgramRoleTitle membership={member('Tech Lead')} canEdit={false} />);
    expect(screen.getByText('Tech Lead')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders nothing when unset and not editable', () => {
    const { container } = renderWithProviders(
      <ProgramRoleTitle membership={member('')} canEdit={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('saves the trimmed value and returns focus to the trigger', async () => {
    saveSpy.mockImplementation((_payload, opts) => opts.onSuccess());
    renderWithProviders(<ProgramRoleTitle membership={member('')} canEdit />);
    await userEvent.click(screen.getByRole('button', { name: 'Add role label for alice' }));
    const input = screen.getByRole('combobox', { name: 'Role label for alice' });
    expect(input).toHaveFocus();
    await userEvent.type(input, ' Scrum Master {Enter}');

    expect(saveSpy.mock.calls[0][0]).toEqual({ membershipId: 'm-1', role_title: 'Scrum Master' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add role label for alice' })).toHaveFocus(),
    );
  });

  it('discards the draft on Escape', async () => {
    renderWithProviders(<ProgramRoleTitle membership={member('Architect')} canEdit />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit role label for alice' }));
    await userEvent.type(screen.getByRole('combobox'), 'x{Escape}');
    expect(saveSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Architect')).toBeInTheDocument();
  });

  it('keeps the form open and says so when the save fails', async () => {
    state.isError = true;
    renderWithProviders(<ProgramRoleTitle membership={member('Architect')} canEdit />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit role label for alice' }));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save the role label");
  });
});
