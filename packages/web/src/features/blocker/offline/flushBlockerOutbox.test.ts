import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { QueuedBlockerOp } from './blockerQueue';

// Standalone hoisted mocks so assertions reference plain vi.fn()s, not object
// methods (which trip @typescript-eslint/unbound-method).
const { patchMock, authMock, unauthorizedMock, ownerMock, handleSyncConflictMock, toastMock } =
  vi.hoisted(() => ({
    toastMock: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warm: vi.fn() },
    patchMock: vi.fn(),
    authMock: vi.fn(),
    unauthorizedMock: vi.fn(),
    ownerMock: vi.fn(),
    handleSyncConflictMock: vi.fn(),
  }));

vi.mock('@/lib/pwa/outboxReplay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outboxReplay')>()),
  authForSend: authMock,
  noteSendUnauthorized: unauthorizedMock,
}));
vi.mock('@/lib/pwa/outbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outbox')>()),
  resolveOutboxUserId: ownerMock,
}));
vi.mock('@/components/Toast/toast', () => ({ toast: toastMock }));
vi.mock('@/api/client', () => ({ apiClient: { patch: patchMock } }));
vi.mock('@/api/conflict', () => ({ handleSyncConflict: handleSyncConflictMock }));
vi.mock('./blockerQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./blockerQueue')>()),
  putQueuedBlockerOp: vi.fn().mockResolvedValue(undefined),
  deleteQueuedBlockerOp: vi.fn().mockResolvedValue(undefined),
  getAllQueuedBlockerOps: vi.fn().mockResolvedValue([]),
}));

import { OutboxIdentityError } from '@/lib/pwa/outboxReplay';
import { flushBlockerOutbox, queueOfflineBlocker } from './useBlockerOffline';
import { useBlockerOutboxStore } from './blockerOutboxStore';

const AUTH = { pinnedAccessToken: 'tok-u1', skipAuthRefresh: true };

function op(partial: Partial<QueuedBlockerOp> = {}): QueuedBlockerOp {
  return {
    projectId: 'p1',
    taskId: 't1',
    kind: 'flag',
    reason: 'inspector no-show',
    blockerType: 'vendor',
    blockingTask: null,
    baseServerVersion: 3,
    wasFlagged: false,
    queuedAt: 100,
    userId: '1',
    ...partial,
  };
}

function seed(...ops: QueuedBlockerOp[]) {
  const opsByTask: Record<string, QueuedBlockerOp> = {};
  for (const o of ops) opsByTask[o.taskId] = o;
  useBlockerOutboxStore.setState({ opsByTask, hydrated: true, lastSynced: null });
}

