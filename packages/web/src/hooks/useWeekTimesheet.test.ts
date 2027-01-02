import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { act } from 'react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import {
  applyCellEdit,
  useTimesheetCell,
  useSubmitWeek,
  weekTimesheetKey,
  type CellEditVars,
  type CellTaskMeta,
} from './useWeekTimesheet';
import {
  nonProjectRowMeta,
  type WeeklyEntry,
  type WeeklyResponse,
} from '@/features/timesheet/weekModel';

import { applyQueuedTime } from '@/features/timesheet/queuedTime';
import {
  memoryOutboxStorage,
  setOutboxOwner,
  setOutboxStorage,
  useOutboxStore,
} from '@/lib/pwa/outbox';

const getMock = vi.hoisted(() => vi.fn());
const postMock = vi.hoisted(() => vi.fn());
const patchMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: patchMock, delete: deleteMock },
}));

const toastInfo = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/components/Toast', () => ({
  toast: { info: toastInfo, error: toastError },
}));

const META: CellTaskMeta = {
  taskId: 'task-a',
  taskShortId: 'RIV-1',
  taskName: 'Foundation',
  projectId: 'proj-1',
  projectCode: 'RIV',
  projectName: 'Riverside',
};

function entry(over: Partial<WeeklyEntry>): WeeklyEntry {
  return {
    id: 'e1',
    task: 'task-a',
    task_short_id: 'RIV-1',
    task_name: 'Foundation',
    project: 'proj-1',
    project_code: 'RIV',
    project_name: 'Riverside',
    minutes: 60,
    entry_date: '2026-06-15',
    note: '',
    source: 'manual',
    server_version: 1,
    created_at: '2026-06-15T10:00:00Z',
    ...over,
  };
}

function response(results: WeeklyEntry[]): WeeklyResponse {
  return {
    results,
    totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
    submission: { week_start: '2026-06-15', submitted: false, submitted_at: null },
  };
}

describe('applyCellEdit (pure optimistic transform)', () => {
  it('patches an existing entry and recomputes totals', () => {
    const prev = response([entry({ id: 'e1', minutes: 60 })]);
    const vars: CellEditVars = {
      meta: META,
      date: '2026-06-15',
      minutes: 120,
      entryId: 'e1',
      previousMinutes: 60,
    };
    const next = applyCellEdit(prev, vars);
    expect(next.results[0].minutes).toBe(120);
    expect(next.totals.week_minutes).toBe(120);
  });

  it('removes an entry when cleared to 0', () => {
    const prev = response([entry({ id: 'e1', minutes: 60 })]);
    const next = applyCellEdit(prev, {
      meta: META,
      date: '2026-06-15',
      minutes: 0,
      entryId: 'e1',
      previousMinutes: 60,
    });
    expect(next.results).toHaveLength(0);
    expect(next.totals.week_minutes).toBe(0);
  });

  it('appends an optimistic entry on create', () => {
    const prev = response([]);
    const next = applyCellEdit(prev, {
      meta: META,
      date: '2026-06-16',
      minutes: 90,
      entryId: null,
      previousMinutes: 0,
    });
    expect(next.results).toHaveLength(1);
    expect(next.results[0].minutes).toBe(90);
    expect(next.results[0].task).toBe('task-a');
    expect(next.totals.week_minutes).toBe(90);
  });

  it('appends a task-less optimistic entry for a non-project row (#5243)', () => {
    const prev = response([]);
    const meta = nonProjectRowMeta('admin');
    const next = applyCellEdit(prev, {
      meta,
      date: '2026-06-16',
      minutes: 60,
      entryId: null,
      previousMinutes: 0,
    });
    expect(next.results[0]).toMatchObject({ task: null, project: null, category: 'admin' });
    expect(next.totals.by_cell['|2026-06-16']).toBe(60);
  });

  it('is a no-op creating an empty cell', () => {
    const prev = response([entry({ id: 'e1', minutes: 60 })]);
    const next = applyCellEdit(prev, {
      meta: META,
      date: '2026-06-16',
      minutes: 0,
      entryId: null,
      previousMinutes: 0,
    });
    expect(next.results).toHaveLength(1);
  });
});

function wrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(weekTimesheetKey('2026-06-15'), response([entry({ id: 'e1', minutes: 60 })]));
  const Wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return { qc, Wrapper };
}

