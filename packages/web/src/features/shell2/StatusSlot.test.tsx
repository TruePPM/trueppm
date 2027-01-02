import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import {
  memoryOutboxStorage,
  setOutboxStorage,
  useOutboxStore,
  type OutboxEntry,
} from '@/lib/pwa/outbox';
import { sendFieldWrite, settleFieldWrite } from '@/lib/fieldWrites';
import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { useSyncStatusStore } from '@/stores/syncStatusStore';
import { useTaskRunStore } from '@/stores/taskRunStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { StatusSlot } from './StatusSlot';

let mockOnline = true;
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => mockOnline }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => ({ isDemoReadOnly: false }) }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: null }) }));
vi.mock('@/hooks/useSystemHealth', () => ({ useSystemHealth: () => ({ data: undefined }) }));
let mockProjectId: string | undefined;
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => mockProjectId }));
const running = vi.hoisted(() => ({
  timer: null as null | Record<string, unknown>,
  stop: vi.fn(),
}));
vi.mock('@/hooks/useActiveTimer', () => ({
  useActiveTimer: () => ({ timer: running.timer, stopTimer: running.stop, isStopping: false }),
  useElapsedSeconds: () => 65,
}));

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
      <MemoryRouter>
        <StatusSlot />
      </MemoryRouter>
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
  mockProjectId = undefined;
  running.timer = null;
  useTaskRunStore.setState({ activeCount: 0 });
  useWsConnectionStore.setState({ state: 'connecting' });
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
    // The pill is the way to the list: the phone bar has no My Work item.
    expect(
      screen.getByRole('link', { name: '1 offline change not saved. Review on My Work' }),
    ).toHaveAttribute('href', '/me/work');
  });

  it('never takes focus on its own when it appears', () => {
    mockOnline = false;
    renderSlot();
    expect(document.body).toHaveFocus();
  });
});

