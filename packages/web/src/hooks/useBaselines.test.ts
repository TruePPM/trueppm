import { MemoryRouter } from 'react-router';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import {
  useBaselines,
  useBaselineDetail,
  useCreateBaseline,
  useActivateBaseline,
  useDeleteBaseline,
  useRenameBaseline,
  useDrawnBaseline,
} from './useBaselines';
import type { ApiBaseline, ApiBaselineDetail } from './useBaselines';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const getMock = vi.hoisted(() => vi.fn());
const postMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());
const patchMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, delete: deleteMock, patch: patchMock },
}));

const BASELINE: ApiBaseline = {
  id: 'bl-1',
  project: 'proj-1',
  name: 'Baseline 1',
  created_by: 1,
  created_at: '2026-05-01T00:00:00Z',
  is_active: false,
  has_cpm_dates: true,
  task_count: 5,
};

const BASELINE_DETAIL: ApiBaselineDetail = {
  ...BASELINE,
  tasks: [
    { task_id: 't-1', task_name: 'Task A', start: '2026-05-01', finish: '2026-05-05', duration: 4 },
  ],
};

/** A full first page with a `next` link: the server pages oldest first. */
const PAGE_1 = {
  data: {
    next: 'http://api.test/api/v1/projects/proj-1/baselines/?page=2',
    results: [BASELINE],
  },
};

function makeWrapper(qc: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }
  return Wrapper;
}

// ---------------------------------------------------------------------------
// useBaselines
// ---------------------------------------------------------------------------

describe('useBaselines', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  it('fetches the baseline list for a project', async () => {
    getMock.mockResolvedValueOnce({ data: { results: [BASELINE] } });

    const { result } = renderHook(() => useBaselines('proj-1'), { wrapper: makeWrapper(qc) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(getMock).toHaveBeenCalledWith('/projects/proj-1/baselines/', { params: undefined });
    expect(result.current.data).toEqual([BASELINE]);
  });

  it('reads every page, so the newest baselines are listed (#5585)', async () => {
    const active = { ...BASELINE, id: 'bl-51', is_active: true };
    getMock.mockResolvedValueOnce(PAGE_1).mockResolvedValueOnce({ data: { results: [active] } });

    const { result } = renderHook(() => useBaselines('proj-1'), { wrapper: makeWrapper(qc) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(getMock).toHaveBeenLastCalledWith('/projects/proj-1/baselines/?page=2', undefined);
    expect(result.current.data).toEqual([BASELINE, active]);
  });

  it('errors rather than returning a truncated list when a later page fails', async () => {
    getMock.mockResolvedValueOnce(PAGE_1).mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useBaselines('proj-1'), { wrapper: makeWrapper(qc) });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });

  it('is disabled when projectId is null', () => {
    const { result } = renderHook(() => useBaselines(null), { wrapper: makeWrapper(qc) });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// useBaselineDetail
// ---------------------------------------------------------------------------

describe('useBaselineDetail', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  it('fetches a single baseline with task snapshot', async () => {
    getMock.mockResolvedValueOnce({ data: BASELINE_DETAIL });

    const { result } = renderHook(() => useBaselineDetail('proj-1', 'bl-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(getMock).toHaveBeenCalledWith('/projects/proj-1/baselines/bl-1/');
    expect(result.current.data?.tasks).toHaveLength(1);
  });

  it('is disabled when baselineId is null', () => {
    const { result } = renderHook(() => useBaselineDetail('proj-1', null), {
      wrapper: makeWrapper(qc),
    });
    expect(result.current.fetchStatus).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// useCreateBaseline
// ---------------------------------------------------------------------------

describe('useCreateBaseline', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    vi.clearAllMocks();
  });

  // Helper: the create hook reads the authoritative list between create and
  // (optional) activate. `existing` is the list the GET resolves to.
  function mockFirstBaselineCapture(existing: ApiBaseline[] = []) {
    // 1. POST create → new (inactive) baseline
    postMock.mockResolvedValueOnce({ data: BASELINE });
    // 2. GET list → whatever baselines already exist (excluding/including the new one)
    getMock.mockResolvedValueOnce({ data: { results: [...existing, BASELINE] } });
    // 3. POST activate → same baseline, now active
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, is_active: true } });
  }

  it('POSTs to create a named baseline', async () => {
    mockFirstBaselineCapture();

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate({ name: 'Sprint 1 baseline' });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenNthCalledWith(1, '/projects/proj-1/baselines/', {
      name: 'Sprint 1 baseline',
    });
  });

  it('POSTs with empty body when no name supplied', async () => {
    mockFirstBaselineCapture();

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenNthCalledWith(1, '/projects/proj-1/baselines/', {});
  });

  it('auto-activates the FIRST baseline (no active one yet) and invalidates tasks', async () => {
    // No prior active baseline in the project → capture should chain activate.
    mockFirstBaselineCapture();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Second POST is the activate call for the just-created baseline.
    expect(postMock).toHaveBeenNthCalledWith(2, '/projects/proj-1/baselines/bl-1/activate/');
    // The resolved value is the now-active baseline.
    expect(result.current.data?.is_active).toBe(true);
    // Board-card readiness is derived from the active baseline overlay, so
    // tasks must be refreshed too.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('does NOT reactivate when an active baseline already exists', async () => {
    // POST create → new (inactive) baseline
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, id: 'bl-2', is_active: false } });
    // GET list → an already-active baseline is present besides the new one
    getMock.mockResolvedValueOnce({
      data: {
        results: [
          { ...BASELINE, id: 'bl-1', is_active: true },
          { ...BASELINE, id: 'bl-2', is_active: false },
        ],
      },
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Only the create POST fires — no activate call.
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).not.toHaveBeenCalledWith('/projects/proj-1/baselines/bl-2/activate/');
    expect(result.current.data?.is_active).toBe(false);
    // Baselines list still refreshes, but tasks readiness is unchanged.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('does NOT reactivate when the active baseline is past the first page (#5585)', async () => {
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, id: 'bl-52' } });
    getMock.mockResolvedValueOnce(PAGE_1).mockResolvedValueOnce({
      data: { results: [{ ...BASELINE, id: 'bl-51', is_active: true }] },
    });

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });
    result.current.mutate();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(result.current.data?.is_active).toBe(false);
  });

  it('never activates when a later page of the list fails to load (#5585)', async () => {
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, id: 'bl-52' } });
    getMock.mockResolvedValueOnce(PAGE_1).mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });
    result.current.mutate();
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('invalidates baselines query on success', async () => {
    mockFirstBaselineCapture();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(() => useCreateBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
  });
});

