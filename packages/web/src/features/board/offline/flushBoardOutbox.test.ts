import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { Task } from '@/types';

// Standalone hoisted mocks so assertions reference plain vi.fn()s, not object
// methods (which trip @typescript-eslint/unbound-method).
const { patchMock, postMock, authMock, unauthorizedMock, ownerMock, toastMock } = vi.hoisted(
  () => ({
    patchMock: vi.fn(),
    postMock: vi.fn(),
    authMock: vi.fn(),
    unauthorizedMock: vi.fn(),
    ownerMock: vi.fn(),
    toastMock: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warm: vi.fn() },
  }),
);

vi.mock('@/lib/pwa/outboxReplay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outboxReplay')>()),
  authForSend: authMock,
  noteSendUnauthorized: unauthorizedMock,
}));
vi.mock('@/lib/pwa/outbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/outbox')>()),
  resolveOutboxUserId: ownerMock,
}));
vi.mock('@/api/client', () => ({ apiClient: { patch: patchMock, post: postMock } }));
vi.mock('@/components/Toast/toast', () => ({ toast: toastMock }));
vi.mock('./cardStatusQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cardStatusQueue')>()),
  putQueuedOp: vi.fn().mockResolvedValue(undefined),
  deleteQueuedOp: vi.fn().mockResolvedValue(undefined),
  getAllQueuedOps: vi.fn().mockResolvedValue([]),
}));

import { OutboxIdentityError } from '@/lib/pwa/outboxReplay';
import { flushBoardOutbox, queueOfflineCardStatus } from './useBoardOffline';
import { useBoardOutboxStore } from './boardOutboxStore';

const PID = 'p1';
const AUTH = { pinnedAccessToken: 'tok-u1', skipAuthRefresh: true };

function serverTask(id: string, version: number, name = id): Task {
  // Only the fields flushBoardOutbox reads matter here.
  return { id, name, status: 'NOT_STARTED', serverVersion: version } as unknown as Task;
}

/** A QueryClient whose refetch is a no-op — the test seeds "server truth" directly. */
function makeClient(serverTasks: Task[]) {
  const qc = new QueryClient();
  qc.setQueryData(['tasks', PID], serverTasks);
  qc.setQueryData(['current-user'], { id: 1 });
  const refetchSpy = vi.spyOn(qc, 'refetchQueries').mockResolvedValue(undefined as never);
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined as never);
  return { qc, refetchSpy };
}

