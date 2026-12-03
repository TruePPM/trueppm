import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { QueuedBlockerOp } from './blockerQueue';

// Standalone hoisted mocks so assertions reference plain vi.fn()s, not object
// methods (which trip @typescript-eslint/unbound-method).
const { patchMock, authMock, handleSyncConflictMock, toastMock } = vi.hoisted(() => ({
  toastMock: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warm: vi.fn() },
  patchMock: vi.fn(),
  authMock: vi.fn(),
  handleSyncConflictMock: vi.fn(),
}));

vi.mock('@/lib/pwa/outboxReplay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outboxReplay')>()),
  authForSend: authMock,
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
import { flushBlockerOutbox } from './useBlockerOffline';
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
    expect(handleSyncConflictMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });
  it('tells the user once when ownerless writes are dropped, silent for a foreign user', async () => {
    seed(
      op({ taskId: 'a', userId: undefined }),
      op({ taskId: 'b', userId: undefined }),
      op({ taskId: 'c', userId: '2' }),
    );
    await flushBlockerOutbox(client);
    expect(toastMock.error).toHaveBeenCalledOnce();
    expect(toastMock.error).toHaveBeenCalledWith(
      expect.stringContaining('2 offline blocker changes'),
    );
    seed(op({ taskId: 'c', userId: '2' }));
    toastMock.error.mockClear();
    await flushBlockerOutbox(client);
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});