// ---------------------------------------------------------------------------
// useActivateBaseline
// ---------------------------------------------------------------------------

describe('useActivateBaseline', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    vi.clearAllMocks();
  });

  it('POSTs to the activate action endpoint', async () => {
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, is_active: true } });

    const { result } = renderHook(() => useActivateBaseline('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    result.current.mutate('bl-1');

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenCalledWith('/projects/proj-1/baselines/bl-1/activate/');
  });

  it('useActivateBaseline — invalidates baselines and tasks queries on success', async () => {
    postMock.mockResolvedValueOnce({ data: { ...BASELINE, is_active: true } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(() => useActivateBaseline('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    result.current.mutate('bl-1');

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });
});

// ---------------------------------------------------------------------------
// useDeleteBaseline
// ---------------------------------------------------------------------------

describe('useDeleteBaseline', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    vi.clearAllMocks();
  });

  it('DELETEs the baseline endpoint', async () => {
    deleteMock.mockResolvedValueOnce({});

    const { result } = renderHook(() => useDeleteBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate('bl-1');

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(deleteMock).toHaveBeenCalledWith('/projects/proj-1/baselines/bl-1/');
  });

  it('useDeleteBaseline — invalidates baselines and tasks queries on success', async () => {
    deleteMock.mockResolvedValueOnce({});
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(() => useDeleteBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate('bl-1');

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });
});

describe('useDrawnBaseline (#3821, #5609)', () => {
  const ACTIVE = { ...BASELINE, id: 'bl-2', name: 'Baseline 2', is_active: true };
  const task = (start: string) => ({ task_id: 't1', start, finish: start });

  function wrapperAt(url: string) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return function RouterWrapper({ children }: { children: ReactNode }) {
      return createElement(
        MemoryRouter,
        { initialEntries: [url] },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    };
  }

  function serve(detail: (id: string) => Promise<unknown>) {
    getMock.mockImplementation((url: string) => {
      if (url.endsWith('/baselines/')) {
        return Promise.resolve({ data: { results: [BASELINE, ACTIVE] } });
      }
      return detail(url.split('/').at(-2) ?? '');
    });
  }

  const ok = (id: string) =>
    Promise.resolve({
      data: { ...BASELINE, id, tasks: [task(id === 'bl-1' ? '2026-05-01' : '2026-06-01')] },
    });

  it('draws the active baseline with no parameter', async () => {
    serve(ok);
    const { result } = renderHook(() => useDrawnBaseline('proj-1'), { wrapper: wrapperAt('/') });
    await waitFor(() => expect(result.current.dates?.get('t1')?.start).toBe('2026-06-01'));
    expect(result.current.isNonActive).toBe(false);
  });

  it('draws the baseline ?baseline= names, and keeps naming the active one', async () => {
    serve(ok);
    const { result } = renderHook(() => useDrawnBaseline('proj-1'), {
      wrapper: wrapperAt('/?baseline=bl-1'),
    });
    await waitFor(() => expect(result.current.dates?.get('t1')?.start).toBe('2026-05-01'));
    expect(result.current.isNonActive).toBe(true);
    expect(result.current.activeBaseline?.name).toBe('Baseline 2');
  });

  it('never draws the active bars while the requested detail is pending or failed', async () => {
    let fail: (e: Error) => void = () => undefined;
    const held = new Promise<never>((_, reject) => {
      fail = reject;
    });
    serve((id) => (id === 'bl-1' ? held : ok(id)));
    const { result } = renderHook(() => useDrawnBaseline('proj-1'), {
      wrapper: wrapperAt('/?baseline=bl-1'),
    });
    // Pending: the requested baseline is named, but nothing is drawn yet.
    await waitFor(() => expect(result.current.baseline?.id).toBe('bl-1'));
    expect(result.current.isError).toBe(false);
    expect(result.current.dates).toBeNull();

    fail(new Error('nope'));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.dates).toBeNull();
    expect(result.current.baseline?.id).toBe('bl-1');
  });

  it('reports an unknown id and draws the active baseline', async () => {
    serve(ok);
    const { result } = renderHook(() => useDrawnBaseline('proj-1'), {
      wrapper: wrapperAt('/?baseline=gone'),
    });
    await waitFor(() => expect(result.current.unknownId).toBe('gone'));
    expect(result.current.baseline?.id).toBe('bl-2');
  });
});

