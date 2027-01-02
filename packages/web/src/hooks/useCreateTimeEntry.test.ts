import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { pressOffline } from '@/test/pressOffline';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { AxiosError } from 'axios';
import { useCreateTimeEntry, type LoggedTimeEntry, type LogTimeVars } from './useCreateTimeEntry';
import {
  memoryOutboxStorage,
  OUTBOX_ENTRY_ID_PREFIX,
  setOutboxOwner,
  setOutboxStorage,
  useOutboxStore,
} from '@/lib/pwa/outbox';
import { applyQueuedTime } from '@/features/timesheet/queuedTime';
import type { WeeklyResponse } from '@/features/timesheet/weekModel';
import { weekTimesheetKey } from '@/features/timeentry/timeQueryKeys';

const postMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({
  apiClient: { post: postMock, delete: deleteMock },
}));

const toastAction = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/components/Toast', () => ({
  toast: { action: toastAction, info: toastInfo, error: toastError },
}));

const ENTRY: LoggedTimeEntry = {
  id: 'entry-1',
  task: 'task-a',
  minutes: 90,
  entry_date: '2026-07-06',
  note: '',
  source: 'manual',
  server_version: 1,
  created_at: '2026-07-06T09:00:00Z',
};

const VARS: LogTimeVars = {
  taskId: 'task-a',
  taskLabel: 'RIV-1 · Foundation pour',
  minutes: 90,
  entryDate: '2026-07-06',
  note: 'poured slab',
};

function wrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

function withStatus(status: number, data?: unknown): AxiosError {
  const err = new AxiosError('err');
  err.response = { status, data } as AxiosError['response'];
  return err;
}

describe('useCreateTimeEntry', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it('POSTs to the nested task time-entries endpoint with the entry body', async () => {
    postMock.mockResolvedValue({ data: ENTRY });
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenCalledWith(
      '/tasks/task-a/time-entries/',
      {
        id: expect.any(String) as unknown,
        minutes: 90,
        entry_date: '2026-07-06',
        note: 'poured slab',
      },
      { headers: { 'Idempotency-Key': expect.any(String) as unknown } },
    );
  });

  it('invalidates the project cost summary, which is computed from time entries', async () => {
    const spy = vi.spyOn(qc, 'invalidateQueries');
    postMock.mockResolvedValue({ data: { id: 'e1', minutes: 30 } });
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
    result.current.mutate({
      taskId: 't1',
      taskLabel: 'Task',
      minutes: 30,
      entryDate: '2026-07-01',
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['project-cost'] });
  });

  // The replay compares bodies under one id, so both attempts send the same note.
  it('sends an empty note when none was typed', async () => {
    postMock.mockResolvedValue({ data: ENTRY });
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate({ ...VARS, note: undefined }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenCalledWith(
      '/tasks/task-a/time-entries/',
      {
        id: expect.any(String) as unknown,
        minutes: 90,
        entry_date: '2026-07-06',
        note: '',
      },
      { headers: { 'Idempotency-Key': expect.any(String) as unknown } },
    );
  });

  it('raises a success Undo toast and the Undo deletes the entry', async () => {
    postMock.mockResolvedValue({ data: ENTRY });
    deleteMock.mockResolvedValue({ data: {} });
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(toastAction).toHaveBeenCalled());

    const [message, action, opts] = toastAction.mock.calls[0] as [
      string,
      { label: string; ariaLabel?: string; onClick: () => void },
      { variant: string },
    ];
    expect(message).toBe('Logged 1h 30m on RIV-1 · Foundation pour');
    expect(opts).toEqual({ variant: 'success' });

    // Trigger the Undo action → deletes the just-created entry.
    await pressOffline(action.onClick);
    expect(deleteMock).not.toHaveBeenCalled();
    act(() => {
      action.onClick();
    });
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/me/time-entries/entry-1/', {}));
  });

  it('surfaces a permission-specific message on 403', async () => {
    postMock.mockRejectedValue(withStatus(403));
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(toastError).toHaveBeenCalledWith(
      "You don't have permission to log time on this project.",
    );
  });

  it('surfaces the server validation reason on 400', async () => {
    postMock.mockRejectedValue(
      withStatus(400, { entry_date: ['Entry date cannot be in the future.'] }),
    );
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(toastError).toHaveBeenCalledWith('Entry date cannot be in the future.');
  });

  it('falls back to a generic message on an unshaped error', async () => {
    postMock.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(toastError).toHaveBeenCalledWith('Could not log time. Please try again.');
  });

  describe('toastErrors', () => {
    it('toasts a refusal by default', async () => {
      postMock.mockRejectedValue(withStatus(403));
      const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
      act(() => result.current.mutate(VARS));
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toastError).toHaveBeenCalledTimes(1);
    });

    it.each([400, 403])('stays silent on a %s with toastErrors:false', async (status) => {
      postMock.mockRejectedValue(withStatus(status, { entry_date: ['nope'] }));
      const { result } = renderHook(() => useCreateTimeEntry({ toastErrors: false }), {
        wrapper: wrapper(qc),
      });
      act(() => result.current.mutate(VARS));
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toastError).not.toHaveBeenCalled();
    });
  });
});