describe('useTimesheetCell endpoint mapping', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset().mockResolvedValue({ data: {} });
    patchMock.mockReset().mockResolvedValue({ data: {} });
    deleteMock.mockReset().mockResolvedValue({ data: {} });
  });

  it('PATCHes when an entry exists and minutes > 0', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate({
      meta: META,
      date: '2026-06-15',
      minutes: 120,
      entryId: 'e1',
      previousMinutes: 60,
    });
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/me/time-entries/e1/', { minutes: 120 }, {}),
    );
    expect(postMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('DELETEs when an entry is cleared to 0', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate({
      meta: META,
      date: '2026-06-15',
      minutes: 0,
      entryId: 'e1',
      previousMinutes: 60,
    });
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/me/time-entries/e1/', {}));
  });

  it('POSTs a new entry when the cell is empty', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate({
      meta: META,
      date: '2026-06-16',
      minutes: 90,
      entryId: null,
      previousMinutes: 0,
    });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/tasks/task-a/time-entries/',
        { id: expect.any(String) as unknown, minutes: 90, entry_date: '2026-06-16', note: '' },
        expect.anything(),
      ),
    );
  });

  it('POSTs task-less non-project time to /me/time-entries/ with its category (#5243)', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate({
      meta: nonProjectRowMeta('pto'),
      date: '2026-06-16',
      minutes: 480,
      entryId: null,
      previousMinutes: 0,
    });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/me/time-entries/',
        expect.objectContaining({ minutes: 480, entry_date: '2026-06-16', category: 'pto' }),
        expect.anything(),
      ),
    );
    expect(postMock.mock.calls.some(([url]) => String(url).startsWith('/tasks/'))).toBe(false);
  });

  it('rolls the cache back on error', async () => {
    const { qc, Wrapper } = wrapper();
    patchMock.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate({
      meta: META,
      date: '2026-06-15',
      minutes: 999,
      entryId: 'e1',
      previousMinutes: 60,
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    const cached = qc.getQueryData<WeeklyResponse>(weekTimesheetKey('2026-06-15'));
    expect(cached?.results[0].minutes).toBe(60); // restored
  });
});

describe('offline cell writes (#1949, AC4.15)', () => {
  let store: ReturnType<typeof memoryOutboxStorage>;
  beforeEach(() => {
    getMock.mockReset().mockResolvedValue({ data: response([]) });
    postMock.mockReset().mockResolvedValue({ data: {} });
    patchMock.mockReset().mockResolvedValue({ data: {} });
    deleteMock.mockReset().mockResolvedValue({ data: {} });
    store = memoryOutboxStorage();
    setOutboxStorage(store);
    setOutboxOwner(undefined);
    useOutboxStore.setState({ entries: [] });
  });
  afterEach(() => {
    setOutboxStorage(null);
    useOutboxStore.setState({ entries: [] });
    vi.restoreAllMocks();
  });

  const WED = '2026-06-16';
  const offline = () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

  /** What the page does: read the cell's entry from the week as it is shown. */
  function shownCell(qc: QueryClient) {
    const week = qc.getQueryData<WeeklyResponse>(weekTimesheetKey('2026-06-15'))!;
    const shown = applyQueuedTime(week, useOutboxStore.getState().entries, '2026-06-15');
    return shown.results.filter((e) => e.task === META.taskId && e.entry_date === WED);
  }

  function setup() {
    const made = wrapper();
    made.qc.setQueryData(['current-user'], { id: 7 });
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: made.Wrapper });
    const save = (minutes: number, entryId: string | null) =>
      act(async () => {
        await result.current.mutateAsync({
          meta: META,
          date: WED,
          minutes,
          entryId,
          previousMinutes: 60,
        });
      });
    return { qc: made.qc, result, save };
  }

  it('keeps a typed cell on the device and draws it once', async () => {
    offline();
    const { qc, save } = setup();
    await save(90, null);
    expect(postMock).not.toHaveBeenCalled();
    expect([...store.rows.values()]).toMatchObject([
      { kind: 'log_time', attempts: 0, payload: { minutes: 90, entryDate: WED, taskId: 'task-a' } },
    ]);
    expect(shownCell(qc).map((e) => e.minutes)).toEqual([90]);
  });

  it('typing again before anything was sent changes that one row; clearing removes it', async () => {
    offline();
    const { qc, save } = setup();
    await save(90, null);
    await save(120, shownCell(qc)[0].id);
    expect([...store.rows.values()]).toMatchObject([
      { kind: 'log_time', payload: { minutes: 120 } },
    ]);
    expect(shownCell(qc).map((e) => e.minutes)).toEqual([120]);
    await save(0, shownCell(qc)[0].id);
    expect(store.rows.size).toBe(0);
    expect(shownCell(qc)).toHaveLength(0);
  });

  it('a change typed while the create has no answer waits behind it, never overtakes it', async () => {
    postMock.mockRejectedValue(new AxiosError('Network Error'));
    const { qc, save } = setup();
    await save(90, null);
    await save(120, shownCell(qc)[0].id);
    expect(patchMock).not.toHaveBeenCalled();
    const rows = [...store.rows.values()].sort((a, b) => a.createdAt - b.createdAt);
    expect(rows).toMatchObject([
      { kind: 'log_time', attempts: 1, payload: { minutes: 90 } },
      { kind: 'edit_time', attempts: 0, payload: { minutes: 120 } },
    ]);
    expect(shownCell(qc).map((e) => e.minutes)).toEqual([120]);
  });

  it('a second edit waits for the create in flight, then changes that entry', async () => {
    const { qc, result } = setup();
    let answer: (v: unknown) => void = () => {};
    postMock.mockReset().mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    act(() =>
      result.current.mutate({
        meta: META,
        date: WED,
        minutes: 90,
        entryId: null,
        previousMinutes: 0,
      }),
    );
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const { id } = postMock.mock.calls[0][1] as { id: string };
    expect(shownCell(qc)[0].id).toBe(id);
    act(() =>
      result.current.mutate({
        meta: META,
        date: WED,
        minutes: 120,
        entryId: id,
        previousMinutes: 90,
      }),
    );
    await waitFor(() => expect(shownCell(qc)[0].minutes).toBe(120));
    expect(patchMock).not.toHaveBeenCalled();
    act(() => answer({ data: {} }));
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(`/me/time-entries/${id}/`, { minutes: 120 }, {}),
    );
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('a second edit creates the entry when the server refused the first', async () => {
    const { result } = setup();
    let refuse: (e: unknown) => void = () => {};
    postMock.mockReset().mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    postMock.mockResolvedValue({ data: {} });
    act(() =>
      result.current.mutate({
        meta: META,
        date: WED,
        minutes: 90,
        entryId: null,
        previousMinutes: 0,
      }),
    );
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const { id } = postMock.mock.calls[0][1] as { id: string };
    act(() =>
      result.current.mutate({
        meta: META,
        date: WED,
        minutes: 120,
        entryId: id,
        previousMinutes: 90,
      }),
    );
    act(() => refuse(new Error('refused')));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock.mock.calls[1][1]).toMatchObject({ id, minutes: 120 });
    expect(patchMock).not.toHaveBeenCalled();
  });
});