describe('isUseBaselineDecision', () => {
  it('recognizes only the committed-plan activate refusal', async () => {
    const { isUseBaselineDecision } = await import('./useBaselines');
    expect(
      isUseBaselineDecision({ response: { status: 409, data: { code: 'use_baseline_decision' } } }),
    ).toBe(true);
    expect(isUseBaselineDecision({ response: { status: 409, data: { code: 'other' } } })).toBe(
      false,
    );
    expect(isUseBaselineDecision({ response: { status: 400 } })).toBe(false);
    expect(isUseBaselineDecision(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// useRenameBaseline (#1906)
// ---------------------------------------------------------------------------

describe('useRenameBaseline', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  it('PATCHes only the name and invalidates the baselines list', async () => {
    patchMock.mockResolvedValueOnce({ data: { ...BASELINE, name: 'Phase 1 commit' } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRenameBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate({ baselineId: 'bl-1', name: 'Phase 1 commit' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(patchMock).toHaveBeenCalledWith('/projects/proj-1/baselines/bl-1/', {
      name: 'Phase 1 commit',
    });
    expect(result.current.data?.name).toBe('Phase 1 commit');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    // Name-carrying reads: the changeset's active_baseline_name and the task drawer's baseline_name.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['changeset', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-baseline', 'proj-1'] });
  });

  it('surfaces a refusal and does not invalidate', async () => {
    patchMock.mockRejectedValueOnce(new Error('400'));
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRenameBaseline('proj-1'), { wrapper: makeWrapper(qc) });

    result.current.mutate({ baselineId: 'bl-1', name: 'x' });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});
