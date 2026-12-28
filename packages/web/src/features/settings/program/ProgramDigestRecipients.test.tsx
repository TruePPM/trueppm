import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { AxiosError, type AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgramDigestRecipients } from './ProgramDigestRecipients';
import type { ProgramDigestRecipient } from './useProgramDigestRecipients';

const { get, post, del } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post, delete: del } }));

const row = (over: Partial<ProgramDigestRecipient> = {}): ProgramDigestRecipient => ({
  id: 'r1',
  user: 2,
  name: 'Sam Sponsor',
  added_by_name: 'Alice',
  created_at: '2026-12-01T00:00:00Z',
  opted_out_at: null,
  ...over,
});
const member = (user: number, name: string) => ({
  user,
  user_detail: { id: user, username: name, email: null },
});

let recipients: ProgramDigestRecipient[];
let emailReady: boolean;

beforeEach(() => {
  vi.resetAllMocks();
  recipients = [];
  emailReady = true;
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.endsWith('/members/')
        ? [member(2, 'Sam Sponsor'), member(3, 'Mia Member')]
        : { email_ready: emailReady, recipients },
    }),
  );
});

function show(props: Partial<{ isAdmin: boolean; canEdit: boolean }> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProgramDigestRecipients programId="p1" isAdmin canEdit {...props} />
    </QueryClientProvider>,
  );
}
const refusal = (detail: string) =>
  new AxiosError('x', undefined, undefined, undefined, {
    status: 409,
    data: { detail },
  } as AxiosResponse);

describe('ProgramDigestRecipients', () => {
  it('adds a member by user id and lists them', async () => {
    post.mockImplementation(() => {
      recipients = [row()];
      return Promise.resolve({ data: row() });
    });
    show();
    expect(await screen.findByText('Nobody has been added.')).toBeVisible();
    await screen.findByRole('option', { name: 'Sam Sponsor' });
    await userEvent.selectOptions(screen.getByLabelText('Program member'), 'Sam Sponsor');
    await userEvent.click(screen.getByRole('button', { name: 'Add recipient' }));
    expect(post).toHaveBeenCalledWith('/programs/p1/digest-recipients/', { user: 2 });
    const list = await screen.findByRole('list', { name: 'Weekly email recipients' });
    expect(within(list).getByText('Added by Alice')).toBeVisible();
    // Someone already listed is not offered again.
    expect(screen.queryByRole('option', { name: 'Sam Sponsor' })).toBeNull();
  });

  it('shows the server’s reason when the add is refused', async () => {
    post.mockRejectedValue(refusal('This person opted out of this program’s email.'));
    show();
    await screen.findByRole('option', { name: 'Mia Member' });
    await userEvent.selectOptions(screen.getByLabelText('Program member'), 'Mia Member');
    await userEvent.click(screen.getByRole('button', { name: 'Add recipient' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('opted out');
    await userEvent.selectOptions(screen.getByLabelText('Program member'), 'Sam Sponsor');
    expect(screen.queryByRole('alert')).toBeNull(); // the refusal was about someone else
  });

  it('removes an active recipient and keeps an opted-out one', async () => {
    recipients = [
      row(),
      row({ id: 'r2', user: 3, name: 'Mia Member', opted_out_at: '2026-12-02' }),
    ];
    del.mockImplementation(() => {
      recipients = recipients.slice(1);
      return Promise.resolve({ data: undefined });
    });
    show();
    expect(await screen.findByText(/Opted out/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Remove Mia Member' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Sam Sponsor' }));
    expect(del).toHaveBeenCalledWith('/programs/p1/digest-recipients/r1/');
    await waitFor(() => expect(screen.queryByText('Sam Sponsor', { selector: 'span' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Weekly email' })).toHaveFocus();
  });

  it('asks the server for nothing when the viewer is not a program manager', () => {
    show({ isAdmin: false, canEdit: false });
    expect(screen.getByText(/Only a program manager/)).toBeVisible();
    expect(get).not.toHaveBeenCalled();
  });

  it('is read-only on a closed program', async () => {
    recipients = [row()];
    show({ canEdit: false });
    expect(await screen.findByText('Sam Sponsor')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('says why nobody can be added when the server cannot write the link', async () => {
    emailReady = false;
    show();
    expect(await screen.findByText(/can’t be sent yet/)).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('offers a retry when the list fails to load', async () => {
    get.mockRejectedValue(new Error('503'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load');
    expect(screen.queryByText('Nobody has been added.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});
