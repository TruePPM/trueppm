import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditDialogsAfterEach } from '@/test/a11y';
import { SetCommitmentDialogHost } from './SetCommitmentDialog';

auditDialogsAfterEach();

const role = vi.hoisted(() => ({ current: 300 as number | null }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: role.current, isLoading: false }),
}));
const project = vi.hoisted(() => ({ commitment_date: null as string | null }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => ({ data: project }) }));
const mutateAsync = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useProjectMutations', () => ({
  useUpdateProject: () => ({ mutateAsync, isPending: false }),
}));

const Search = () => <output data-testid="search">{useLocation().search}</output>;
const show = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <SetCommitmentDialogHost projectId="p1" />
      <Search />
    </MemoryRouter>,
  );

describe('SetCommitmentDialogHost', () => {
  beforeEach(() => {
    role.current = 300;
    project.commitment_date = null;
    mutateAsync.mockReset().mockResolvedValue({});
  });

  it('opens from the link, saves the date and leaves the rest of the URL alone', async () => {
    show('/projects/p1/overview?commitment=1&tab=x');
    expect(screen.getByRole('button', { name: 'Save commitment' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Commitment date'), { target: { value: '2026-06-12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save commitment' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mutateAsync).toHaveBeenCalledWith({ commitment_date: '2026-06-12' });
    expect(screen.getByTestId('search')).toHaveTextContent('?tab=x');
  });

  it('clears an existing date with null, not an empty string', async () => {
    project.commitment_date = '2026-06-12';
    show('/projects/p1/overview?commitment=1');
    expect(screen.getByRole('dialog', { name: 'Change commitment' })).toHaveTextContent(
      'Clear the date to remove it.',
    );
    fireEvent.change(screen.getByLabelText('Commitment date'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save commitment' }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ commitment_date: null }));
  });

  it('keeps the dialog and the typed date when the server refuses', async () => {
    mutateAsync.mockRejectedValue({ response: { data: { detail: 'Not allowed.' } } });
    show('/projects/p1/overview?commitment=1');
    fireEvent.change(screen.getByLabelText('Commitment date'), { target: { value: '2026-06-12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save commitment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed.');
    expect(screen.getByLabelText('Commitment date')).toHaveValue('2026-06-12');
  });

  it.each([null, 0, 100, 200])('does not open for role %s', (r) => {
    role.current = r;
    show('/projects/p1/overview?commitment=1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not open without the query', () => {
    show('/projects/p1/overview');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
