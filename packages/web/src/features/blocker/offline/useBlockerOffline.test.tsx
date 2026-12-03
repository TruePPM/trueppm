import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { QueuedBlockerOp } from './blockerQueue';

const { patchMock, authMock } = vi.hoisted(() => ({ patchMock: vi.fn(), authMock: vi.fn() }));

vi.mock('@/lib/pwa/outboxReplay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outboxReplay')>()),
  authForSend: authMock,
}));
vi.mock('@/api/client', () => ({ apiClient: { patch: patchMock } }));
vi.mock('./blockerQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./blockerQueue')>()),
  putQueuedBlockerOp: vi.fn().mockResolvedValue(undefined),
  deleteQueuedBlockerOp: vi.fn().mockResolvedValue(undefined),
  getAllQueuedBlockerOps: vi.fn(),
}));

import { queryClient } from '@/lib/queryClient';
import { getAllQueuedBlockerOps } from './blockerQueue';
import { useBlockerOffline } from './useBlockerOffline';
import { useBlockerOutboxStore } from './blockerOutboxStore';

const AUTH = { pinnedAccessToken: 'tok-u1', skipAuthRefresh: true };
const queuedOp: QueuedBlockerOp = {
  projectId: 'p1',
  taskId: 't1',
  kind: 'flag',
  reason: 'no-show',
  blockerType: 'vendor',
  blockingTask: null,
  baseServerVersion: 3,
  wasFlagged: false,
  queuedAt: 100,
  userId: '1',
};

describe('useBlockerOffline mount flush', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    useBlockerOutboxStore.setState({ opsByTask: {}, hydrated: false, lastSynced: null });
    vi.mocked(getAllQueuedBlockerOps).mockResolvedValue([queuedOp]);
    authMock.mockResolvedValue(AUTH);
    patchMock.mockResolvedValue({ data: {} });
  });

  it('sends queued writes once the user resolves after a fresh load, pinned and without refresh', async () => {
    renderHook(() => {
      useBlockerOffline();
    });
    await waitFor(() => expect(useBlockerOutboxStore.getState().hydrated).toBe(true));
    // Hydrated, but /auth/me/ has not answered yet: nothing may be sent or lost.
    expect(patchMock).not.toHaveBeenCalled();
    expect(useBlockerOutboxStore.getState().opsByTask['t1']).toBeDefined();

    queryClient.setQueryData(['current-user'], { id: 1 });

    await waitFor(() => expect(patchMock).toHaveBeenCalledOnce());
    const config = patchMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(config.pinnedAccessToken).toBe('tok-u1');
    expect(config.skipAuthRefresh).toBe(true);
  });
});
