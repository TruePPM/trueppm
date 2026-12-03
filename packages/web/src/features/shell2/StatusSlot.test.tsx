import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  memoryOutboxStorage,
  setOutboxStorage,
  useOutboxStore,
  type OutboxEntry,
} from '@/lib/pwa/outbox';
import { StatusSlot } from './StatusSlot';

let mockOnline = true;
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => mockOnline }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => ({ isDemoReadOnly: false }) }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: null }) }));
vi.mock('@/hooks/useSystemHealth', () => ({ useSystemHealth: () => ({ data: undefined }) }));

function queued(id: string, state: OutboxEntry['state']): OutboxEntry {
  return {
    id,
    userId: '7',
    createdAt: 1,
    attempts: 0,
    kind: 'set_status',
    state,
    payload: { taskId: `t-${id}`, taskName: 'Pour slab', status: 'COMPLETE', baseVersion: 2 },
  } as OutboxEntry;
}

function renderSlot() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <StatusSlot />
    </QueryClientProvider>,
  );
}

const pill = () => screen.getByTestId('shell2-status-slot');
// The permanently mounted live region, separate from the aria-hidden visible pill.
const live = () => screen.getByRole('status');

beforeEach(() => {
  setOutboxStorage(memoryOutboxStorage());
  useOutboxStore.setState({ entries: [] });
  mockOnline = true;
});
afterEach(() => setOutboxStorage(null));

describe('StatusSlot offline states (#5244)', () => {
  it('rests on Synced with a polite live region mounted from first paint', () => {
    renderSlot();
    expect(pill()).toHaveAttribute('data-kind', 'synced');
    expect(live()).toHaveTextContent('All changes synced.');
  });

  it('goes offline, counting changes queued in the persistent outbox', () => {
    mockOnline = false;
    useOutboxStore.setState({ entries: [queued('a', 'pending'), queued('b', 'pending')] });
    renderSlot();
    expect(pill()).toHaveAttribute('data-kind', 'offline');
    expect(pill()).toHaveTextContent('Offline · 2 changes pending');
    expect(live()).toHaveTextContent('You are offline. Changes will sync when you reconnect.');
    // The visible pill is hidden from AT so the counter never re-announces.
    expect(pill()).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows Syncing while the outbox drains after reconnect, then rests on Synced', () => {
    useOutboxStore.setState({ entries: [queued('a', 'pending')] });
    renderSlot();
    expect(pill()).toHaveAttribute('data-kind', 'syncing');
    expect(pill()).toHaveTextContent('Syncing 1…');
    expect(live()).toHaveTextContent('Syncing changes.');

    act(() => useOutboxStore.setState({ entries: [queued('a', 'synced')] }));
    expect(pill()).toHaveAttribute('data-kind', 'synced');
    expect(live()).toHaveTextContent('All changes synced.');
  });

  it('names offline changes the server did not save, online', () => {
    useOutboxStore.setState({ entries: [queued('a', 'failed')] });
    renderSlot();
    expect(pill()).toHaveAttribute('data-kind', 'offline-unsaved');
    expect(pill()).toHaveTextContent('1 offline change not saved');
    expect(live()).toHaveTextContent('Some changes made offline were not saved.');
  });

  it('never takes focus or adds a tab stop when nothing is folded', () => {
    mockOnline = false;
    renderSlot();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