describe('StatusSlot saved time and Review (#3261)', () => {
  /** Commit a field and have the server refuse it, through the real send/settle pair. */
  function refuse(field: string, label: string, detail: string) {
    const attempts: UpdateTaskPayload[] = [];
    const mutate = (p: UpdateTaskPayload) => attempts.push(p);
    const answer = () =>
      settleFieldWrite(attempts[attempts.length - 1], {
        kind: 'refused',
        error: Object.assign(new Error('400'), {
          isAxiosError: true,
          response: { status: 400, data: { detail } },
        }),
        mutate,
      });
    act(() => {
      sendFieldWrite(mutate, {
        id: 't1',
        projectId: 'p1',
        fieldWrite: { field, label, taskName: 'Pour slab', value: 'typed', display: 'As shown' },
      });
      answer();
    });
    return { attempts, answer };
  }

  it('shows the time of the last acknowledged write', () => {
    useSyncStatusStore.setState({ lastSyncAt: new Date(2026, 11, 6, 9, 41).getTime() });
    renderSlot();
    expect(pill()).toHaveTextContent(/^Synced · 0?9:41/);
    act(() => useSyncStatusStore.setState({ lastSyncAt: null }));
  });

  it('counts refused fields in red and opens one list of them', () => {
    renderSlot();
    refuse('name', 'Name', 'Name is taken.');
    refuse('planned_start', 'Start', 'Mar 1 is before Permit submission finishes.');
    expect(pill()).toHaveTextContent('2 changes not saved');
    expect(pill().className).toContain('text-p1-critical');
    expect(live()).toHaveTextContent('Some changes were not saved.');

    fireEvent.click(screen.getByRole('button', { name: /Review changes not saved/ }));
    const dialog = within(screen.getByRole('dialog', { name: 'Changes not saved' }));
    expect(dialog.getAllByRole('listitem')).toHaveLength(2);
    expect(dialog.getAllByText('Your value: As shown')).toHaveLength(2);
    expect(dialog.getByText('Name is taken.')).toBeInTheDocument();
    expect(dialog.getByText('Mar 1 is before Permit submission finishes.')).toBeInTheDocument();
  });

  it('opens the review on the first refusal and closes it on Escape', () => {
    renderSlot();
    refuse('name', 'Name', 'No.');
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    expect(screen.getByRole('button', { name: 'Retry Name of Pour slab' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Changes not saved' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('steps focus to the next refusal, and Revert all empties the list and the count', () => {
    renderSlot();
    refuse('name', 'Name', 'No.');
    refuse('notes', 'Description', 'No.');
    refuse('duration', 'Duration', 'No.');
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    const revert = screen.getByRole('button', { name: 'Revert Description of Pour slab' });
    revert.focus();
    fireEvent.click(revert);
    expect(screen.getByRole('button', { name: 'Retry Duration of Pour slab' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Revert all' }));
    expect(screen.getByText('Nothing left to review.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(pill()).toHaveAttribute('data-kind', 'synced');
  });

  it('Retry all sends every refused field again and keeps the row until it is answered', () => {
    renderSlot();
    const { attempts, answer } = refuse('name', 'Name', 'No.');
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry all' }));
    expect(attempts).toHaveLength(2);
    expect(within(screen.getByRole('listitem')).getByText(/saving/)).toBeInTheDocument();
    act(answer);
    expect(pill()).toHaveTextContent('1 change not saved');
  });
});

describe('StatusSlot detail, timer and v1 parity', () => {
  const dialog = () => within(screen.getByRole('dialog', { name: 'Sync status' }));

  it('opens the sync dialog at rest, with the last-synced time and the pending list', () => {
    act(() => useSyncStatusStore.setState({ lastSyncAt: Date.now() }));
    renderSlot();
    fireEvent.click(screen.getByRole('button', { name: /Sync status$/ }));
    expect(dialog().getByText('Last synced just now')).toBeInTheDocument();
    expect(dialog().getByText('Pending changes (0)')).toBeInTheDocument();
    act(() => useSyncStatusStore.setState({ lastSyncAt: null }));
  });

  it('says to keep the tab open while offline, and lists what is waiting', () => {
    mockOnline = false;
    useOutboxStore.setState({ entries: [queued('a', 'pending')] });
    renderSlot();
    expect(pill()).toHaveTextContent('Keep this tab open');
    expect(live()).toHaveTextContent('Keep this tab open; scheduling changes need a connection.');
    fireEvent.click(screen.getByRole('button', { name: /^Offline · 1 change pending/ }));
    expect(dialog().getByText(/Edits sync when you reconnect\. Keep this tab/)).toBeInTheDocument();
    expect(dialog().getByText('Status · Pour slab')).toBeInTheDocument();
  });

  it('says No live updates to a refused role, on a project only', () => {
    useWsConnectionStore.setState({ state: 'refused' });
    const { unmount } = renderSlot();
    expect(pill()).toHaveAttribute('data-kind', 'synced');
    unmount();
    mockProjectId = 'p1';
    renderSlot();
    expect(pill()).toHaveTextContent('No live updates');
    expect(live()).toHaveTextContent('No live updates for your role on this project.');
  });

  it('shows running background operations', () => {
    useTaskRunStore.setState({ activeCount: 2 });
    renderSlot();
    expect(pill()).toHaveTextContent('2 background operations running');
    expect(live()).toHaveTextContent('Background operations are running.');
  });

  it('shows a running timer beside the pill and stops it', () => {
    running.timer = {
      task_qualified_id: 'PLAT-3',
      task_name: 'Pour slab',
      started_at: '2026-12-30T10:00:00Z',
      stale: false,
    };
    renderSlot();
    expect(
      screen.getByText('Timer running on PLAT-3 · Pour slab.', { selector: '[aria-live=polite]' }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Stop timer and log time on PLAT-3 · Pour slab' }),
    );
    expect(running.stop).toHaveBeenCalled();
    expect(pill()).toHaveAttribute('data-kind', 'synced');
  });
});