describe('sequential fill-across writes through the real hook (#1950)', () => {
  beforeEach(() => {
    postMock.mockReset();
    toastError.mockReset();
  });

  it('rolls back only the rejected cell; successful cells keep their values', async () => {
    const { qc, Wrapper } = wrapper();
    const rejection = new AxiosError('Request failed with status code 400');
    rejection.response = {
      status: 400,
      data: { entry_date: ['Task is closed.'] },
    } as AxiosResponse;
    postMock
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce({ data: {} });
    const { result } = renderHook(() => useTimesheetCell('2026-06-15'), { wrapper: Wrapper });
    const outcomes: boolean[] = [];
    for (const date of ['2026-06-16', '2026-06-17', '2026-06-18']) {
      await act(async () => {
        try {
          await result.current.mutateAsync({
            meta: META,
            date,
            minutes: 120,
            entryId: null,
            previousMinutes: 0,
          });
          outcomes.push(true);
        } catch {
          outcomes.push(false);
        }
      });
    }
    expect(outcomes).toEqual([true, false, true]);
    const dates = (qc.getQueryData<WeeklyResponse>(weekTimesheetKey('2026-06-15'))?.results ?? [])
      .map((e) => e.entry_date)
      .sort();
    // Source cell and both successful writes survive; only the rejected 06-17 is gone.
    expect(dates).toEqual(['2026-06-15', '2026-06-16', '2026-06-18']);
    // A 4xx is shown inline by the page, so the hook adds no toast for it.
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('useSubmitWeek', () => {
  beforeEach(() => {
    postMock.mockReset().mockResolvedValue({ data: {} });
    deleteMock.mockReset().mockResolvedValue({ data: {} });
    toastInfo.mockReset();
    toastError.mockReset();
  });

  const REOPEN = 'This week is approved. An approved week cannot be withdrawn.';
  const RESUBMIT = 'This week is approved, so it cannot be submitted again.';
  const GENERIC = 'Could not update the week. Please try again.';

  it.each([
    ['timesheet_state_conflict', false, REOPEN],
    ['time_week_locked', false, REOPEN],
    ['timesheet_state_conflict', true, RESUBMIT],
    ['something_else', false, GENERIC],
  ])('reports a %s refusal honestly (submit=%s)', async (code, submit, message) => {
    const refusal = new AxiosError('conflict', undefined, undefined, undefined, {
      status: 409,
      data: { detail: 'refused', code },
    } as AxiosResponse);
    postMock.mockRejectedValue(refusal);
    deleteMock.mockRejectedValue(refusal);
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useSubmitWeek('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate(submit);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
  });

  it('POSTs to submit the week', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useSubmitWeek('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate(true);
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/me/timesheets/2026-06-15/submit/'));
    expect(toastInfo).toHaveBeenCalledWith('Week submitted.');
  });

  it('DELETEs to withdraw the week', async () => {
    const { Wrapper } = wrapper();
    const { result } = renderHook(() => useSubmitWeek('2026-06-15'), { wrapper: Wrapper });
    result.current.mutate(false);
    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith('/me/timesheets/2026-06-15/submit/'),
    );
  });
});
