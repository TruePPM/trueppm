import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { postMock, toastAction } = vi.hoisted(() => ({ postMock: vi.fn(), toastAction: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock, patch: vi.fn(), delete: vi.fn() } }));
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
    render(<OfflineChangesPanel />);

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
    render(<OfflineChangesPanel />);
    expect(screen.getByRole('button', { name: 'Send anyway' })).toBeInTheDocument();
    expect(screen.getByText(/could log the time twice/)).toBeInTheDocument();
  });

  it('renders nothing when nothing needs attention', () => {
    useOutboxStore.setState({ entries: [entry({ state: 'pending' })] });
    const { container } = render(<OfflineChangesPanel />);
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

  it('is hidden while online', () => {
    const { container } = render(withClient(<OfflineLogTimeCta tasks={[task]} />));
    expect(container).toBeEmptyDOMElement();
  });

  it('offline, logs time to a cached task into the outbox', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(withClient(<OfflineLogTimeCta tasks={[task]} />));

    expect(screen.getByText(/Log time and check off tasks offline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log time · saves offline' }));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '1h' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /^Save \S/ }));
    });

    await waitFor(() => expect(store.rows.size).toBe(1));
    expect(postMock).not.toHaveBeenCalled();
    expect([...store.rows.values()][0]).toMatchObject({
      kind: 'log_time',
      userId: '7',
      payload: { taskId: 't1', minutes: 60 },
    });
    expect(toastAction.mock.calls[0][0]).toMatch(/on this device for Pour slab/);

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
