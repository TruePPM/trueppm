import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { postMock, getMock, toastAction } = vi.hoisted(() => ({
  postMock: vi.fn(),
  getMock: vi.fn(),
  toastAction: vi.fn(),
}));
vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/components/Toast', () => ({
  toast: { action: toastAction, info: vi.fn(), error: vi.fn(), warm: vi.fn() },
}));

import { OfflineBanner } from '@/features/shell/OfflineBanner';
import type { MyWorkTask } from '@/hooks/useMyWork';
import {
  memoryOutboxStorage,
  setOutboxStorage,
  useOutboxStore,
  type OutboxEntry,
} from '@/lib/pwa/outbox';
import { OfflineChangesPanel } from './OfflineChangesPanel';
import { OfflineLogTimeCta } from './OfflineLogTimeCta';
import { OutboxBadge, taskOutboxView } from './OutboxBadge';

function entry(over: Partial<OutboxEntry> & Pick<OutboxEntry, 'state'>): OutboxEntry {
  return {
    id: 'e1',
    userId: '7',
    createdAt: 1,
    attempts: 0,
    kind: 'set_status',
    payload: { taskId: 't1', taskName: 'Pour slab', status: 'COMPLETE', baseVersion: 2 },
    ...over,
  } as OutboxEntry;
}

function withClient(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  qc.setQueryData(['current-user'], { id: 7 });
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
}

let store: ReturnType<typeof memoryOutboxStorage>;
beforeEach(() => {
  store = memoryOutboxStorage();
  setOutboxStorage(store);
  useOutboxStore.setState({ entries: [] });
  vi.clearAllMocks();
  getMock.mockResolvedValue({ data: { results: [], totals: {}, submission: {} } });
});
afterEach(() => {
  setOutboxStorage(null);
  vi.restoreAllMocks();
});

describe('taskOutboxView', () => {
  it('is Pending while a write for the task is queued, and shows the queued status', () => {
    expect(taskOutboxView([entry({ state: 'pending' })], 't1')).toEqual({
      badge: 'pending',
      queuedStatus: 'COMPLETE',
    });
  });

  it('flips to Synced once sent, and the server value is shown again', () => {
    expect(taskOutboxView([entry({ state: 'synced' })], 't1')).toEqual({
      badge: 'synced',
      queuedStatus: null,
    });
  });

  it('flags a refused change and ignores other tasks', () => {
    expect(taskOutboxView([entry({ state: 'conflict' })], 't1').badge).toBe('attention');
    expect(taskOutboxView([entry({ state: 'pending' })], 'other').badge).toBeNull();
  });
});