describe('flushBlockerOutbox', () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    useBlockerOutboxStore.setState({ opsByTask: {}, hydrated: true, lastSynced: null });
    client = new QueryClient();
    client.setQueryData(['current-user'], { id: 1 });
    authMock.mockResolvedValue(AUTH);
  });

  it('is a no-op when the queue is empty', async () => {
    await flushBlockerOutbox(client);
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('replays the flag PATCH with X-Base-Version, removes the op, and marks synced', async () => {
    patchMock.mockResolvedValue({ data: {} });
    seed(op());
    await flushBlockerOutbox(client);
    expect(patchMock).toHaveBeenCalledWith(
      '/tasks/t1/',
      { blocked_reason: 'inspector no-show', blocker_type: 'vendor', blocking_task: null },
      { headers: { 'X-Base-Version': '3' }, ...AUTH },
    );
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeUndefined();
    expect(useBlockerOutboxStore.getState().lastSynced?.taskId).toBe('t1');
  });

  it('omits the X-Base-Version header when no base version was captured', async () => {
    patchMock.mockResolvedValue({ data: {} });
    seed(op({ baseServerVersion: null }));
    await flushBlockerOutbox(client);
    expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', expect.any(Object), AUTH);
  });

  it('yields to the server on a 409 blocker-field conflict: drop the op, no synced signal', async () => {
    patchMock.mockRejectedValue(new Error('409'));
    handleSyncConflictMock.mockReturnValue(true);
    seed(op());
    await flushBlockerOutbox(client);
    expect(handleSyncConflictMock).toHaveBeenCalledOnce();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeUndefined();
    expect(useBlockerOutboxStore.getState().lastSynced).toBeNull();
  });

  it('keeps the op queued on a transient (non-conflict) error for the next flush', async () => {
    patchMock.mockRejectedValue(new Error('network down'));
    handleSyncConflictMock.mockReturnValue(false);
    seed(op());
    await flushBlockerOutbox(client);
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('pins the confirmed token and never lets the client refresh-and-replay', async () => {
    patchMock.mockResolvedValue({ data: {} });
    seed(op());
    await flushBlockerOutbox(client);
    expect(authMock).toHaveBeenCalledWith('1');
    const config = patchMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(config.pinnedAccessToken).toBe('tok-u1');
    expect(config.skipAuthRefresh).toBe(true);
  });

  it("deletes another user's (or an unstamped) write and never sends it", async () => {
    seed(op({ taskId: 'a', userId: '2' }), op({ taskId: 'b', userId: undefined }));
    await flushBlockerOutbox(client);
    expect(patchMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask).toEqual({});
  });

  it('sends nothing and keeps the queue when no live user is confirmed', async () => {
    client.removeQueries({ queryKey: ['current-user'] });
    seed(op());
    await flushBlockerOutbox(client);
    expect(patchMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('keeps the write and stops when the live session is not the queuing user', async () => {
    authMock.mockRejectedValue(new OutboxIdentityError());
    seed(op());
    await flushBlockerOutbox(client);
    expect(patchMock).not.toHaveBeenCalled();
    expect(handleSyncConflictMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('treats a 401 on replay as transient: keeps the write and does not run conflict handling', async () => {
    patchMock.mockRejectedValue(
      Object.assign(new Error('401'), { isAxiosError: true, response: { status: 401 } }),
    );
    seed(op());
    await flushBlockerOutbox(client);
    expect(patchMock).toHaveBeenCalledOnce();
    expect(unauthorizedMock).toHaveBeenCalledOnce();
    expect(handleSyncConflictMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it.each([
    ['a network error', undefined],
    ['a 5xx', 503],
  ])(
    'keeps the write and sends nothing, with no error toast, when confirming identity fails with %s',
    async (_label, status) => {
      authMock.mockRejectedValue(
        Object.assign(new Error('auth'), {
          isAxiosError: true,
          ...(status ? { response: { status } } : {}),
        }),
      );
      handleSyncConflictMock.mockReturnValue(false);
      seed(op());
      await flushBlockerOutbox(client);
      expect(patchMock).not.toHaveBeenCalled();
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
    },
  );

  it.each([
    ['identity cannot be confirmed (network error)', 'auth'],
    ['the send gets a 503', 'send'],
  ])('stops after the first failure when %s: the second op is not attempted', async (_l, where) => {
    const netErr = Object.assign(new Error('boom'), {
      isAxiosError: true,
      response: where === 'send' ? { status: 503 } : undefined,
    });
    if (where === 'auth') authMock.mockRejectedValue(netErr);
    else patchMock.mockRejectedValue(netErr);
    seed(op({ taskId: 'a', queuedAt: 1 }), op({ taskId: 'b', queuedAt: 2 }));
    await flushBlockerOutbox(client);
    // One identity call (and at most one send) for the whole queue, not one per op.
    expect(authMock).toHaveBeenCalledTimes(1);
    expect(patchMock).toHaveBeenCalledTimes(where === 'send' ? 1 : 0);
    expect(Object.keys(useBlockerOutboxStore.getState().opsByTask).sort()).toEqual(['a', 'b']);
  });
});

describe('queueOfflineBlocker owner stamping', () => {
  const vars = {
    projectId: 'p1',
    taskId: 't1',
    kind: 'flag' as const,
    reason: 'r',
    blockerType: 'vendor',
    blockingTask: null,
  };

  beforeEach(() => {
    useBlockerOutboxStore.setState({ opsByTask: {}, hydrated: true, lastSynced: null });
    vi.clearAllMocks();
  });

  it('stamps the snapshot owner on a cold offline start with no current user', async () => {
    ownerMock.mockResolvedValue('7');
    queueOfflineBlocker(new QueryClient(), vars);
    await vi.waitFor(() => expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined());
    expect(ownerMock).toHaveBeenCalledWith(null);
    expect(useBlockerOutboxStore.getState().opsByTask['t1']?.userId).toBe('7');
  });

  it('stamps nothing when there is no current user and no snapshot', async () => {
    ownerMock.mockResolvedValue(null);
    queueOfflineBlocker(new QueryClient(), vars);
    await vi.waitFor(() => expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined());
    expect(useBlockerOutboxStore.getState().opsByTask['t1']?.userId).toBeUndefined();
  });

  it('stamps the confirmed user synchronously without consulting the snapshot', () => {
    const qc = new QueryClient();
    qc.setQueryData(['current-user'], { id: 1 });
    queueOfflineBlocker(qc, vars);
    expect(ownerMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']?.userId).toBe('1');
  });
});