describe('flushBoardOutbox', () => {
  beforeEach(() => {
    useBoardOutboxStore.setState({ opsByTask: {}, hydrated: true });
    vi.clearAllMocks();
    patchMock.mockResolvedValue({ data: {} });
    postMock.mockResolvedValue({ data: {} });
    authMock.mockResolvedValue(AUTH);
  });

  it('replays a non-conflicting queued move and drains the queue', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 2,
          queuedAt: 100,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 2)]); // server unchanged since queue

    await flushBoardOutbox(qc, PID);

    expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { status: 'REVIEW' }, AUTH);
    expect(toastMock.info).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeUndefined();
  });

  it('surfaces a conflict toast and drops the op when the server version advanced', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 2,
          queuedAt: 100,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 5, 'Pour foundation')]); // advanced 2 -> 5

    await flushBoardOutbox(qc, PID);

    expect(patchMock).not.toHaveBeenCalled();
    expect(toastMock.info).toHaveBeenCalledWith(expect.stringContaining('Pour foundation'));
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeUndefined();
  });

  it('only replays the latest move per task (LWW) and scopes to the project', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 200,
          userId: '1',
        },
        other: {
          taskId: 'other',
          projectId: 'other-project',
          status: 'COMPLETE',
          baseServerVersion: 1,
          queuedAt: 150,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 1)]);

    await flushBoardOutbox(qc, PID);

    // t1 replayed; the other-project op is left untouched for its own board.
    expect(patchMock).toHaveBeenCalledOnce();
    expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { status: 'REVIEW' }, AUTH);
    expect(useBoardOutboxStore.getState().opsByTask['other']).toBeDefined();
  });

  const phaseMove = {
    taskId: 't1',
    projectId: PID,
    status: 'NOT_STARTED' as const,
    parentId: 'ph2',
    baseServerVersion: 2,
    queuedAt: 100,
    userId: '1',
  };

  it('replays a queued phase move as a reparent, then the status PATCH', async () => {
    useBoardOutboxStore.setState({ opsByTask: { t1: phaseMove } });
    const { qc } = makeClient([serverTask('t1', 2)]);

    await flushBoardOutbox(qc, PID);

    expect(postMock).toHaveBeenCalledWith(
      `/projects/${PID}/tasks/t1/reparent/`,
      { new_parent_id: 'ph2' },
      AUTH,
    );
    expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { status: 'NOT_STARTED' }, AUTH);
    expect(postMock.mock.invocationCallOrder[0]).toBeLessThan(
      patchMock.mock.invocationCallOrder[0],
    );
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeUndefined();
  });

  it('does not read its own reparent as a conflict when the status write is retried', async () => {
    useBoardOutboxStore.setState({ opsByTask: { t1: phaseMove } });
    patchMock.mockRejectedValueOnce(new OutboxIdentityError());
    const { qc } = makeClient([serverTask('t1', 2)]);
    await flushBoardOutbox(qc, PID);
    expect(useBoardOutboxStore.getState().opsByTask['t1']?.parentId).toBeUndefined();

    // The server's version moved on with the reparent.
    qc.setQueryData(['tasks', PID], [serverTask('t1', 3)]);
    await flushBoardOutbox(qc, PID);

    expect(toastMock.info).not.toHaveBeenCalled();
    expect(postMock).toHaveBeenCalledOnce();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeUndefined();
  });

  it('is a no-op when nothing is queued for the project', async () => {
    const { qc, refetchSpy } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(refetchSpy).not.toHaveBeenCalled();
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('pins the confirmed token and never lets the client refresh-and-replay', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(authMock).toHaveBeenCalledWith('1');
    const config = patchMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(config.pinnedAccessToken).toBe('tok-u1');
    expect(config.skipAuthRefresh).toBe(true);
  });

  it("deletes another user's (or an unstamped) move and never sends it", async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        a: {
          taskId: 'a',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '2',
        },
        b: { taskId: 'b', projectId: PID, status: 'REVIEW', baseServerVersion: 1, queuedAt: 2 },
      },
    });
    const { qc } = makeClient([serverTask('a', 1), serverTask('b', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(patchMock).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask).toEqual({});
  });

  it('sends nothing and keeps the queue when no live user is confirmed', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 1)]);
    qc.removeQueries({ queryKey: ['current-user'] });
    await flushBoardOutbox(qc, PID);
    expect(patchMock).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('keeps the move and stops when the live session is not the queuing user', async () => {
    authMock.mockRejectedValue(new OutboxIdentityError());
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(patchMock).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('treats a 401 on replay as transient: keeps the move, no error toast, no resend', async () => {
    patchMock.mockRejectedValue(
      Object.assign(new Error('401'), { isAxiosError: true, response: { status: 401 } }),
    );
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '1',
        },
      },
    });
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(patchMock).toHaveBeenCalledOnce();
    expect(unauthorizedMock).toHaveBeenCalledOnce();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });
  const queued = () =>
    useBoardOutboxStore.setState({
      opsByTask: {
        t1: {
          taskId: 't1',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 1,
          userId: '1',
        },
      },
    });
  const axiosErr = (status?: number) =>
    Object.assign(new Error(String(status ?? 'network')), {
      isAxiosError: true,
      ...(status ? { response: { status } } : {}),
    });

  it('keeps the move when confirming identity fails with a network error', async () => {
    authMock.mockRejectedValue(axiosErr());
    queued();
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(patchMock).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it('keeps the move when confirming identity or the PATCH answers 5xx', async () => {
    authMock.mockRejectedValue(axiosErr(503));
    queued();
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();

    authMock.mockResolvedValue(AUTH);
    patchMock.mockRejectedValue(axiosErr(500));
    await flushBoardOutbox(qc, PID);
    expect(patchMock).toHaveBeenCalledOnce();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined();
  });

  it.each([403, 422])('drops the move with the toast on a definite %i', async (status) => {
    patchMock.mockRejectedValue(axiosErr(status));
    queued();
    const { qc } = makeClient([serverTask('t1', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(toastMock.error).toHaveBeenCalledWith("Couldn't move the card — try again.");
    expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeUndefined();
  });

  it('tells the user once when ownerless moves are dropped, and stays silent for a foreign user', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        a: { taskId: 'a', projectId: PID, status: 'REVIEW', baseServerVersion: 1, queuedAt: 1 },
        b: { taskId: 'b', projectId: PID, status: 'REVIEW', baseServerVersion: 1, queuedAt: 2 },
        c: {
          taskId: 'c',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 3,
          userId: '2',
        },
      },
    });
    const { qc } = makeClient([serverTask('a', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(toastMock.error).toHaveBeenCalledOnce();
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('2 offline card moves'));
    expect(useBoardOutboxStore.getState().opsByTask).toEqual({});
  });

  it('stays silent when only a foreign users move is dropped', async () => {
    useBoardOutboxStore.setState({
      opsByTask: {
        c: {
          taskId: 'c',
          projectId: PID,
          status: 'REVIEW',
          baseServerVersion: 1,
          queuedAt: 3,
          userId: '2',
        },
      },
    });
    const { qc } = makeClient([serverTask('c', 1)]);
    await flushBoardOutbox(qc, PID);
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});

describe('queueOfflineCardStatus owner stamping', () => {
  const vars = { projectId: PID, taskId: 't1', status: 'REVIEW' as const };

  beforeEach(() => {
    useBoardOutboxStore.setState({ opsByTask: {}, hydrated: true });
    vi.clearAllMocks();
  });

  it('stamps the snapshot owner on a cold offline start with no current user', async () => {
    ownerMock.mockResolvedValue('7');
    const qc = new QueryClient();
    queueOfflineCardStatus(qc, vars);
    await vi.waitFor(() => expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined());
    expect(ownerMock).toHaveBeenCalledWith(null);
    expect(useBoardOutboxStore.getState().opsByTask['t1']?.userId).toBe('7');
  });

  it('stamps nothing when there is no current user and no snapshot', async () => {
    ownerMock.mockResolvedValue(null);
    const qc = new QueryClient();
    queueOfflineCardStatus(qc, vars);
    await vi.waitFor(() => expect(useBoardOutboxStore.getState().opsByTask['t1']).toBeDefined());
    expect(useBoardOutboxStore.getState().opsByTask['t1']?.userId).toBeUndefined();
  });

  it('stamps the confirmed user synchronously without consulting the snapshot', () => {
    const qc = new QueryClient();
    qc.setQueryData(['current-user'], { id: 1 });
    queueOfflineCardStatus(qc, vars);
    expect(ownerMock).not.toHaveBeenCalled();
    expect(useBoardOutboxStore.getState().opsByTask['t1']?.userId).toBe('1');
  });
});