describe('OutboxBadge', () => {
  it('renders the visible word with a screen-reader explanation', () => {
    render(<OutboxBadge state="pending" />);
    expect(screen.getByTestId('outbox-badge-pending')).toHaveTextContent(
      /^Pending: saved on this device/,
    );
  });

  it('renders nothing with no state', () => {
    const { container } = render(<OutboxBadge state={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('OfflineChangesPanel', () => {
  it('lists only entries that need the user, and Discard removes one', async () => {
    const conflict = entry({ id: 'c', state: 'conflict' });
    const pending = entry({ id: 'p', state: 'pending' });
    await store.put(conflict);
    await store.put(pending);
    useOutboxStore.setState({ entries: [conflict, pending] });
    render(withClient(<OfflineChangesPanel />));

    expect(screen.getByText('Pour slab set to complete')).toBeInTheDocument();
    expect(screen.getByText(/Their change stands/)).toBeInTheDocument();
    // A conflict cannot be re-sent: the server's value stands.
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(store.rows.has('c')).toBe(false));
    expect(store.rows.has('p')).toBe(true);
  });

  it('offers Send anyway on an expired time entry', () => {
    useOutboxStore.setState({
      entries: [
        entry({
          state: 'expired',
          kind: 'log_time',
          payload: {
            taskId: 't1',
            taskName: 'Pour slab',
            minutes: 60,
            entryDate: '2026-12-01',
            note: '',
            idempotencyKey: 'k',
          },
        } as Partial<OutboxEntry> & Pick<OutboxEntry, 'state'>),
      ],
    });
    render(withClient(<OfflineChangesPanel />));
    expect(screen.getByRole('button', { name: 'Send anyway' })).toBeInTheDocument();
    expect(screen.getByText(/could log the time twice/)).toBeInTheDocument();
  });

  function timeRow(over: object, payload: object = {}): OutboxEntry {
    return entry({
      kind: 'log_time',
      payload: {
        entryId: 'e1',
        taskId: 't1',
        taskName: 'Pour slab',
        minutes: 120,
        entryDate: '2026-12-01',
        note: '',
        idempotencyKey: 'k',
        ...payload,
      },
      ...over,
    } as Partial<OutboxEntry> & Pick<OutboxEntry, 'state'>);
  }

  it('says what is already logged for that task and day (AC4.13)', async () => {
    const logged = (id: string, task: string, minutes: number, entry_date: string) => ({
      id,
      task,
      minutes,
      entry_date,
      category: 'task',
      server_version: 1,
    });
    getMock.mockResolvedValue({
      data: {
        results: [
          logged('a', 't1', 90, '2026-12-01'),
          logged('b', 't1', 30, '2026-12-02'),
          logged('c', 't2', 45, '2026-12-01'),
        ],
        totals: {},
        submission: {},
      },
    });
    useOutboxStore.setState({ entries: [timeRow({ state: 'expired' })] });
    render(withClient(<OfflineChangesPanel />));
    expect(screen.getByText(/^Not sent: it waited .* more than 7 days/)).toBeInTheDocument();
    expect(await screen.findByTestId('offline-already-logged')).toHaveTextContent(
      /Already logged for that task on .*Dec 1.*: 1:30\./,
    );
  });

  it('does not count Jira time as already logged, and names it apart (AC4.13)', async () => {
    const row = { task: 't1', entry_date: '2026-12-01', category: 'task', server_version: 1 };
    getMock.mockResolvedValue({
      data: {
        results: [{ ...row, id: 'j', minutes: 60, source: 'jira', read_only: true }],
        totals: {},
        submission: {},
      },
    });
    useOutboxStore.setState({ entries: [timeRow({ state: 'expired' })] });
    render(withClient(<OfflineChangesPanel />));
    expect(await screen.findByTestId('offline-already-logged')).toHaveTextContent(
      /on .*Dec 1.*: nothing\. Jira also has 1:00, which isn’t counted here\./,
    );
  });

  it('a time conflict offers both values, and Use mine sends over the version shown', async () => {
    const row = timeRow(
      {
        state: 'conflict',
        kind: 'edit_time',
        current: { minutes: 45, entry_date: '2026-12-01', note: '', server_version: 9 },
      },
      { changes: { minutes: 120 }, baseVersion: 3 },
    );
    await store.put(row);
    useOutboxStore.setState({ entries: [row] });
    render(withClient(<OfflineChangesPanel />));
    expect(screen.getByText(/It is now 0:45/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep theirs' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use mine' }));
    await waitFor(() =>
      expect(store.rows.get('e1')).toMatchObject({ state: 'pending', payload: { baseVersion: 9 } }),
    );
  });

  it('an id the server will not take is logged again under a new one', async () => {
    const row = timeRow({ state: 'failed', code: 'entry_id_conflict' });
    await store.put(row);
    useOutboxStore.setState({ entries: [row] });
    render(withClient(<OfflineChangesPanel />));
    fireEvent.click(screen.getByRole('button', { name: 'Log as a new entry' }));
    await waitFor(() => expect(store.rows.has('e1')).toBe(false));
    expect([...store.rows.values()]).toMatchObject([
      { state: 'pending', payload: { minutes: 120 } },
    ]);
  });

  it('renders nothing when nothing needs attention', () => {
    useOutboxStore.setState({ entries: [entry({ state: 'pending' })] });
    const { container } = render(withClient(<OfflineChangesPanel />));
    expect(container).toBeEmptyDOMElement();
  });
});

describe('OfflineLogTimeCta', () => {
  const task = {
    id: 't1',
    short_id: '00000001',
    name: 'Pour slab',
    project_id: 'p1',
    project_name: 'Riverside',
  } as MyWorkTask;

  /** With the My Work list the page had loaded before the connection went. */
  function renderCta() {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    qc.setQueryData(['current-user'], { id: 7 });
    qc.setQueryData(['me', 'work'], { pages: [{ results: [task] }], pageParams: [null] });
    return render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <OfflineLogTimeCta tasks={[task]} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('is hidden while online', () => {
    const { container } = renderCta();
    expect(container).toBeEmptyDOMElement();
  });

  it('offline, logs time through the one form into the outbox (AC4.7)', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderCta();

    expect(screen.getByText(/Log time and check off tasks offline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log time · saves offline' }));
    expect(screen.getByRole('dialog', { name: 'Log time' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start timer' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    fireEvent.click(await screen.findByRole('option', { name: /Pour slab/ }));
    fireEvent.click(screen.getByRole('button', { name: '1h' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Save 1:00' }));
    });

    await waitFor(() => expect(store.rows.size).toBe(1));
    expect(postMock).not.toHaveBeenCalled();
    expect([...store.rows.values()][0]).toMatchObject({
      kind: 'log_time',
      userId: '7',
      payload: { taskId: 't1', minutes: 60 },
    });
    await waitFor(() =>
      expect(toastAction.mock.calls[0]?.[0]).toMatch(/on this device for Pour slab/),
    );

    // Its Undo needs no connection: the entry is discarded on the device (#5618).
    const undo = toastAction.mock.calls[0][1] as { onClick: () => void };
    act(() => undo.onClick());
    await waitFor(() => expect(store.rows.size).toBe(0));
  });
});

describe('OfflineBanner', () => {
  it('online, counts offline changes that need attention', () => {
    render(<OfflineBanner needsAttention={2} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      '2 changes made offline weren’t saved — review on My Work.',
    );
  });

  it('stays collapsed online with nothing queued or refused', () => {
    render(<OfflineBanner />);
    expect(screen.getByRole('status')).toHaveClass('sr-only');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});
