import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensesPanel } from './ExpensesPanel';
import type { Expense } from './useExpenses';

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  calls: [] as { method: string; url: string; body?: unknown }[],
  writeError: null as unknown,
  online: true,
}));

vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => h.online }));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: [{ id: 't1', name: 'Pour foundation' }] }),
}));
vi.mock('@/api/client', () => {
  const write = (method: string) => (url: string, body?: unknown) => {
    h.calls.push({ method, url, body });
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- axios-shaped
    if (h.writeError) return Promise.reject(h.writeError);
    if (method === 'delete') h.rows = h.rows.filter((r) => !url.includes(String(r.id)));
    return Promise.resolve({ data: {} });
  };
  return {
    apiClient: {
      get: () =>
        Promise.resolve({
          data: { count: h.rows.length, next: null, previous: null, results: h.rows },
        }),
      post: write('post'),
      patch: write('patch'),
      delete: write('delete'),
    },
  };
});

const CLOUD: Expense = {
  id: 'e1',
  task: 't-gone',
  category: 'cloud',
  kind: 'recurring',
  amount: '1200.00',
  date: null,
  start: '2027-01-01',
  end: '2027-12-31',
  cadence: 'monthly',
  note: 'Staging cluster',
};
const RENTAL: Expense = {
  id: 'e2',
  task: 't1',
  category: 'crane_permit',
  kind: 'one_time',
  amount: '80.50',
  date: '2027-03-01',
  start: null,
  end: null,
  cadence: '',
  note: '',
};

function renderPanel(readOnly = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ExpensesPanel projectId="p1" currency="USD" readOnly={readOnly} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.rows = [{ ...CLOUD }, { ...RENTAL }];
  h.calls = [];
  h.writeError = null;
  h.online = true;
});

describe('ExpensesPanel', () => {
  it('shows when, how much and what for, and an unknown category as the server sent it', async () => {
    renderPanel();
    const [cloud, rental] = await screen.findAllByRole('listitem');
    expect(cloud).toHaveTextContent('Cloud');
    expect(cloud).toHaveTextContent(/Every month, Jan.* 2027 to Dec.* 2027/);
    expect(cloud).toHaveTextContent('Staging cluster');
    expect(cloud).toHaveTextContent('$1,200.00 each month');
    expect(rental).toHaveTextContent('crane_permit');
    expect(rental).toHaveTextContent('Task: Pour foundation');
    expect(rental).not.toHaveTextContent('each');
  });

  it('explains an empty list', async () => {
    h.rows = [];
    renderPanel();
    expect(await screen.findByText(/No expenses yet/)).toBeInTheDocument();
  });

  it('adds a one-time expense', async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    const dialog = screen.getByRole('dialog', { name: 'Add expense' });
    await userEvent.selectOptions(within(dialog).getByLabelText('Category'), 'Travel');
    await userEvent.type(within(dialog).getByLabelText('Amount (USD)'), '450.5');
    await userEvent.type(within(dialog).getByLabelText('Date'), '2027-02-03');
    await userEvent.selectOptions(
      within(dialog).getByLabelText('Task (optional)'),
      'Pour foundation',
    );
    await userEvent.type(within(dialog).getByLabelText('Note (optional)'), 'Site visit');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['project-cost', 'p1'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['program-rollup'] });
    invalidate.mockRestore();
    expect(h.calls).toEqual([
      {
        method: 'post',
        url: '/projects/p1/expenses/',
        body: {
          category: 'travel',
          kind: 'one_time',
          amount: '450.5',
          task: 't1',
          note: 'Site visit',
          date: '2027-02-03',
        },
      },
    ]);
  });

  it('asks a recurring expense for its dates and cadence, and sends those', async () => {
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Recurring' }));
    expect(within(dialog).queryByLabelText('Date')).not.toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Amount each time (USD)'), '99');
    await userEvent.selectOptions(within(dialog).getByLabelText('Repeats'), 'Every week');
    await userEvent.type(within(dialog).getByLabelText('First date'), '2027-02-03');
    await userEvent.type(within(dialog).getByLabelText('Last date'), '2027-02-01');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    expect(within(dialog).getByText('The end must be on or after the start.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Last date')).toHaveFocus();
    expect(h.calls).toEqual([]);
    await userEvent.clear(within(dialog).getByLabelText('Last date'));
    await userEvent.type(within(dialog).getByLabelText('Last date'), '2027-04-01');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    await waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0].body).toEqual({
      category: 'other',
      kind: 'recurring',
      amount: '99',
      task: null,
      note: '',
      start: '2027-02-03',
      end: '2027-04-01',
      cadence: 'weekly',
    });
  });

  it('names each missing field and focuses the first', async () => {
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    const amount = within(dialog).getByLabelText('Amount (USD)');
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(amount).toHaveAccessibleDescription(/Enter an amount such as/);
    expect(amount).toHaveFocus();
    expect(within(dialog).getByText('Pick the day it is spent.')).toBeInTheDocument();
    expect(h.calls).toEqual([]);
  });

  it('sends only what changed, so a deleted task never blocks an edit', async () => {
    renderPanel();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Edit Cloud, Staging cluster' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Edit expense' });
    const amount = within(dialog).getByLabelText('Amount each time (USD)');
    await userEvent.clear(amount);
    await userEvent.type(amount, '1300');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    await waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0]).toEqual({
      method: 'patch',
      url: '/projects/p1/expenses/e1/',
      body: { amount: '1300' },
    });
  });

  it('keeps the form open with the server’s reason when the save is refused', async () => {
    h.writeError = {
      isAxiosError: true,
      response: { status: 400, data: { end: ['A recurring expense can have at most 999.'] } },
    };
    renderPanel();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Edit Cloud, Staging cluster' }),
    );
    const dialog = screen.getByRole('dialog');
    const amount = within(dialog).getByLabelText('Amount each time (USD)');
    await userEvent.clear(amount);
    await userEvent.type(amount, '7');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save expense' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Expense not saved/);
    expect(amount).toHaveValue('7');
  });

  it('asks before dropping edits, and keeps them on Keep editing', async () => {
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    await userEvent.type(screen.getByLabelText('Amount (USD)'), '5');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: /Keep editing/ }));
    expect(screen.getByLabelText('Amount (USD)')).toHaveValue('5');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: /Discard/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(h.calls).toEqual([]);
  });

  it('does not send while offline', async () => {
    h.online = false;
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    expect(screen.getByRole('button', { name: 'Save expense' })).toBeDisabled();
    expect(screen.getByText(/You’re offline/)).toBeInTheDocument();
  });

  it('deletes after a confirmation that says what stops counting', async () => {
    renderPanel();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete Cloud, Staging cluster' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete this expense?' });
    expect(dialog).toHaveTextContent('It stops counting in actual cost');
    expect(h.calls).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete expense' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    expect(h.calls).toEqual([
      { method: 'delete', url: '/projects/p1/expenses/e1/', body: undefined },
    ]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add expense' })).toHaveFocus());
  });

  it('offers no write on a read-only project', async () => {
    renderPanel(true);
    await screen.findAllByRole('listitem');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