describe('useCreateTimeEntry offline (ADR-1523 §6 outbox)', () => {
  let qc: QueryClient;
  let store: ReturnType<typeof memoryOutboxStorage>;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(['current-user'], { id: 7 });
    store = memoryOutboxStorage();
    setOutboxStorage(store);
    vi.clearAllMocks();
  });

  afterEach(() => {
    setOutboxStorage(null);
    vi.restoreAllMocks();
  });

  it('queues the entry in the persistent outbox instead of POSTing while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).not.toHaveBeenCalled();
    const [entry] = [...store.rows.values()];
    expect(entry).toMatchObject({
      kind: 'log_time',
      userId: '7',
      state: 'pending',
      payload: { taskId: 'task-a', minutes: 90, entryDate: '2026-07-06', note: 'poured slab' },
    });
    expect(result.current.data?.id).toBe(`${OUTBOX_ENTRY_ID_PREFIX}${entry.id}`);
    expect(toastAction.mock.calls[0][0]).toMatch(/^Saved 1h 30m on this device for RIV-1/);

    // Undo on a queued entry discards it; nothing is sent to the server.
    const undo = toastAction.mock.calls[0][1] as { onClick: () => void };
    act(() => undo.onClick());
    await waitFor(() => expect(store.rows.size).toBe(0));
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('queues with the same Idempotency-Key when the online attempt got no response', async () => {
    postMock.mockRejectedValue(new AxiosError('Network Error'));
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const sentKey = (postMock.mock.calls[0][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    const [entry] = [...store.rows.values()];
    expect(entry.kind === 'log_time' && entry.payload.idempotencyKey).toBe(sentKey);
  });

  it('keeps the id it was first sent with when no answer came, and counts that attempt', async () => {
    postMock.mockRejectedValue(new AxiosError('Network Error'));
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
    act(() => result.current.mutate({ ...VARS }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const sent = postMock.mock.calls[0][1] as { id: string };
    const [row] = [...store.rows.values()];
    // The server may hold this entry already: a row that said 0 attempts could be rewritten.
    expect(row).toMatchObject({ id: sent.id, attempts: 1, payload: { entryId: sent.id } });
  });

  it.each([408, 502, 503, 504])(
    'queues after a %s, which a proxy can answer for a request that landed',
    async (status) => {
      postMock.mockRejectedValue(withStatus(status));
      const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
      act(() => result.current.mutate({ ...VARS }));
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect([...store.rows.values()][0]).toMatchObject({ attempts: 1 });
      expect(toastError).not.toHaveBeenCalled();
    },
  );

  it('a queued entry counts once in the week: in the outbox, not also in the cache', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    setOutboxOwner(undefined);
    const key = weekTimesheetKey('2026-07-06');
    const empty: WeeklyResponse = {
      results: [],
      totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
      submission: { week_start: '2026-07-06', submitted: false, submitted_at: null },
    };
    qc.setQueryData(key, empty);
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
    act(() => result.current.mutate({ ...VARS }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const cached = qc.getQueryData<WeeklyResponse>(key)!;
    expect(cached.results).toHaveLength(0);
    const shown = applyQueuedTime(cached, useOutboxStore.getState().entries, '2026-07-06');
    expect(shown.totals.week_minutes).toBe(90);
  });

  // A tab that closed mid-send leaves the row `syncing`: the server may hold the entry. The
  // entry's own id makes Undo certain, by a delete that follows the create.
  it('Undo on an entry that may already be on the server queues its delete behind it', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });
    act(() => result.current.mutate({ ...VARS }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [row] = [...store.rows.values()];
    store.rows.set(row.id, { ...row, state: 'syncing', attempts: 1 });

    const undo = toastAction.mock.calls[0][1] as { onClick: () => void };
    act(() => undo.onClick());
    await waitFor(() => expect(store.rows.size).toBe(2));
    const deletion = [...store.rows.values()].find((e) => e.kind === 'delete_time');
    expect(deletion).toMatchObject({ payload: { entryId: row.id, taskName: VARS.taskLabel } });
    expect(deletion!.createdAt).toBeGreaterThan(row.createdAt);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('does not queue a write the server answered (a 400 is a real refusal)', async () => {
    postMock.mockRejectedValue(withStatus(400, { minutes: ['Too many'] }));
    const { result } = renderHook(() => useCreateTimeEntry(), { wrapper: wrapper(qc) });

    act(() => result.current.mutate(VARS));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(store.rows.size).toBe(0);
  });
});
